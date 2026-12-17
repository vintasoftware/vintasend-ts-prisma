/**
 * Attachments through a real Prisma 7 client on PostgreSQL (PGlite).
 *
 * Every notification the backend hands back has to carry its attachments: `VintaSend` passes what
 * `getPendingNotifications` returns straight to the adapter, which sends
 * `notification.attachments` and loads nothing itself. The walk below reads one notification
 * through every method that returns notifications, and the guard after it fails when a method is
 * added without being walked or listed as returning none.
 */
import type { AnyDatabaseNotification } from 'vintasend';
import { describe, expect, it } from 'vitest';

import { PrismaNotificationBackendFactory } from '../index.js';
import { PrismaNotificationBackend } from '../prisma-notification-backend.js';
import { MemoryAttachmentManager, useDatabase } from './support/postgres.js';

type Config = {
  ContextMap: { greeting: { generate: (params: { name: string }) => Promise<{ name: string }> } };
  NotificationIdType: number;
  UserIdType: number;
};

const db = useDatabase();

const FILE_CONTENT = 'quarterly report';
const DAY = 24 * 60 * 60 * 1000;

const content = {
  notificationType: 'EMAIL' as const,
  title: 'Hello',
  bodyTemplate: 'body',
  contextName: 'greeting' as const,
  contextParameters: { name: 'Ada' },
  subjectTemplate: 'subject',
  extraParams: null,
};

const attachments = () => [
  { file: Buffer.from(FILE_CONTENT), filename: 'report.txt', description: 'Q3' },
];

function createBackend(attachmentManager: MemoryAttachmentManager | undefined = undefined) {
  return new PrismaNotificationBackendFactory<Config>().create(db.prisma, attachmentManager);
}

type Backend = ReturnType<typeof createBackend>;

type RowState = {
  status?: 'PENDING_SEND' | 'SENT' | 'FAILED' | 'READ' | 'CANCELLED';
  sendAfter?: Date | null;
  requestedTemplateVersion?: number | null;
};

type Seeded = { id: number; userId: number | null; created: AnyDatabaseNotification<Config> };

let emailCounter = 0;

/** A notification persisted with one attachment, then moved into `state` behind the backend's back. */
async function seed(
  backend: Backend,
  { oneOff = false, state = {} }: { oneOff?: boolean; state?: RowState } = {},
): Promise<Seeded> {
  let created: AnyDatabaseNotification<Config>;
  let userId: number | null = null;
  if (oneOff) {
    created = await backend.persistOneOffNotification({
      ...content,
      emailOrPhone: `one-off-${++emailCounter}@example.test`,
      firstName: 'Ada',
      lastName: 'Lovelace',
      sendAfter: null,
      attachments: attachments(),
    });
  } else {
    const user = await db.prisma.user.create({
      data: { email: `user-${++emailCounter}@example.test` },
    });
    userId = user.id;
    created = await backend.persistNotification({
      ...content,
      userId,
      sendAfter: null,
      attachments: attachments(),
    });
  }
  if (Object.keys(state).length > 0) {
    await db.prisma.notification.update({ where: { id: created.id }, data: state });
  }
  return { id: created.id, userId, created };
}

async function expectCarriesAttachment(notification: AnyDatabaseNotification<Config> | undefined) {
  expect(notification).toBeDefined();
  expect(notification?.attachments).toHaveLength(1);
  const [attachment] = notification?.attachments ?? [];
  expect(attachment).toMatchObject({ filename: 'report.txt', description: 'Q3' });
  expect((await attachment.file.read()).toString()).toBe(FILE_CONTENT);
}

type ReadCase = {
  oneOff?: boolean;
  state?: RowState;
  read: (backend: Backend, seeded: Seeded) => Promise<unknown>;
};

const future = () => new Date(Date.now() + DAY);
const past = () => new Date(Date.now() - DAY);

/**
 * Every method that returns notifications, keyed by method name; a suffix in parentheses names a
 * second path through the same method.
 */
