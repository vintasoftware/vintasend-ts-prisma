/**
 * `runInteractiveTransaction` has to call `$transaction` on the client. Prisma's implementation
 * reads `this`, so taken off the client and called bare it throws before running anything; the
 * fake below behaves the same way, which plain-object doubles never did.
 */
import type { BaseAttachmentManager } from 'vintasend';
import { describe, expect, it, vi } from 'vitest';

import { PrismaNotificationBackendFactory } from '../index.js';
import { NotificationStatusEnum, NotificationTypeEnum } from '../prisma-notification-backend.js';

type Config = {
  ContextMap: { greeting: { generate: (params: { name: string }) => Promise<{ name: string }> } };
  NotificationIdType: number;
  UserIdType: number;
};

const row = {
  id: 1,
  userId: 7,
  emailOrPhone: null,
  firstName: null,
  lastName: null,
  notificationType: NotificationTypeEnum.EMAIL,
  title: 'Hello',
  bodyTemplate: 'body',
  contextName: 'greeting',
  contextParameters: { name: 'Ada' },
  sendAfter: null,
  subjectTemplate: 'subject',
  status: NotificationStatusEnum.PENDING_SEND,
  contextUsed: null,
  extraParams: null,
  tenant: null,
  adapterUsed: null,
  gitCommitSha: null,
  requestedTemplateVersion: null,
  usedTemplateVersion: null,
  notificationVersion: 'v1',
  sentAt: null,
  readAt: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  attachments: [],
};

/** A client whose `$transaction` needs its receiver, like Prisma's. */
class ReceiverBoundClient {
  readonly #transactionClient = {
    notification: {
      create: vi.fn(async () => row),
      findUnique: vi.fn(async () => row),
    },
    attachmentFile: {
      findUnique: vi.fn(async () => null),
      create: vi.fn(async () => ({})),
    },
    notificationAttachment: {
      create: vi.fn(async () => ({})),
    },
  };

  notification = { create: vi.fn(), findMany: vi.fn(), update: vi.fn(), findUnique: vi.fn() };
  attachmentFile = { findUnique: vi.fn(), create: vi.fn(), delete: vi.fn(), findMany: vi.fn() };
  notificationAttachment = {
    findMany: vi.fn(),
    delete: vi.fn(),
    deleteMany: vi.fn(),
    create: vi.fn(),
  };

  get transactionClient() {
    return this.#transactionClient;
  }

  async $transaction<R>(fn: (tx: ReceiverBoundClient['transactionClient']) => Promise<R>) {
    // Reading a private field throws a TypeError unless `this` is this client.
    return fn(this.#transactionClient);
  }
}

describe('runInteractiveTransaction', () => {
  it('calls $transaction on the client, so persisting a notification with an attachment works', async () => {
    const client = new ReceiverBoundClient();
    const attachmentManager = {
      fileToBuffer: vi.fn(async () => Buffer.from('report')),
      calculateChecksum: vi.fn(() => 'checksum-1'),
      uploadFile: vi.fn(async () => ({
        id: 'file-1',
        filename: 'report.txt',
        contentType: 'text/plain',
        size: 6,
        checksum: 'checksum-1',
        storageIdentifiers: { id: 'file-1' },
        createdAt: new Date(),
        updatedAt: new Date(),
      })),
      reconstructAttachmentFile: vi.fn(),
      deleteFileByIdentifiers: vi.fn(),
      detectContentType: vi.fn(),
    } as unknown as BaseAttachmentManager;
    const backend = new PrismaNotificationBackendFactory<Config>().create(
      client as never,
      attachmentManager,
    );

    const created = await backend.persistNotification({
      userId: 7,
      notificationType: NotificationTypeEnum.EMAIL,
      title: 'Hello',
      bodyTemplate: 'body',
      contextName: 'greeting',
      contextParameters: { name: 'Ada' },
      sendAfter: null,
      subjectTemplate: 'subject',
      extraParams: null,
      attachments: [{ file: Buffer.from('report'), filename: 'report.txt' }],
    });

    expect(created.id).toBe(1);
    expect(client.transactionClient.notificationAttachment.create).toHaveBeenCalledWith({
      data: { notificationId: 1, fileId: 'file-1', description: null },
    });
  });
});