const READS: Record<string, ReadCase> = {
  persistNotification: { read: async (_backend, { created }) => created },
  persistNotificationUpdate: {
    read: (backend, { id }) => backend.persistNotificationUpdate(id, { title: 'Updated' }),
  },
  persistOneOffNotification: { oneOff: true, read: async (_backend, { created }) => created },
  persistOneOffNotificationUpdate: {
    oneOff: true,
    read: (backend, { id }) => backend.persistOneOffNotificationUpdate(id, { title: 'Updated' }),
  },
  getAllPendingNotifications: {
    state: { sendAfter: past() },
    read: (backend) => backend.getAllPendingNotifications(),
  },
  getPendingNotifications: { read: (backend) => backend.getPendingNotifications(0, 10) },
  getAllFutureNotifications: {
    state: { status: 'FAILED', sendAfter: future() },
    read: (backend) => backend.getAllFutureNotifications(),
  },
  getFutureNotifications: {
    state: { status: 'FAILED', sendAfter: future() },
    read: (backend) => backend.getFutureNotifications(0, 10),
  },
  getAllFutureNotificationsFromUser: {
    state: { status: 'FAILED', sendAfter: future() },
    read: (backend, { userId }) => backend.getAllFutureNotificationsFromUser(userId as number),
  },
  getFutureNotificationsFromUser: {
    state: { status: 'FAILED', sendAfter: future() },
    read: (backend, { userId }) => backend.getFutureNotificationsFromUser(userId as number, 0, 10),
  },
  getAllNotifications: { read: (backend) => backend.getAllNotifications() },
  getNotifications: { read: (backend) => backend.getNotifications(0, 10) },
  getNotification: { read: (backend, { id }) => backend.getNotification(id, false) },
  getOneOffNotification: {
    oneOff: true,
    read: (backend, { id }) => backend.getOneOffNotification(id, false),
  },
  getAllOneOffNotifications: {
    oneOff: true,
    read: (backend) => backend.getAllOneOffNotifications(),
  },
  getOneOffNotifications: {
    oneOff: true,
    read: (backend) => backend.getOneOffNotifications(0, 10),
  },
  filterNotifications: {
    read: (backend, { id }) => backend.filterNotifications({ id }, 0, 10),
  },
  filterAllInAppUnreadNotifications: {
    state: { status: 'SENT' },
    read: (backend, { userId }) => backend.filterAllInAppUnreadNotifications(userId as number),
  },
  filterInAppUnreadNotifications: {
    state: { status: 'SENT' },
    read: (backend, { userId }) => backend.filterInAppUnreadNotifications(userId as number, 0, 10),
  },
  markAsSent: { read: (backend, { id }) => backend.markAsSent(id) },
  'markAsSent (already sent by another worker)': {
    state: { status: 'SENT' },
    read: (backend, { id }) => backend.markAsSent(id),
  },
  markAsFailed: { read: (backend, { id }) => backend.markAsFailed(id) },
  'markAsFailed (already failed by another worker)': {
    state: { status: 'FAILED' },
    read: (backend, { id }) => backend.markAsFailed(id),
  },
  markAsRead: { state: { status: 'SENT' }, read: (backend, { id }) => backend.markAsRead(id) },
  requeueNotification: {
    state: { status: 'FAILED' },
    read: (backend, { id }) => backend.requeueNotification(id, {}),
  },
  repinNotification: { read: (backend, { id }) => backend.repinNotification(id, 3, {}) },
  'repinNotification (already on the version)': {
    state: { requestedTemplateVersion: 3 },
    read: (backend, { id }) => backend.repinNotification(id, 3, {}),
  },
};

/** Every other method on the backend, none of which returns a notification. */
const RETURNS_NO_NOTIFICATION = new Set([
  // Public
  'getBackendIdentifier',
  'injectAttachmentManager',
  'injectLogger',
  'serializeNotification', // serializes a row the caller passes in; reads nothing
  'deserializeNotification',
  'deserializeNotificationForUpdate',
  'applyReplicationSnapshotIfNewer',
  'cancelNotification',
  'filterNotificationVersions',
  'repinNotifications',
  'requeueNotifications',
  'getUserEmailFromNotification',
  'storeAdapterAndContextUsed',
  'storeTemplateVersion',
  'bulkPersistNotifications',
  'getFilterCapabilities',
  'getActionCapabilities',
  'getAttachmentFile',
  'findAttachmentFileByChecksum',
  'deleteAttachmentFile',
  'getOrphanedAttachmentFiles',
  'getAttachments',
  'deleteNotificationAttachment',
  // Internal
  'isDuplicateReplicationConflict',
  'isRecordNotFoundError',
  'buildStatusWhere',
  'stringFilterLookupToPrismaWhere',
  'convertNotificationFilterToPrismaWhere',
  'convertNotificationOrderByToPrismaOrderBy',
  'serializeAnyNotification',
  'serializeRegularNotification',
  'serializeOneOffNotification',
  'buildCreateData',
  'deserializeRegularNotification',
  'buildOneOffNotificationData',
  'buildUpdateData',
  'buildOneOffInputUpdateData',
  'getOrCreateFileRecordForUploadInTransaction',
  'createNotificationAttachmentLinkInTransaction',
  'getAttachmentFileInTransaction',
  'findAttachmentFileByChecksumInTransaction',
  'createNotificationWithAttachments', // reached through persistNotification, walked above
  'getAttachmentManager',
  'runInteractiveTransaction',
  'assertTenantUnchanged',
  'runBulkAction',
  'assertUnchangedSince',
  'changedError',
  'processAndStoreAttachmentsInTransaction',
  'serializeAttachmentFileRecord',
  'serializeStoredAttachment',
]);

const methodOf = (name: string) => name.split(' ')[0];

describe('attachments on a real Prisma client', () => {
  it('persists a notification with an attachment through $transaction', async () => {
    const backend = createBackend(new MemoryAttachmentManager());

    const { created } = await seed(backend);

    await expectCarriesAttachment(created);
    expect(await db.prisma.notificationAttachment.count()).toBe(1);
  });

  it('persists through a client returned by $extends', async () => {
    const manager = new MemoryAttachmentManager();
    const extended = db.prisma.$extends({});
    const backend = new PrismaNotificationBackendFactory<Config>().create(extended, manager);
    const user = await db.prisma.user.create({ data: { email: 'extended@example.test' } });

    const created = await backend.persistNotification({
      ...content,
      userId: user.id,
      sendAfter: null,
      attachments: attachments(),
    });

    await expectCarriesAttachment(created);
  });

  it('sends a scheduled notification with its attachment once it falls due', async () => {
    const backend = createBackend(new MemoryAttachmentManager());
    const { id } = await seed(backend, { state: { sendAfter: future() } });
    expect(await backend.getPendingNotifications(0, 10)).toEqual([]);

    await db.prisma.notification.update({ where: { id }, data: { sendAfter: past() } });
    const pending = await backend.getPendingNotifications(0, 10);

    expect(pending.map((notification) => notification.id)).toEqual([id]);
    await expectCarriesAttachment(pending[0]);
  });

  describe('every read returns the notification with its attachment', () => {
    it.each(Object.entries(READS))('%s', async (_name, { oneOff, state, read }) => {
      const backend = createBackend(new MemoryAttachmentManager());
      const seeded = await seed(backend, { oneOff, state });

      const result = await read(backend, seeded);

      const notifications = (Array.isArray(result) ? result : [result]) as
        | AnyDatabaseNotification<Config>[]
        | undefined[];
      await expectCarriesAttachment(
        notifications.find((notification) => notification?.id === seeded.id),
      );
    });
  });

  it('walks every backend method that returns notifications', () => {
    const methods = Object.getOwnPropertyNames(PrismaNotificationBackend.prototype).filter(
      (name) => name !== 'constructor',
    );
    const walked = new Set(Object.keys(READS).map(methodOf));

    // A new method has to be walked above or listed as returning no notification.
    expect(
      methods.filter((name) => !walked.has(name) && !RETURNS_NO_NOTIFICATION.has(name)),
    ).toEqual([]);
    // And neither list may name a method that no longer exists.
    expect(
      [...walked, ...RETURNS_NO_NOTIFICATION].filter((name) => !methods.includes(name)),
    ).toEqual([]);
  });

  it('reads no attachments without an attachment manager, and does not fail', async () => {
    const { id } = await seed(createBackend(new MemoryAttachmentManager()));

    const [pending] = await createBackend().getPendingNotifications(0, 10);

    expect(pending.id).toBe(id);
    expect(pending.attachments).toBeUndefined();
  });
});
