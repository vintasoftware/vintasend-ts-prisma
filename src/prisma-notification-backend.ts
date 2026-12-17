import { randomUUID } from 'node:crypto';
import type {
  AnyDatabaseNotification,
  AnyNotification,
  AttachmentFileRecord,
  BaseAttachmentManager,
  BaseLogger,
  BaseNotificationBackend,
  BaseNotificationTypeConfig,
  BulkNotificationActionOptions,
  BulkNotificationActionResult,
  BulkNotificationWriteOptions,
  BulkRequeueNotificationOptions,
  DatabaseNotification,
  DatabaseOneOffNotification,
  InputJsonValue,
  JsonValue,
  Notification,
  NotificationActionCapabilities,
  NotificationAttachment,
  NotificationFilter,
  NotificationOrderBy,
  NotificationStatus,
  NotificationType,
  NotificationVersion,
  NotificationWriteOptions,
  NotificationWriteResult,
  OneOffNotificationInput,
  RepinNotificationOptions,
  RequeueNotificationOptions,
  StorageIdentifiers,
  StoredAttachment,
} from 'vintasend';
import {
  isAttachmentReference,
  log,
  logCount,
  logId,
  NotificationActionError,
  REPINNABLE_NOTIFICATION_STATUSES,
  REQUEUEABLE_NOTIFICATION_STATUSES,
} from 'vintasend';

export const NotificationStatusEnum = {
  PENDING_SEND: 'PENDING_SEND',
  SENT: 'SENT',
  FAILED: 'FAILED',
  READ: 'READ',
  CANCELLED: 'CANCELLED',
} as const;

export const NotificationTypeEnum = {
  EMAIL: 'EMAIL',
  PUSH: 'PUSH',
  SMS: 'SMS',
  IN_APP: 'IN_APP',
} as const;

export interface PrismaNotificationModel<IdType, UserId> {
  id: IdType;
  userId: UserId | null;
  // One-off notification fields (optional)
  emailOrPhone: string | null;
  firstName: string | null;
  lastName: string | null;
  // Common fields
  notificationType: NotificationType;
  title: string | null;
  bodyTemplate: string;
  contextName: string;
  contextParameters: JsonValue;
  sendAfter: Date | null;
  subjectTemplate: string | null;
  status: NotificationStatus;
  contextUsed: JsonValue | null;
  extraParams: JsonValue | null;
  tenant: string | null;
  adapterUsed: string | null;
  sentAt: Date | null;
  readAt: Date | null;
  gitCommitSha: string | null;
  // Which version of `bodyTemplate` this notification renders, and which one actually rendered
  // it. Both nullable: a notification whose renderer does not version templates has neither.
  requestedTemplateVersion: number | null;
  usedTemplateVersion: number | null;
  // The version token the primary backend generated for the notification's last write, copied
  // as it is by replication. Null on a row no write has touched since the column was added.
  notificationVersion: string | null;
  createdAt: Date;
  updatedAt: Date;
  user?: {
    email: string;
  };
  attachments?: PrismaNotificationAttachmentModel[];
}

export interface PrismaAttachmentFileModel {
  id: string;
  filename: string;
  contentType: string;
  size: number;
  checksum: string;
  storageIdentifiers?: JsonValue;
  storageMetadata?: JsonValue;
  createdAt: Date;
  updatedAt: Date;
}

export interface PrismaNotificationAttachmentModel {
  id: string;
  notificationId: number;
  fileId: string;
  description: string | null;
  createdAt: Date;
  updatedAt: Date;
  attachmentFile?: PrismaAttachmentFileModel;
}

type PrismaDateRangeFilter = {
  gte?: Date;
  lte?: Date;
};

type StringFilterLookup = {
  lookup: 'exact' | 'startsWith' | 'endsWith' | 'includes';
  value: string;
  caseSensitive?: boolean;
};

type StringFieldFilter = string | StringFilterLookup;

function isStringFilterLookup(value: StringFieldFilter): value is StringFilterLookup {
  return typeof value === 'object' && value !== null && 'lookup' in value && 'value' in value;
}

type PrismaStringFilter = {
  equals?: string;
  startsWith?: string;
  endsWith?: string;
  contains?: string;
  mode?: 'default' | 'insensitive';
};

type PrismaOrderByField = 'sendAfter' | 'sentAt' | 'readAt' | 'createdAt' | 'updatedAt';

type PrismaOrderDirection = 'asc' | 'desc';

type PrismaOrderBy = {
  [key in PrismaOrderByField]?: PrismaOrderDirection;
};

type PrismaNotificationWhereInput<NotificationIdType, UserIdType> = {
  AND?: PrismaNotificationWhereInput<NotificationIdType, UserIdType>[];
  OR?: PrismaNotificationWhereInput<NotificationIdType, UserIdType>[];
  NOT?:
    | PrismaNotificationWhereInput<NotificationIdType, UserIdType>
    | PrismaNotificationWhereInput<NotificationIdType, UserIdType>[];
  id?: NotificationIdType | { in: NotificationIdType[] };
  status?: NotificationStatus | { not: NotificationStatus } | { in: NotificationStatus[] };
  notificationType?: NotificationType | { in: NotificationType[] };
  sendAfter?: { gt: Date } | null | { not: null } | PrismaDateRangeFilter;
  userId?: UserIdType | null;
  emailOrPhone?: string | { not: null };
  adapterUsed?: string | { in: string[] };
  bodyTemplate?: string | PrismaStringFilter;
  subjectTemplate?: string | PrismaStringFilter;
  contextName?: string | PrismaStringFilter;
  tenant?: string | { in: string[] };
  createdAt?: PrismaDateRangeFilter;
  sentAt?: PrismaDateRangeFilter;
  readAt?: null | PrismaDateRangeFilter;
  requestedTemplateVersion?: number | null | { not: null } | { in: number[] };
  usedTemplateVersion?: number | { in: number[] };
};

/**
 * The version token a row is at: what `filterNotificationVersions` hands out, reads return as
 * `notificationVersion`, and `expectedVersion` is compared against.
 *
 * That is the `notificationVersion` column. Every write this backend makes sets it: to a new UUID
 * on the primary, or to the primary's token on a replica. A row no write has touched since the
 * column was added has it null, and its token is then `updatedAt` as an ISO 8601 string, the token
 * earlier versions of this backend handed out, so a token listed before the upgrade still works.
 * Callers compare tokens for equality only.
 */
function effectiveVersion(row: { notificationVersion: string | null; updatedAt: Date }): string {
  return row.notificationVersion ?? row.updatedAt.toISOString();
}

/** The token a write stores: the one it was handed when replicating, or a new one. */
function nextVersion(options: NotificationWriteOptions | undefined): string {
  return options?.notificationVersion ?? randomUUID();
}

/** The `updatedAt` a legacy token names, or `null` when the token is not one. */
function parseLegacyVersionToken(token: string): Date | null {
  const parsed = new Date(token);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString() !== token ? null : parsed;
}

/**
 * The `WHERE` condition that holds only while a row is at `expectedVersion`. It goes into the
 * conditional `UPDATE` itself, so the check and the write are one statement and a write landing
 * in between makes the `UPDATE` match nothing.
 *
 * A token that reads as a legacy `updatedAt` token also matches a row whose column is still null
 * and whose `updatedAt` is that instant. Once any write sets the column, only the column counts.
 */
function expectedVersionWhere(expectedVersion: string) {
  const legacyUpdatedAt = parseLegacyVersionToken(expectedVersion);
  if (legacyUpdatedAt === null) {
    return { notificationVersion: expectedVersion };
  }
  return {
    OR: [
      { notificationVersion: expectedVersion },
      { notificationVersion: null, updatedAt: legacyUpdatedAt },
    ],
  };
}

// biome-ignore lint/suspicious/noExplicitAny: This is a generic type for the Prisma client delegate types, which can vary greatly depending on the consumer's Prisma schema, so we allow any here.
type AsFunction<T> = Extract<T, (...args: any[]) => unknown>;

type FirstArg<T> = Parameters<AsFunction<T>>[0];

type FnReturn<T> = ReturnType<AsFunction<T>>;

type PromiseResolved<T> = T extends PromiseLike<infer R> ? R : never;

type ArrayItem<T> = T extends readonly (infer I)[] ? I : never;

type NotificationFindManyFn<Client> = Client extends {
  notification: { findMany: infer Fn };
}
  ? Fn
  : never;

type NotificationCreateFn<Client> = Client extends {
  notification: { create: infer Fn };
}
  ? Fn
  : never;

type NotificationCreateManyAndReturnFn<Client> = Client extends {
  notification: { createManyAndReturn: infer Fn };
}
  ? Fn
  : never;

type NotificationUpdateFn<Client> = Client extends {
  notification: { update: infer Fn };
}
  ? Fn
  : never;

type NotificationFindUniqueFn<Client> = Client extends {
  notification: { findUnique: infer Fn };
}
  ? Fn
  : never;

type AttachmentFileFindUniqueFn<Client> = Client extends {
  attachmentFile: { findUnique: infer Fn };
}
  ? Fn
  : never;

type AttachmentFileCreateFn<Client> = Client extends {
  attachmentFile: { create: infer Fn };
}
  ? Fn
  : never;

type AttachmentFileDeleteFn<Client> = Client extends {
  attachmentFile: { delete: infer Fn };
}
  ? Fn
  : never;

type AttachmentFileFindManyFn<Client> = Client extends {
  attachmentFile: { findMany: infer Fn };
}
  ? Fn
  : never;

type NotificationAttachmentFindManyFn<Client> = Client extends {
  notificationAttachment: { findMany: infer Fn };
}
  ? Fn
  : never;

type NotificationAttachmentDeleteFn<Client> = Client extends {
  notificationAttachment: { delete: infer Fn };
}
  ? Fn
  : never;

type NotificationAttachmentDeleteManyFn<Client> = Client extends {
  notificationAttachment: { deleteMany: infer Fn };
}
  ? Fn
  : never;

type NotificationAttachmentCreateFn<Client> = Client extends {
  notificationAttachment: { create: infer Fn };
}
  ? Fn
  : never;

export type NotificationPrismaDelegateTypes<NotificationIdType, UserIdType> = {
  notificationFindManyArgs: unknown;
  notificationCreateArgs: unknown;
  notificationCreateManyAndReturnArgs: unknown;
  notificationUpdateArgs: unknown;
  notificationFindUniqueArgs: unknown;
  attachmentFileFindUniqueArgs: unknown;
  attachmentFileCreateArgs: unknown;
  attachmentFileDeleteArgs: unknown;
  attachmentFileFindManyArgs: unknown;
  notificationAttachmentFindManyArgs: unknown;
  notificationAttachmentDeleteArgs: unknown;
  notificationAttachmentDeleteManyArgs: unknown;
  notificationAttachmentCreateArgs: unknown;
  notificationModel: PrismaNotificationModel<NotificationIdType, UserIdType>;
  attachmentFileModel: PrismaAttachmentFileModel;
  notificationAttachmentModel: PrismaNotificationAttachmentModel;
};

export type InferNotificationPrismaDelegateTypesFromClient<
  Client,
  _NotificationIdType,
  _UserIdType,
> = {
  notificationFindManyArgs: FirstArg<NotificationFindManyFn<Client>>;
  notificationCreateArgs: FirstArg<NotificationCreateFn<Client>>;
  notificationCreateManyAndReturnArgs: FirstArg<NotificationCreateManyAndReturnFn<Client>>;
  notificationUpdateArgs: FirstArg<NotificationUpdateFn<Client>>;
  notificationFindUniqueArgs: FirstArg<NotificationFindUniqueFn<Client>>;
  attachmentFileFindUniqueArgs: FirstArg<AttachmentFileFindUniqueFn<Client>>;
  attachmentFileCreateArgs: FirstArg<AttachmentFileCreateFn<Client>>;
  attachmentFileDeleteArgs: FirstArg<AttachmentFileDeleteFn<Client>>;
  attachmentFileFindManyArgs: FirstArg<AttachmentFileFindManyFn<Client>>;
  notificationAttachmentFindManyArgs: FirstArg<NotificationAttachmentFindManyFn<Client>>;
  notificationAttachmentDeleteArgs: FirstArg<NotificationAttachmentDeleteFn<Client>>;
  notificationAttachmentDeleteManyArgs: FirstArg<NotificationAttachmentDeleteManyFn<Client>>;
  notificationAttachmentCreateArgs: FirstArg<NotificationAttachmentCreateFn<Client>>;
  notificationModel: NonNullable<PromiseResolved<FnReturn<NotificationFindUniqueFn<Client>>>>;
  attachmentFileModel: NonNullable<PromiseResolved<FnReturn<AttachmentFileFindUniqueFn<Client>>>>;
  notificationAttachmentModel: ArrayItem<
    PromiseResolved<FnReturn<NotificationAttachmentFindManyFn<Client>>>
  >;
};

interface NotificationPrismaDelegates<
  NotificationIdType,
  UserIdType,
  DelegateTypes extends NotificationPrismaDelegateTypes<NotificationIdType, UserIdType>,
> {
  notification: {
    findMany(
      args?: DelegateTypes['notificationFindManyArgs'],
    ): Promise<DelegateTypes['notificationModel'][]>;
    create(
      args: DelegateTypes['notificationCreateArgs'],
    ): Promise<DelegateTypes['notificationModel']>;
    createManyAndReturn(
      args: DelegateTypes['notificationCreateManyAndReturnArgs'],
    ): Promise<DelegateTypes['notificationModel'][]>;
    update(
      args: DelegateTypes['notificationUpdateArgs'],
    ): Promise<DelegateTypes['notificationModel']>;
    findUnique(
      args: DelegateTypes['notificationFindUniqueArgs'],
    ): Promise<DelegateTypes['notificationModel'] | null>;
  };
  attachmentFile: {
    findUnique(
      args: DelegateTypes['attachmentFileFindUniqueArgs'],
    ): Promise<DelegateTypes['attachmentFileModel'] | null>;
    create(
      args: DelegateTypes['attachmentFileCreateArgs'],
    ): Promise<DelegateTypes['attachmentFileModel']>;
    delete(
      args: DelegateTypes['attachmentFileDeleteArgs'],
    ): Promise<DelegateTypes['attachmentFileModel']>;
    findMany(
      args?: DelegateTypes['attachmentFileFindManyArgs'],
    ): Promise<DelegateTypes['attachmentFileModel'][]>;
  };
  notificationAttachment: {
    findMany(
      args: DelegateTypes['notificationAttachmentFindManyArgs'],
    ): Promise<DelegateTypes['notificationAttachmentModel'][]>;
    delete(
      args: DelegateTypes['notificationAttachmentDeleteArgs'],
    ): Promise<DelegateTypes['notificationAttachmentModel']>;
    deleteMany(args: DelegateTypes['notificationAttachmentDeleteManyArgs']): Promise<{
      count: number;
    }>;
    create(
      args: DelegateTypes['notificationAttachmentCreateArgs'],
    ): Promise<DelegateTypes['notificationAttachmentModel']>;
  };
}

type PrismaInteractiveTransactionOptions<TransactionIsolationLevel extends string> = {
  maxWait?: number;
  timeout?: number;
  isolationLevel?: TransactionIsolationLevel;
};

export interface NotificationPrismaTransactionClientInterface<
  NotificationIdType,
  UserIdType,
  DelegateTypes extends NotificationPrismaDelegateTypes<NotificationIdType, UserIdType>,
> extends NotificationPrismaDelegates<NotificationIdType, UserIdType, DelegateTypes> {}

export interface NotificationPrismaClientInterface<
  NotificationIdType,
  UserIdType,
  // biome-ignore lint/suspicious/noExplicitAny: This is a generic type for the transaction runner function, which can vary greatly depending on the Prisma client setup, so we allow any here.
  TransactionRunner extends (...args: any[]) => Promise<unknown>,
  // biome-ignore lint/correctness/noUnusedVariables: Delegate types are used for typing the transaction client interface and come from consumer-generated Prisma client types.
  DelegateTypes extends NotificationPrismaDelegateTypes<NotificationIdType, UserIdType>,
> {
  $transaction: TransactionRunner;
}

export interface NotificationPrismaClientInterface<
  NotificationIdType,
  UserIdType,
  // biome-ignore lint/correctness/noUnusedVariables: Transaction runner type comes from consumer-generated Prisma client types.
  // biome-ignore lint/suspicious/noExplicitAny: This is a generic type for the transaction runner function, which can vary greatly depending on the Prisma client setup, so we allow any here.
  TransactionRunner extends (...args: any[]) => Promise<unknown>,
  DelegateTypes extends NotificationPrismaDelegateTypes<NotificationIdType, UserIdType>,
> extends NotificationPrismaDelegates<NotificationIdType, UserIdType, DelegateTypes> {}

type InteractiveTransactionRunner<
  NotificationIdType,
  UserIdType,
  TransactionIsolationLevel extends string,
  DelegateTypes extends NotificationPrismaDelegateTypes<NotificationIdType, UserIdType>,
> = <R>(
  fn: (
    prisma: NotificationPrismaTransactionClientInterface<
      NotificationIdType,
      UserIdType,
      DelegateTypes
    >,
  ) => Promise<R>,
  options?: PrismaInteractiveTransactionOptions<TransactionIsolationLevel>,
) => Promise<R>;

type InferTransactionIsolationLevel<TransactionRunner> =
  TransactionRunner extends <R>(
    // biome-ignore lint/suspicious/noExplicitAny: This is a generic type for the transaction runner function, which can vary greatly depending on the Prisma client setup, so we allow any here.
    fn: (...args: any[]) => Promise<R>,
    options?: { isolationLevel?: infer L },
  ) => Promise<R>
    ? Extract<L, string>
    : string;

// cause typescript not to expand types and preserve names
type NoExpand<T> = T extends unknown ? T : never;

/**
 * The `include` for every notification read whose row goes back to a caller, so every method
 * returns the same shape. The send path depends on it: `VintaSend` hands what
 * `getPendingNotifications` returns straight to the adapter, which sends
 * `notification.attachments` and loads nothing itself.
 *
 * It is read whether or not an attachment manager is set. Without one, `serializeAnyNotification`
 * still leaves `attachments` undefined, since it cannot rebuild a `StoredAttachment`; the relation
 * is one indexed lookup on `notificationId`, and empty for a notification with no attachment.
 *
 * Reads that only feed a decision (`assertTenantUnchanged`, `markAsRead`'s pre-check, the bulk
 * actions) and `filterNotificationVersions`, which selects three columns, leave it out.
 */
const notificationWithAttachmentsInclude = {
  attachments: {
    include: {
      attachmentFile: true as const,
    },
  },
} as const;

// this type assumes the passed object is entirely optional
type AtLeast<O extends object, K extends string> = NoExpand<
  O extends unknown
    ?
        | (K extends keyof O ? { [P in K]: O[P] } & O : O)
        | ({ [P in keyof O as P extends K ? K : never]-?: O[P] } & O)
    : never
>;

export interface BaseNotificationCreateInput<_UserIdType, NotificationIdType = unknown> {
  id?: NotificationIdType;
  // Common fields
  notificationType: NotificationType;
  title?: string | null;
  bodyTemplate: string;
  contextName: string;
  contextParameters: InputJsonValue;
  sendAfter?: Date | null;
  subjectTemplate?: string | null;
  status?: NotificationStatus;
  contextUsed?: InputJsonValue;
  extraParams?: InputJsonValue;
  tenant?: string | null;
  adapterUsed?: string | null;
  sentAt?: Date | null;
  readAt?: Date | null;
  gitCommitSha?: string | null;
  requestedTemplateVersion?: number | null;
  usedTemplateVersion?: number | null;
  notificationVersion?: string | null;
  emailOrPhone?: string | null;
  firstName?: string | null;
  lastName?: string | null;
}

// Prisma-compatible type for creating notifications
export type PrismaNotificationCreateData<UserIdType> = BaseNotificationCreateInput<UserIdType> & {
  userId?: UserIdType | null;
  user?: { connect: { id: UserIdType } };
};

export interface BaseNotificationUpdateInput<UserIdType> {
  user?: {
    connect?: AtLeast<
      {
        id?: UserIdType;
        email?: string;
      },
      'id' | 'email'
    >;
  };
  emailOrPhone?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  notificationType?: NotificationType;
  title?: string | null;
  bodyTemplate?: string;
  contextName?: string;
  contextParameters?: InputJsonValue;
  sendAfter?: Date | null;
  subjectTemplate?: string | null;
  status?: NotificationStatus;
  contextUsed?: InputJsonValue;
  extraParams?: InputJsonValue;
  tenant?: string | null;
  adapterUsed?: string | null;
  sentAt?: Date | null;
  readAt?: Date | null;
  gitCommitSha?: string | null;
  requestedTemplateVersion?: number | null;
  usedTemplateVersion?: number | null;
  notificationVersion?: string | null;
}

function convertJsonValueToRecord(jsonValue: JsonValue): Record<string, string | number | boolean> {
  if (typeof jsonValue === 'object' && !Array.isArray(jsonValue)) {
    return jsonValue as Record<string, string | number | boolean>;
  }

  throw new Error('Invalid JSON value. It should be an object.');
}

export class PrismaNotificationBackend<
  Client extends NotificationPrismaClientInterface<
    Config['NotificationIdType'],
    Config['UserIdType'],
    TransactionRunner,
    DelegateTypes
  >,
  Config extends BaseNotificationTypeConfig,
  TransactionIsolationLevel extends string,
  // biome-ignore lint/suspicious/noExplicitAny: This is a generic type for the transaction runner function, which can vary greatly depending on the Prisma client setup, so we allow any here.
  TransactionRunner extends (...args: any[]) => Promise<unknown>,
  DelegateTypes extends NotificationPrismaDelegateTypes<
    Config['NotificationIdType'],
    Config['UserIdType']
  >,
> implements BaseNotificationBackend<Config>
{
  private logger?: BaseLogger;

  private isDuplicateReplicationConflict(error: unknown): boolean {
    const normalizedError = String(error).toLowerCase();

    return (
      normalizedError.includes('duplicate') ||
      normalizedError.includes('unique') ||
      normalizedError.includes('already exists') ||
      normalizedError.includes('conflict')
    );
  }

  private isRecordNotFoundError(error: unknown): boolean {
    if (typeof error === 'object' && error !== null && 'code' in error) {
      const errorCode = (error as { code?: unknown }).code;

      if (errorCode === 'P2025') {
        return true;
      }
    }

    const normalizedError = String(error).toLowerCase();

    return (
      normalizedError.includes('no record was found for an update') ||
      normalizedError.includes('required but not found')
    );
  }

  constructor(
    private prismaClient: Client,
    private attachmentManager?: BaseAttachmentManager,
    private identifier = 'default-prisma',
  ) {}

  getBackendIdentifier(): string {
    return this.identifier;
  }

  /**
   * Inject attachment manager (called by VintaSend when both service and backend exist)
   */
  injectAttachmentManager(manager: BaseAttachmentManager): void {
    this.attachmentManager = manager;
  }

  /**
   * Inject logger for debugging and monitoring
   */
  injectLogger(logger: BaseLogger): void {
    this.logger = logger;
  }

  /**
   * Build a where clause for status-based updates
   */
  private buildStatusWhere(
    id: Config['NotificationIdType'],
    opts: { checkStatus?: NotificationStatus } = {},
  ) {
    const where: {
      id: Config['NotificationIdType'];
      status?: NotificationStatus;
    } = {
      id: id as Config['NotificationIdType'],
    };

    if (opts.checkStatus) {
      where.status = opts.checkStatus;
    }

    return where;
  }

  private stringFilterLookupToPrismaWhere(filter: StringFieldFilter): string | PrismaStringFilter {
    if (!isStringFilterLookup(filter)) {
      return filter;
    }

    const mode = filter.caseSensitive === false ? 'insensitive' : 'default';

    switch (filter.lookup) {
      case 'exact':
        return { equals: filter.value, mode };
      case 'startsWith':
        return { startsWith: filter.value, mode };
      case 'endsWith':
        return { endsWith: filter.value, mode };
      case 'includes':
        return { contains: filter.value, mode };
      default:
        return filter.value;
    }
  }

  private convertNotificationFilterToPrismaWhere(
    filter: NotificationFilter<Config>,
  ): PrismaNotificationWhereInput<Config['NotificationIdType'], Config['UserIdType']> {
    if ('and' in filter) {
      return {
        AND: filter.and.map((subFilter) => this.convertNotificationFilterToPrismaWhere(subFilter)),
      };
    }

    if ('or' in filter) {
      return {
        OR: filter.or.map((subFilter) => this.convertNotificationFilterToPrismaWhere(subFilter)),
      };
    }

    if ('not' in filter) {
      return {
        NOT: this.convertNotificationFilterToPrismaWhere(filter.not),
      };
    }

    const where: PrismaNotificationWhereInput<Config['NotificationIdType'], Config['UserIdType']> =
      {};

    if (filter.id !== undefined) {
      where.id = Array.isArray(filter.id) ? { in: filter.id } : filter.id;
    }

    if (filter.status !== undefined) {
      where.status = Array.isArray(filter.status) ? { in: filter.status } : filter.status;
    }

    if (filter.notificationType !== undefined) {
      where.notificationType = Array.isArray(filter.notificationType)
        ? { in: filter.notificationType }
        : filter.notificationType;
    }

    if (filter.adapterUsed !== undefined) {
      where.adapterUsed = Array.isArray(filter.adapterUsed)
        ? { in: filter.adapterUsed }
        : filter.adapterUsed;
    }

    if (filter.userId !== undefined) {
      where.userId = filter.userId;
    }

    if (filter.bodyTemplate !== undefined) {
      where.bodyTemplate = this.stringFilterLookupToPrismaWhere(filter.bodyTemplate);
    }

    if (filter.subjectTemplate !== undefined) {
      where.subjectTemplate = this.stringFilterLookupToPrismaWhere(filter.subjectTemplate);
    }

    if (filter.contextName !== undefined) {
      where.contextName = this.stringFilterLookupToPrismaWhere(filter.contextName);
    }

    if (filter.tenant !== undefined) {
      where.tenant = Array.isArray(filter.tenant) ? { in: filter.tenant } : filter.tenant;
    }

    if (filter.sendAfterRange) {
      const sendAfterFilter: PrismaDateRangeFilter = {};
      if (filter.sendAfterRange.from) {
        sendAfterFilter.gte = filter.sendAfterRange.from;
      }
      if (filter.sendAfterRange.to) {
        sendAfterFilter.lte = filter.sendAfterRange.to;
      }
      if (Object.keys(sendAfterFilter).length > 0) {
        where.sendAfter = sendAfterFilter;
      }
    }

    if (filter.createdAtRange) {
      const createdAtFilter: PrismaDateRangeFilter = {};
      if (filter.createdAtRange.from) {
        createdAtFilter.gte = filter.createdAtRange.from;
      }
      if (filter.createdAtRange.to) {
        createdAtFilter.lte = filter.createdAtRange.to;
      }
      if (Object.keys(createdAtFilter).length > 0) {
        where.createdAt = createdAtFilter;
      }
    }

    if (filter.sentAtRange) {
      const sentAtFilter: PrismaDateRangeFilter = {};
      if (filter.sentAtRange.from) {
        sentAtFilter.gte = filter.sentAtRange.from;
      }
      if (filter.sentAtRange.to) {
        sentAtFilter.lte = filter.sentAtRange.to;
      }
      if (Object.keys(sentAtFilter).length > 0) {
        where.sentAt = sentAtFilter;
      }
    }

    if (filter.readAtRange) {
      const readAtFilter: PrismaDateRangeFilter = {};
      if (filter.readAtRange.from) {
        readAtFilter.gte = filter.readAtRange.from;
      }
      if (filter.readAtRange.to) {
        readAtFilter.lte = filter.readAtRange.to;
      }
      if (Object.keys(readAtFilter).length > 0) {
        where.readAt = readAtFilter;
      }
    }

    if (filter.requestedTemplateVersion !== undefined) {
      where.requestedTemplateVersion = Array.isArray(filter.requestedTemplateVersion)
        ? { in: filter.requestedTemplateVersion }
        : filter.requestedTemplateVersion;
    }

    if (filter.usedTemplateVersion !== undefined) {
      where.usedTemplateVersion = Array.isArray(filter.usedTemplateVersion)
        ? { in: filter.usedTemplateVersion }
        : filter.usedTemplateVersion;
    }

    // The presence fields go into an AND of their own, so they combine with a range or a version
    // list on the same column instead of replacing it.
    const presence: PrismaNotificationWhereInput<
      Config['NotificationIdType'],
      Config['UserIdType']
    >[] = [];
    if (filter.hasSendAfter !== undefined) {
      presence.push({ sendAfter: filter.hasSendAfter ? { not: null } : null });
    }
    if (filter.hasRequestedTemplateVersion !== undefined) {
      presence.push({
        requestedTemplateVersion: filter.hasRequestedTemplateVersion ? { not: null } : null,
      });
    }
    if (presence.length > 0) {
      where.AND = presence;
    }

    return where;
  }

  private convertNotificationOrderByToPrismaOrderBy(orderBy: NotificationOrderBy): PrismaOrderBy {
    return {
      [orderBy.field]: orderBy.direction,
    };
  }

  /**
   * Serialize a Prisma notification model to either DatabaseNotification or DatabaseOneOffNotification
   * based on whether it has a userId or not (internal implementation)
   */
  private serializeAnyNotification(
    notification: DelegateTypes['notificationModel'],
  ): AnyDatabaseNotification<Config> {
    const baseData = {
      id: notification.id,
      notificationType: notification.notificationType,
      title: notification.title,
      bodyTemplate: notification.bodyTemplate,
      contextName: notification.contextName as string & keyof Config['ContextMap'],
      contextParameters: notification.contextParameters
        ? (notification.contextParameters as Parameters<
            Config['ContextMap'][keyof Config['ContextMap']]['generate']
          >[0])
        : {},
      sendAfter: notification.sendAfter,
      subjectTemplate: notification.subjectTemplate,
      status: notification.status,
      contextUsed: notification.contextUsed as ReturnType<
        Config['ContextMap'][keyof Config['ContextMap']]['generate']
      > extends Promise<infer T>
        ? T
        : ReturnType<Config['ContextMap'][keyof Config['ContextMap']]['generate']>,
      extraParams: notification.extraParams
        ? convertJsonValueToRecord(notification.extraParams)
        : null,
      tenant: notification.tenant,
      adapterUsed: notification.adapterUsed,
      sentAt: notification.sentAt,
      readAt: notification.readAt,
      gitCommitSha: notification.gitCommitSha,
      requestedTemplateVersion: notification.requestedTemplateVersion,
      usedTemplateVersion: notification.usedTemplateVersion,
      notificationVersion: effectiveVersion(notification),
      createdAt: notification.createdAt,
      updatedAt: notification.updatedAt,
      // Serialize attachments if present and attachmentManager is available
      attachments:
        notification.attachments && this.attachmentManager
          ? notification.attachments.map((att: PrismaNotificationAttachmentModel) =>
              this.serializeStoredAttachment(att),
            )
          : undefined,
    };

    // Check if this is a one-off notification (has emailOrPhone but no userId)
    // Use explicit null checks to avoid misclassification with empty strings or other falsy values
    if (notification.userId == null && notification.emailOrPhone != null) {
      return {
        ...baseData,
        emailOrPhone: notification.emailOrPhone,
        firstName: notification.firstName || '',
        lastName: notification.lastName || '',
      } as DatabaseOneOffNotification<Config>;
    }

    // Regular notification with userId
    if (notification.userId == null) {
      throw new Error('Invalid notification: missing both userId and emailOrPhone');
    }
    return {
      ...baseData,
      userId: notification.userId as Config['UserIdType'],
    } as DatabaseNotification<Config>;
  }

  /**
   * Serialize a Prisma notification model to DatabaseNotification
   */
  private serializeRegularNotification(
    notification: DelegateTypes['notificationModel'],
  ): DatabaseNotification<Config> {
    return this.serializeAnyNotification(notification) as DatabaseNotification<Config>;
  }

  /**
   * Serialize a Prisma notification model to DatabaseOneOffNotification
   */
  private serializeOneOffNotification(
    notification: DelegateTypes['notificationModel'],
  ): DatabaseOneOffNotification<Config> {
    return this.serializeAnyNotification(notification) as DatabaseOneOffNotification<Config>;
  }

  /**
   * Public accessor for serialization - primarily for testing
   * @internal
   */
  serializeNotification(
    notification: DelegateTypes['notificationModel'],
  ): AnyDatabaseNotification<Config> {
    return this.serializeAnyNotification(notification);
  }

  /**
   * Core internal builder for creating notification data
   * Validates that notification has either userId or emailOrPhone (but not neither)
   */
  private buildCreateData(
    notification: AnyNotification<Config>,
  ): PrismaNotificationCreateData<Config['UserIdType']> {
    const notificationWithOneOffFields = notification as Partial<
      Pick<OneOffNotificationInput<Config>, 'emailOrPhone' | 'firstName' | 'lastName'>
    >;

    const hasUserId = 'userId' in notification && notification.userId != null;
    const hasEmailOrPhone = 'emailOrPhone' in notification && notification.emailOrPhone != null;

    // Validate: must have either userId or emailOrPhone
    if (!hasUserId && !hasEmailOrPhone) {
      throw new Error('Invalid notification: missing both userId and emailOrPhone');
    }

    // Determine if this is a one-off notification
    // When both are provided, userId takes precedence (regular notification)
    const isOneOff = !hasUserId && hasEmailOrPhone;

    const base: BaseNotificationCreateInput<Config['UserIdType'], Config['NotificationIdType']> = {
      id: notification.id,
      notificationType: notification.notificationType,
      title: notification.title,
      bodyTemplate: notification.bodyTemplate,
      contextName: notification.contextName as string,
      contextParameters: notification.contextParameters as InputJsonValue,
      sendAfter: notification.sendAfter,
      subjectTemplate: notification.subjectTemplate,
      extraParams: notification.extraParams as InputJsonValue,
      tenant: notification.tenant ?? null,
      gitCommitSha:
        'gitCommitSha' in notification && notification.gitCommitSha !== undefined
          ? (notification.gitCommitSha as string | null)
          : null,
      // Only carried when the service resolved a pin. Absent means "whatever is current at send
      // time", which is the column's default.
      requestedTemplateVersion: notification.requestedTemplateVersion ?? null,
      // Only include one-off fields if this is actually a one-off notification
      ...(isOneOff && {
        emailOrPhone: notificationWithOneOffFields.emailOrPhone ?? null,
        firstName: notificationWithOneOffFields.firstName ?? null,
        lastName: notificationWithOneOffFields.lastName ?? null,
      }),
    };

    if (isOneOff) {
      return {
        ...base,
        userId: null,
        status: NotificationStatusEnum.PENDING_SEND,
        user: undefined,
      };
    }

    // At this point we know hasUserId is true, so userId exists and is not null
    const userId = ('userId' in notification ? notification.userId : null) as Config['UserIdType'];
    return {
      ...base,
      user: {
        connect: { id: userId },
      },
    };
  }

  /**
   * Deserialize a regular notification input for creation
   */
  private deserializeRegularNotification(
    notification: Omit<Notification<Config>, 'id'> & { id?: Config['NotificationIdType'] },
  ): PrismaNotificationCreateData<Config['UserIdType']> {
    return this.buildCreateData(notification as Notification<Config>);
  }

  /**
   * Build one-off notification data for creation
   */
  private buildOneOffNotificationData(
    notification: OneOffNotificationInput<Config>,
  ): PrismaNotificationCreateData<Config['UserIdType']> {
    return this.buildCreateData(notification);
  }

  /**
   * Core internal builder for update data (supports both regular and one-off)
   */
  private buildUpdateData(
    notification: Partial<
      Omit<DatabaseNotification<Config>, 'id'> | Omit<DatabaseOneOffNotification<Config>, 'id'>
    >,
  ): Partial<BaseNotificationUpdateInput<Config['UserIdType']>> {
    const data: Partial<BaseNotificationUpdateInput<Config['UserIdType']>> = {};

    // Determine if this is transitioning between regular and one-off notification types
    const hasUserId = 'userId' in notification && notification.userId !== undefined;
    const hasOneOffFields =
      'emailOrPhone' in notification && notification.emailOrPhone !== undefined;

    // Handle user / one-off fields with mutual exclusion
    if (hasUserId) {
      // Converting to regular notification: set user and clear one-off fields
      data.user = { connect: { id: notification.userId } };
      // Clear one-off specific fields when transitioning to regular notification
      data.emailOrPhone = null;
      data.firstName = null;
      data.lastName = null;
    } else if (hasOneOffFields) {
      // Converting to one-off notification: set one-off fields
      // Note: We cannot explicitly clear the user relationship via update,
      // but setting emailOrPhone indicates this is now a one-off notification
      data.emailOrPhone = notification.emailOrPhone;
      if ('firstName' in notification && notification.firstName !== undefined) {
        data.firstName = notification.firstName;
      }
      if ('lastName' in notification && notification.lastName !== undefined) {
        data.lastName = notification.lastName;
      }
    } else {
      // No type transition, just update individual fields if provided
      if ('emailOrPhone' in notification && notification.emailOrPhone !== undefined) {
        data.emailOrPhone = notification.emailOrPhone;
      }
      if ('firstName' in notification && notification.firstName !== undefined) {
        data.firstName = notification.firstName;
      }
      if ('lastName' in notification && notification.lastName !== undefined) {
        data.lastName = notification.lastName;
      }
    }

    // Handle common fields
    if (notification.notificationType !== undefined) {
      data.notificationType = notification.notificationType;
    }
    if (notification.title !== undefined) {
      data.title = notification.title;
    }
    if (notification.bodyTemplate !== undefined) {
      data.bodyTemplate = notification.bodyTemplate;
    }
    if (notification.contextName !== undefined) {
      data.contextName = notification.contextName as string;
    }
    if (notification.contextParameters !== undefined) {
      data.contextParameters = notification.contextParameters as InputJsonValue;
    }
    if (notification.sendAfter !== undefined) {
      data.sendAfter = notification.sendAfter;
    }
    if (notification.subjectTemplate !== undefined) {
      data.subjectTemplate = notification.subjectTemplate;
    }
    if (notification.status !== undefined) {
      data.status = notification.status;
    }
    if (notification.contextUsed !== undefined) {
      data.contextUsed = notification.contextUsed as InputJsonValue;
    }
    if (notification.extraParams !== undefined) {
      data.extraParams = notification.extraParams as InputJsonValue;
    }
    // Note: tenant is intentionally not included in updates.
    // Tenant reassignment is rejected by assertTenantUnchanged to prevent
    // data leaks across tenant boundaries.
    if (notification.adapterUsed !== undefined) {
      data.adapterUsed = notification.adapterUsed;
    }
    if (notification.sentAt !== undefined) {
      data.sentAt = notification.sentAt;
    }
    if (notification.readAt !== undefined) {
      data.readAt = notification.readAt;
    }
    if (notification.gitCommitSha !== undefined) {
      data.gitCommitSha = notification.gitCommitSha;
    }
    if (notification.requestedTemplateVersion !== undefined) {
      data.requestedTemplateVersion = notification.requestedTemplateVersion;
    }
    // usedTemplateVersion is deliberately absent: it is written only by storeTemplateVersion.

    return data;
  }

  /**
   * Build update data from one-off input shape (no database-only fields)
   */
  private buildOneOffInputUpdateData(
    notification: Partial<Omit<OneOffNotificationInput<Config>, 'id'>>,
  ): Partial<BaseNotificationUpdateInput<Config['UserIdType']>> {
    const data: Partial<BaseNotificationUpdateInput<Config['UserIdType']>> = {};

    if (notification.emailOrPhone !== undefined) {
      data.emailOrPhone = notification.emailOrPhone;
    }
    if (notification.firstName !== undefined) {
      data.firstName = notification.firstName;
    }
    if (notification.lastName !== undefined) {
      data.lastName = notification.lastName;
    }
    if (notification.notificationType !== undefined) {
      data.notificationType = notification.notificationType;
    }
    if (notification.title !== undefined) {
      data.title = notification.title;
    }
    if (notification.bodyTemplate !== undefined) {
      data.bodyTemplate = notification.bodyTemplate;
    }
    if (notification.contextName !== undefined) {
      data.contextName = notification.contextName as string;
    }
    if (notification.contextParameters !== undefined) {
      data.contextParameters = notification.contextParameters as InputJsonValue;
    }
    if (notification.sendAfter !== undefined) {
      data.sendAfter = notification.sendAfter;
    }
    if (notification.subjectTemplate !== undefined) {
      data.subjectTemplate = notification.subjectTemplate;
    }
    if (notification.extraParams !== undefined) {
      data.extraParams = notification.extraParams as InputJsonValue;
    }
    if (notification.requestedTemplateVersion !== undefined) {
      data.requestedTemplateVersion = notification.requestedTemplateVersion;
    }
    // Note: tenant is intentionally not included in updates. See buildUpdateData.
    // usedTemplateVersion is deliberately absent: it is written only by storeTemplateVersion.

    return data;
  }

  /**
   * Get or create file record for attachment upload with deduplication (transaction-aware)
   * @private
   */
  private async getOrCreateFileRecordForUploadInTransaction(
    tx: NotificationPrismaTransactionClientInterface<
      Config['NotificationIdType'],
      Config['UserIdType'],
      DelegateTypes
    >,
    att: Extract<NotificationAttachment, { file: unknown }>,
  ): Promise<AttachmentFileRecord> {
    const manager = this.getAttachmentManager();

    const buffer = await manager.fileToBuffer(att.file);
    const checksum = manager.calculateChecksum(buffer);

    let fileRecord = await this.findAttachmentFileByChecksumInTransaction(tx, checksum);
    if (!fileRecord) {
      fileRecord = await manager.uploadFile(att.file, att.filename, att.contentType);
      await tx.attachmentFile.create({
        data: {
          id: fileRecord.id,
          filename: fileRecord.filename,
          contentType: fileRecord.contentType,
          size: fileRecord.size,
          checksum: fileRecord.checksum,
          storageIdentifiers: fileRecord.storageIdentifiers as InputJsonValue,
        },
      });
    }

    return fileRecord;
  }

  /**
   * Create notification attachment link (transaction-aware)
   * @private`
   */
  private async createNotificationAttachmentLinkInTransaction(
    tx: NotificationPrismaTransactionClientInterface<
      Config['NotificationIdType'],
      Config['UserIdType'],
      DelegateTypes
    >,
    notificationId: Config['NotificationIdType'],
    fileId: string,
    description?: string | null,
  ): Promise<void> {
    await tx.notificationAttachment.create({
      data: {
        notificationId,
        fileId,
        description: description ?? null,
      },
    });
  }

  /**
   * Get attachment file by ID (transaction-aware)
   * @private
   */
  private async getAttachmentFileInTransaction(
    tx: NotificationPrismaTransactionClientInterface<
      Config['NotificationIdType'],
      Config['UserIdType'],
      DelegateTypes
    >,
    fileId: string,
  ): Promise<AttachmentFileRecord | null> {
    const file = await tx.attachmentFile.findUnique({
      where: { id: fileId },
    });

    if (!file) return null;

    return this.serializeAttachmentFileRecord(file);
  }

  /**
   * Find attachment file by checksum (transaction-aware)
   * @private
   */
  private async findAttachmentFileByChecksumInTransaction(
    tx: NotificationPrismaTransactionClientInterface<
      Config['NotificationIdType'],
      Config['UserIdType'],
      DelegateTypes
    >,
    checksum: string,
  ): Promise<AttachmentFileRecord | null> {
    const file = await tx.attachmentFile.findUnique({
      where: { checksum },
    });

    if (!file) return null;

    return this.serializeAttachmentFileRecord(file);
  }

  /**
   * Core helper for creating notifications with attachments (both regular and one-off)
   * Uses transactions to ensure atomicity - if attachment processing fails, the notification won't be created
   * @private
   */
  private async createNotificationWithAttachments<TInput, TSerialized>(
    input: TInput & { attachments?: NotificationAttachment[] },
    buildData: (
      notification: Omit<TInput, 'attachments'>,
    ) => PrismaNotificationCreateData<Config['UserIdType']>,
    serialize: (
      db: PrismaNotificationModel<Config['NotificationIdType'], Config['UserIdType']>,
    ) => TSerialized,
    options: NotificationWriteOptions | undefined,
  ): Promise<TSerialized> {
    const { attachments, ...notificationData } = input;
    const data = {
      ...buildData(notificationData as TInput),
      notificationVersion: nextVersion(options),
    };

    // If no attachments, skip transaction overhead
    if (!attachments || attachments.length === 0) {
      this.logger?.info(log`Creating notification without attachments`);
      const created = await this.prismaClient.notification.create({
        data,
        include: notificationWithAttachmentsInclude,
      });
      this.logger?.info(log`Notification created successfully with ID: ${logId(created.id)}`);
      return serialize(created);
    }

    // Validate attachment manager exists
    this.getAttachmentManager();

    // Use transaction to ensure atomicity of notification + attachments
    this.logger?.info(
      log`Creating notification with ${logCount(attachments.length)} attachment(s)`,
    );
    return await this.runInteractiveTransaction(async (tx) => {
      const created = await tx.notification.create({
        data,
        include: notificationWithAttachmentsInclude,
      });

      this.logger?.info(log`Processing attachments for notification ID: ${logId(created.id)}`);
      await this.processAndStoreAttachmentsInTransaction(tx, created.id, attachments);

      const withAttachments = await tx.notification.findUnique({
        where: { id: created.id },
        include: notificationWithAttachmentsInclude,
      });

      if (!withAttachments) {
        throw new Error('Failed to retrieve notification after creating attachments');
      }

      this.logger?.info(
        log`Notification created successfully with ID: ${logId(created.id)} and ${logCount(attachments.length)} attachment(s)`,
      );
      return serialize(withAttachments);
    });
  }

  /**
   * Get attachment manager with null check
   * @private
   */
  private getAttachmentManager(): BaseAttachmentManager {
    if (!this.attachmentManager) {
      throw new Error('AttachmentManager is required but not provided');
    }
    return this.attachmentManager;
  }

  private runInteractiveTransaction<R>(
    fn: (
      tx: NotificationPrismaTransactionClientInterface<
        Config['NotificationIdType'],
        Config['UserIdType'],
        DelegateTypes
      >,
    ) => Promise<R>,
  ): Promise<R> {
    // Narrow the type only: `$transaction` must still be called on the client, because
    // Prisma's own implementation reads `this`. Taken off the client and called bare, it throws
    // `Cannot read properties of undefined (reading '_engineConfig')`.
    const client = this.prismaClient as {
      $transaction: InteractiveTransactionRunner<
        Config['NotificationIdType'],
        Config['UserIdType'],
        TransactionIsolationLevel,
        DelegateTypes
      >;
    };

    return client.$transaction(fn);
  }

  deserializeNotification(
    notification: Omit<AnyNotification<Config>, 'id'> & { id?: Config['NotificationIdType'] },
  ): PrismaNotificationCreateData<Config['UserIdType']> {
    return this.buildCreateData(notification as AnyNotification<Config>);
  }

  deserializeNotificationForUpdate(
    notification: Partial<Notification<Config>>,
  ): Partial<BaseNotificationUpdateInput<Config['UserIdType']>> {
    const notificationWithOptionalGitCommitSha = notification as Partial<Notification<Config>> & {
      gitCommitSha?: string | null;
    };

    return {
      ...(notification.userId ? { user: { connect: { id: notification.userId } } } : {}),
      ...(notification.notificationType
        ? {
            notificationType: NotificationTypeEnum[
              notification.notificationType as keyof typeof NotificationTypeEnum
            ] as NotificationType,
          }
        : {}),
      ...(notification.title ? { title: notification.title } : {}),
      ...(notification.bodyTemplate ? { bodyTemplate: notification.bodyTemplate } : {}),
      ...(notification.contextName ? { contextName: notification.contextName } : {}),
      ...(notification.contextParameters
        ? {
            contextParameters: notification.contextParameters ? notification.contextParameters : {},
          }
        : {}),
      ...(notification.sendAfter ? { sendAfter: notification.sendAfter } : {}),
      ...(notification.subjectTemplate ? { subjectTemplate: notification.subjectTemplate } : {}),
      ...(notificationWithOptionalGitCommitSha.gitCommitSha !== undefined
        ? { gitCommitSha: notificationWithOptionalGitCommitSha.gitCommitSha }
        : {}),
      ...(notification.requestedTemplateVersion !== undefined
        ? { requestedTemplateVersion: notification.requestedTemplateVersion }
        : {}),
      // Note: tenant is intentionally omitted. See assertTenantUnchanged.
    } as Partial<BaseNotificationUpdateInput<Config['UserIdType']>>;
  }

  async getAllPendingNotifications(): Promise<AnyDatabaseNotification<Config>[]> {
    const notifications = await this.prismaClient.notification.findMany({
      include: notificationWithAttachmentsInclude,
      where: {
        status: NotificationStatusEnum.PENDING_SEND,
        OR: [{ sendAfter: { lte: new Date() } }, { sendAfter: { equals: null } }],
      },
    });

    return notifications.map((n) => this.serializeAnyNotification(n));
  }

  async getPendingNotifications(
    page = 0,
    pageSize = 100,
  ): Promise<AnyDatabaseNotification<Config>[]> {
    this.logger?.info(
      log`Fetching pending notifications: page ${logCount(page)}, pageSize ${logCount(pageSize)}`,
    );
    const notifications = await this.prismaClient.notification.findMany({
      include: notificationWithAttachmentsInclude,
      where: {
        status: NotificationStatusEnum.PENDING_SEND,
        OR: [{ sendAfter: { lte: new Date() } }, { sendAfter: { equals: null } }],
      },
      skip: page * pageSize,
      take: pageSize,
    });

    this.logger?.info(log`Found ${logCount(notifications.length)} pending notification(s)`);
    return notifications.map((n) => this.serializeAnyNotification(n));
  }

  async getAllFutureNotifications(): Promise<AnyDatabaseNotification<Config>[]> {
    const notifications = await this.prismaClient.notification.findMany({
      include: notificationWithAttachmentsInclude,
      where: {
        status: { not: NotificationStatusEnum.PENDING_SEND },
        sendAfter: { gt: new Date() },
      },
    });

    return notifications.map((n) => this.serializeAnyNotification(n));
  }

  async getFutureNotifications(
    page = 0,
    pageSize = 100,
  ): Promise<AnyDatabaseNotification<Config>[]> {
    const notifications = await this.prismaClient.notification.findMany({
      include: notificationWithAttachmentsInclude,
      where: {
        status: { not: NotificationStatusEnum.PENDING_SEND },
        sendAfter: { gt: new Date() },
      },
      skip: page * pageSize,
      take: pageSize,
    });

    return notifications.map((n) => this.serializeAnyNotification(n));
  }

  async getAllFutureNotificationsFromUser(
    userId: NonNullable<
      Awaited<ReturnType<typeof this.prismaClient.notification.findUnique>>
    >['userId'],
  ): Promise<DatabaseNotification<Config>[]> {
    const notifications = await this.prismaClient.notification.findMany({
      include: notificationWithAttachmentsInclude,
      where: {
        userId,
        status: {
          not: NotificationStatusEnum.PENDING_SEND,
        },
        sendAfter: { gt: new Date() },
      },
    });

    return notifications.map((n) => this.serializeRegularNotification(n));
  }

  async getFutureNotificationsFromUser(
    userId: NonNullable<
      Awaited<ReturnType<typeof this.prismaClient.notification.findUnique>>
    >['userId'],
    page: number,
    pageSize: number,
  ): Promise<DatabaseNotification<Config>[]> {
    const notifications = await this.prismaClient.notification.findMany({
      include: notificationWithAttachmentsInclude,
      where: {
        userId,
        status: {
          not: NotificationStatusEnum.PENDING_SEND,
        },
        sendAfter: {
          gt: new Date(),
        },
      },
      skip: page * pageSize,
      take: pageSize,
    });

    return notifications.map((n) => this.serializeRegularNotification(n));
  }

  async getAllNotifications(): Promise<AnyDatabaseNotification<Config>[]> {
    const notifications = await this.prismaClient.notification.findMany({
      include: notificationWithAttachmentsInclude,
    });

    return notifications.map((n) => this.serializeAnyNotification(n));
  }

  async getNotifications(
    page: number,
    pageSize: number,
  ): Promise<AnyDatabaseNotification<Config>[]> {
    const notifications = await this.prismaClient.notification.findMany({
      include: notificationWithAttachmentsInclude,
      skip: page * pageSize,
      take: pageSize,
    });

    return notifications.map((n) => this.serializeAnyNotification(n));
  }

  async persistNotification(
    notification: Omit<Notification<Config>, 'id'> & { id?: Config['NotificationIdType'] },
    options?: NotificationWriteOptions,
  ): Promise<DatabaseNotification<Config>> {
    return this.createNotificationWithAttachments(
      notification,
      (n) =>
        this.deserializeRegularNotification(
          n as Omit<Notification<Config>, 'id'> & { id?: Config['NotificationIdType'] },
        ),
      (db) => this.serializeRegularNotification(db),
      options,
    );
  }

  async persistNotificationUpdate(
    notificationId: NonNullable<
      Awaited<ReturnType<typeof this.prismaClient.notification.findUnique>>
    >['id'],
    notification: Partial<Omit<DatabaseNotification<Config>, 'id'>>,
    options?: NotificationWriteOptions,
  ): Promise<DatabaseNotification<Config>> {
    await this.assertTenantUnchanged(notificationId, notification);
    const updated = await this.prismaClient.notification.update({
      include: notificationWithAttachmentsInclude,
      where: {
        id: notificationId,
      },
      data: { ...this.buildUpdateData(notification), notificationVersion: nextVersion(options) },
    });

    return this.serializeRegularNotification(updated);
  }

  /**
   * Guard against tenant reassignment on update. Changing a notification's
   * tenant could leak data across tenant boundaries, so we reject any update
   * that attempts to change the tenant. Idempotent updates (same tenant, or
   * no tenant field) are allowed so service-layer replication code that
   * spreads the full notification still works.
   */
  private async assertTenantUnchanged(
    notificationId: Config['NotificationIdType'],
    notification: Partial<Record<string, unknown>>,
  ): Promise<void> {
    if (!('tenant' in notification)) return;
    const existing = await this.prismaClient.notification.findUnique({
      where: { id: notificationId },
    });
    const current = (existing as { tenant?: string | null } | null)?.tenant ?? null;
    const incoming = (notification.tenant as string | null | undefined) ?? null;
    if (incoming !== current) {
      throw new Error(
        `Cannot update tenant of notification ${String(notificationId)}: ` +
          `tenant reassignment is not allowed (existing=${current ?? 'null'}, incoming=${incoming ?? 'null'}).`,
      );
    }
  }

  async applyReplicationSnapshotIfNewer(
    snapshot: AnyDatabaseNotification<Config>,
  ): Promise<{ applied: boolean }> {
    const existingNotification = await this.getNotification(snapshot.id, false);
    const snapshotAsPartialOneOff = snapshot as Partial<
      Pick<OneOffNotificationInput<Config>, 'emailOrPhone'>
    > & { userId?: Config['UserIdType'] | null };
    const isOneOffSnapshot =
      snapshotAsPartialOneOff.emailOrPhone != null && snapshotAsPartialOneOff.userId == null;

    if (
      existingNotification?.updatedAt &&
      snapshot.updatedAt &&
      existingNotification.updatedAt >= snapshot.updatedAt
    ) {
      return { applied: false };
    }

    // The snapshot was read from the primary, so its token is the primary's: store it as it is.
    const options: NotificationWriteOptions = {
      notificationVersion: snapshot.notificationVersion,
    };

    if (isOneOffSnapshot) {
      if (existingNotification) {
        await this.persistOneOffNotificationUpdate(
          snapshot.id,
          snapshot as unknown as Partial<Omit<OneOffNotificationInput<Config>, 'id'>>,
          options,
        );

        return { applied: true };
      }

      try {
        await this.persistOneOffNotification(
          snapshot as unknown as Omit<OneOffNotificationInput<Config>, 'id'> & {
            id?: Config['NotificationIdType'];
          },
          options,
        );
      } catch (createError) {
        if (!this.isDuplicateReplicationConflict(createError)) {
          throw createError;
        }

        await this.persistOneOffNotificationUpdate(
          snapshot.id,
          snapshot as unknown as Partial<Omit<OneOffNotificationInput<Config>, 'id'>>,
          options,
        );
      }

      return { applied: true };
    }

    if (existingNotification) {
      await this.persistNotificationUpdate(
        snapshot.id,
        snapshot as unknown as Partial<Omit<DatabaseNotification<Config>, 'id'>>,
        options,
      );

      return { applied: true };
    }

    try {
      await this.persistNotification(
        snapshot as unknown as Omit<Notification<Config>, 'id'> & {
          id?: Config['NotificationIdType'];
        },
        options,
      );
    } catch (createError) {
      if (!this.isDuplicateReplicationConflict(createError)) {
        throw createError;
      }

      await this.persistNotificationUpdate(
        snapshot.id,
        snapshot as unknown as Partial<Omit<DatabaseNotification<Config>, 'id'>>,
        options,
      );
    }

    return { applied: true };
  }

  /* One-off notification persistence and query methods */
  async persistOneOffNotification(
    notification: Omit<OneOffNotificationInput<Config>, 'id'> & {
      id?: Config['NotificationIdType'];
    },
    options?: NotificationWriteOptions,
  ): Promise<DatabaseOneOffNotification<Config>> {
    return this.createNotificationWithAttachments(
      notification,
      (n) =>
        this.buildOneOffNotificationData(
          n as OneOffNotificationInput<Config> & { id?: Config['NotificationIdType'] },
        ),
      (db) => this.serializeOneOffNotification(db),
      options,
    );
  }

  async persistOneOffNotificationUpdate(
    notificationId: NonNullable<
      Awaited<ReturnType<typeof this.prismaClient.notification.findUnique>>
    >['id'],
    notification: Partial<Omit<OneOffNotificationInput<Config>, 'id'>>,
    options?: NotificationWriteOptions,
  ): Promise<DatabaseOneOffNotification<Config>> {
    await this.assertTenantUnchanged(notificationId as Config['NotificationIdType'], notification);
    const updated = await this.prismaClient.notification.update({
      include: notificationWithAttachmentsInclude,
      where: { id: notificationId as Config['NotificationIdType'] },
      data: {
        ...this.buildOneOffInputUpdateData(notification),
        notificationVersion: nextVersion(options),
      },
    });

    return this.serializeOneOffNotification(updated);
  }

  async getOneOffNotification(
    notificationId: NonNullable<
      Awaited<ReturnType<typeof this.prismaClient.notification.findUnique>>
    >['id'],
    _forUpdate: boolean,
  ): Promise<DatabaseOneOffNotification<Config> | null> {
    const notification = await this.prismaClient.notification.findUnique({
      include: notificationWithAttachmentsInclude,
      where: {
        id: notificationId as Config['NotificationIdType'],
      },
    });

    if (!notification || notification.emailOrPhone == null || notification.userId !== null) {
      return null;
    }

    return this.serializeOneOffNotification(notification);
  }

  async getAllOneOffNotifications(): Promise<DatabaseOneOffNotification<Config>[]> {
    const notifications = await this.prismaClient.notification.findMany({
      include: notificationWithAttachmentsInclude,
      where: {
        userId: null,
        emailOrPhone: { not: null },
      },
    });

    return notifications.map((n) => this.serializeOneOffNotification(n));
  }

  async getOneOffNotifications(
    page: number,
    pageSize: number,
  ): Promise<DatabaseOneOffNotification<Config>[]> {
    const notifications = await this.prismaClient.notification.findMany({
      include: notificationWithAttachmentsInclude,
      where: {
        userId: null,
        emailOrPhone: { not: null },
      },
      skip: page * pageSize,
      take: pageSize,
    });

    return notifications.map((n) => this.serializeOneOffNotification(n));
  }

  async markAsSent(
    notificationId: NonNullable<
      Awaited<ReturnType<typeof this.prismaClient.notification.findUnique>>
    >['id'],
    checkIsPending = true,
    options?: NotificationWriteOptions,
  ): Promise<AnyDatabaseNotification<Config>> {
    this.logger?.info(log`Marking notification ${logId(notificationId)} as sent`);
    let updated: DelegateTypes['notificationModel'];

    try {
      updated = await this.prismaClient.notification.update({
        include: notificationWithAttachmentsInclude,
        where: this.buildStatusWhere(notificationId, {
          checkStatus: checkIsPending ? NotificationStatusEnum.PENDING_SEND : undefined,
        }),
        data: {
          status: NotificationStatusEnum.SENT,
          sentAt: new Date(),
          notificationVersion: nextVersion(options),
        },
      });
    } catch (error) {
      if (!checkIsPending || !this.isRecordNotFoundError(error)) {
        throw error;
      }

      const existing = await this.prismaClient.notification.findUnique({
        include: notificationWithAttachmentsInclude,
        where: { id: notificationId as Config['NotificationIdType'] },
      });

      if (existing?.status === NotificationStatusEnum.SENT) {
        this.logger?.info(
          log`Notification ${logId(notificationId)} was already marked as sent by another worker`,
        );
        return this.serializeAnyNotification(existing);
      }

      throw error;
    }

    this.logger?.info(log`Notification ${logId(notificationId)} marked as sent`);
    return this.serializeAnyNotification(updated);
  }

  async markAsFailed(
    notificationId: NonNullable<
      Awaited<ReturnType<typeof this.prismaClient.notification.findUnique>>
    >['id'],
    checkIsPending = true,
    options?: NotificationWriteOptions,
  ): Promise<AnyDatabaseNotification<Config>> {
    this.logger?.info(log`Marking notification ${logId(notificationId)} as failed`);
    let updated: DelegateTypes['notificationModel'];

    try {
      updated = await this.prismaClient.notification.update({
        include: notificationWithAttachmentsInclude,
        where: this.buildStatusWhere(notificationId, {
          checkStatus: checkIsPending ? NotificationStatusEnum.PENDING_SEND : undefined,
        }),
        data: {
          status: NotificationStatusEnum.FAILED,
          sentAt: new Date(),
          notificationVersion: nextVersion(options),
        },
      });
    } catch (error) {
      if (!checkIsPending || !this.isRecordNotFoundError(error)) {
        throw error;
      }

      const existing = await this.prismaClient.notification.findUnique({
        include: notificationWithAttachmentsInclude,
        where: { id: notificationId as Config['NotificationIdType'] },
      });

      if (existing?.status === NotificationStatusEnum.FAILED) {
        this.logger?.info(
          log`Notification ${logId(notificationId)} was already marked as failed by another worker`,
        );
        return this.serializeAnyNotification(existing);
      }

      throw error;
    }

    this.logger?.info(log`Notification ${logId(notificationId)} marked as failed`);
    return this.serializeAnyNotification(updated);
  }

  async markAsRead(
    notificationId: NonNullable<
      Awaited<ReturnType<typeof this.prismaClient.notification.findUnique>>
    >['id'],
    checkIsSent = true,
    options?: NotificationWriteOptions,
  ): Promise<DatabaseNotification<Config>> {
    this.logger?.info(log`Marking notification ${logId(notificationId)} as read`);
    // First fetch to validate it's a regular notification
    const notification = await this.prismaClient.notification.findUnique({
      where: { id: notificationId as Config['NotificationIdType'] },
    });

    if (!notification) {
      throw new Error('Notification not found');
    }

    if (notification.userId == null) {
      throw new Error('Cannot mark one-off notification as read');
    }

    const updated = await this.prismaClient.notification.update({
      include: notificationWithAttachmentsInclude,
      where: this.buildStatusWhere(notificationId, {
        checkStatus: checkIsSent ? NotificationStatusEnum.SENT : undefined,
      }),
      data: {
        status: NotificationStatusEnum.READ,
        readAt: new Date(),
        notificationVersion: nextVersion(options),
      },
    });

    this.logger?.info(log`Notification ${logId(notificationId)} marked as read`);
    return this.serializeRegularNotification(updated);
  }

  async cancelNotification(
    notificationId: NonNullable<
      Awaited<ReturnType<typeof this.prismaClient.notification.findUnique>>
    >['id'],
    options?: NotificationWriteOptions,
  ): Promise<NotificationWriteResult> {
    const notificationVersion = nextVersion(options);
    await this.prismaClient.notification.update({
      where: {
        id: notificationId,
      },
      data: {
        status: NotificationStatusEnum.CANCELLED,
        notificationVersion,
      },
    });
    return { notificationVersion };
  }

  /**
   * Put a failed or cancelled notification back into `PENDING_SEND`.
   *
   * The status check is part of the `UPDATE`'s `WHERE`, so a notification another caller has
   * already re-queued, or a worker has meanwhile sent, is refused rather than overwritten.
   *
   * `options.templateVersion` is written in the same `UPDATE`. `options.expectedVersion` (a token
   * from `filterNotificationVersions`) joins the `WHERE` too, through `expectedVersionWhere`: a
   * notification written since then is refused with `NotificationActionError` reason `CHANGED`,
   * and nothing is written.
   */
  async requeueNotification(
    notificationId: NonNullable<
      Awaited<ReturnType<typeof this.prismaClient.notification.findUnique>>
    >['id'],
    options: RequeueNotificationOptions,
  ): Promise<AnyDatabaseNotification<Config>> {
    const { templateVersion, expectedVersion } = options;
    if (
      templateVersion !== undefined &&
      !(Number.isInteger(templateVersion) && templateVersion >= 0)
    ) {
      throw new RangeError(
        `Cannot requeue notification ${String(notificationId)}: templateVersion must be a non-negative integer`,
      );
    }

    this.logger?.info(log`Requeuing notification ${logId(notificationId)}`);
    let updated: DelegateTypes['notificationModel'];

    try {
      updated = await this.prismaClient.notification.update({
        where: {
          id: notificationId as Config['NotificationIdType'],
          status: { in: [...REQUEUEABLE_NOTIFICATION_STATUSES] },
          ...(expectedVersion === undefined
            ? {}
            : { AND: [expectedVersionWhere(expectedVersion)] }),
        },
        data: {
          status: NotificationStatusEnum.PENDING_SEND,
          sentAt: null,
          ...('sendAfter' in options ? { sendAfter: options.sendAfter ?? null } : {}),
          ...(templateVersion === undefined ? {} : { requestedTemplateVersion: templateVersion }),
          notificationVersion: nextVersion(options),
        },
        include: notificationWithAttachmentsInclude,
      });
    } catch (error) {
      if (!this.isRecordNotFoundError(error)) {
        throw error;
      }

      const existing = await this.prismaClient.notification.findUnique({
        where: { id: notificationId as Config['NotificationIdType'] },
      });
      if (!existing) {
        throw new Error(`Notification ${String(notificationId)} not found`);
      }
      this.assertUnchangedSince('requeue', notificationId, existing, expectedVersion);
      throw new Error(
        `Cannot requeue notification ${String(notificationId)} in status ${existing.status}`,
      );
    }

    if (templateVersion === undefined) {
      this.logger?.info(log`Notification ${logId(notificationId)} requeued`);
    } else {
      this.logger?.info(
        log`Notification ${logId(notificationId)} requeued on template version ${logCount(templateVersion)}`,
      );
    }
    return this.serializeAnyNotification(updated);
  }

  /**
   * Pin a notification to a template version in one conditional `UPDATE`.
   *
   * The `WHERE` carries the statuses a pin may still change in (`PENDING_SEND`, `FAILED`,
   * `CANCELLED`), `options.expectedVersion` when given, and "not already pinned to this version",
   * so a notification a worker sends in the meantime is never re-pinned. When the `UPDATE` matches
   * nothing, the row is read once to say why, and nothing is written:
   * `NotificationActionError` `NOT_FOUND`, `CHANGED` (written since `expectedVersion`) or
   * `INVALID_STATUS`; a notification already on the version is returned as it is.
   */
  async repinNotification(
    notificationId: Config['NotificationIdType'],
    templateVersion: number,
    options: RepinNotificationOptions,
  ): Promise<AnyDatabaseNotification<Config>> {
    if (!(Number.isInteger(templateVersion) && templateVersion >= 0)) {
      throw new RangeError(
        `Cannot repin notification ${String(notificationId)}: templateVersion must be a non-negative integer`,
      );
    }
    const { expectedVersion } = options;

    let updated: DelegateTypes['notificationModel'];
    try {
      updated = await this.prismaClient.notification.update({
        where: {
          id: notificationId,
          status: { in: [...REPINNABLE_NOTIFICATION_STATUSES] },
          ...(expectedVersion === undefined
            ? {}
            : { AND: [expectedVersionWhere(expectedVersion)] }),
          // `{ not: v }` alone is `<> v`, which no NULL satisfies, so an unpinned row is named too.
          OR: [
            { requestedTemplateVersion: null },
            { requestedTemplateVersion: { not: templateVersion } },
          ],
        },
        data: {
          requestedTemplateVersion: templateVersion,
          notificationVersion: nextVersion(options),
        },
        include: notificationWithAttachmentsInclude,
      });
    } catch (error) {
      if (!this.isRecordNotFoundError(error)) {
        throw error;
      }

      const existing = await this.prismaClient.notification.findUnique({
        where: { id: notificationId },
        include: notificationWithAttachmentsInclude,
      });
      if (!existing) {
        throw new NotificationActionError({
          action: 'repin',
          reason: 'NOT_FOUND',
          notificationId,
          message: `Notification ${String(notificationId)} not found`,
        });
      }
      this.assertUnchangedSince('repin', notificationId, existing, expectedVersion);
      if (!REPINNABLE_NOTIFICATION_STATUSES.includes(existing.status)) {
        throw new NotificationActionError({
          action: 'repin',
          reason: 'INVALID_STATUS',
          notificationId,
          status: existing.status,
          message: `Cannot repin notification ${String(notificationId)} in status ${existing.status}`,
        });
      }
      if (existing.requestedTemplateVersion === templateVersion) {
        return this.serializeAnyNotification(existing);
      }
      // Matched every condition on the second look: it changed between the two statements.
      throw new NotificationActionError({
        action: 'repin',
        reason: 'CHANGED',
        notificationId,
        message: `Cannot repin notification ${String(notificationId)}: it changed while it was being written`,
      });
    }

    this.logger?.info(
      log`Notification ${logId(notificationId)} repinned to template version ${logCount(templateVersion)}`,
    );
    return this.serializeAnyNotification(updated);
  }

  /**
   * The ID and version token of every notification matching `filter`, ordered by ID.
   *
   * Selects `id`, `notificationVersion` and `updatedAt` and nothing else, with no `include`, so no
   * recipient, context, context parameters, rendered content or attachment is read. `version` is
   * the stored token, or the legacy `updatedAt` token for a row that has none yet (see
   * `effectiveVersion`); pass it as `expectedVersion` to act on the notification only while it is
   * unchanged.
   */
  async filterNotificationVersions(
    filter: NotificationFilter<Config>,
    page: number,
    pageSize: number,
  ): Promise<NotificationVersion<Config>[]> {
    const rows = (await this.prismaClient.notification.findMany({
      where: this.convertNotificationFilterToPrismaWhere(filter),
      select: { id: true, notificationVersion: true, updatedAt: true },
      orderBy: { id: 'asc' },
      skip: page * pageSize,
      take: pageSize,
    })) as unknown as {
      id: Config['NotificationIdType'];
      notificationVersion: string | null;
      updatedAt: Date;
    }[];

    return rows.map((row) => ({ id: row.id, version: effectiveVersion(row) }));
  }

  /**
   * Pin several notifications to `templateVersion`, one conditional `UPDATE` per target and no
   * read before any of them.
   *
   * Each `UPDATE`'s `WHERE` is the one `repinNotification` uses, with the target's token and
   * `options.filter` added, and it selects the ID only. The targets it matched nothing for are
   * then looked up together, `id`, status, token and pin only, to say why.
   */
  async repinNotifications(
    targets: NotificationVersion<Config>[],
    templateVersion: number,
    options: BulkNotificationActionOptions<Config>,
  ): Promise<BulkNotificationActionResult<Config>[]> {
    if (!(Number.isInteger(templateVersion) && templateVersion >= 0)) {
      throw new RangeError(
        'Cannot repin notifications: templateVersion must be a non-negative integer',
      );
    }

    const results = await this.runBulkAction(targets, options.filter, {
      statuses: REPINNABLE_NOTIFICATION_STATUSES,
      // As in `repinNotification`: `{ not: v }` alone is `<> v`, which no NULL satisfies.
      where: {
        OR: [
          { requestedTemplateVersion: null },
          { requestedTemplateVersion: { not: templateVersion } },
        ],
      },
      data: { requestedTemplateVersion: templateVersion },
      alreadyDone: (row) => row.requestedTemplateVersion === templateVersion,
    });

    this.logger?.info(
      log`${logCount(results.filter((result) => result.outcome === 'WRITTEN').length)} notifications repinned to template version ${logCount(templateVersion)}`,
    );
    return results;
  }

  /**
   * Put several notifications back into `PENDING_SEND`, one conditional `UPDATE` per target and
   * no read before any of them. Writes what `requeueNotification` writes; see
   * `repinNotifications` for how the targets are checked.
   */
  async requeueNotifications(
    targets: NotificationVersion<Config>[],
    options: BulkRequeueNotificationOptions<Config>,
  ): Promise<BulkNotificationActionResult<Config>[]> {
    const { templateVersion } = options;
    if (
      templateVersion !== undefined &&
      !(Number.isInteger(templateVersion) && templateVersion >= 0)
    ) {
      throw new RangeError(
        'Cannot requeue notifications: templateVersion must be a non-negative integer',
      );
    }

    const results = await this.runBulkAction(targets, options.filter, {
      statuses: REQUEUEABLE_NOTIFICATION_STATUSES,
      data: {
        status: NotificationStatusEnum.PENDING_SEND,
        sentAt: null,
        ...('sendAfter' in options ? { sendAfter: options.sendAfter ?? null } : {}),
        ...(templateVersion === undefined ? {} : { requestedTemplateVersion: templateVersion }),
      },
    });

    this.logger?.info(
      log`${logCount(results.filter((result) => result.outcome === 'WRITTEN').length)} notifications requeued`,
    );
    return results;
  }

  /**
   * One conditional `UPDATE` per target, then one lookup of the targets none matched.
   *
   * `alreadyDone` says whether a row that is at the expected version, matches the filter and is in
   * an allowed status was left alone because it needed no write (`UNCHANGED`); otherwise such a
   * row changed between its `UPDATE` and the lookup (`CHANGED`).
   */
  private async runBulkAction(
    targets: NotificationVersion<Config>[],
    filter: NotificationFilter<Config> | undefined,
    action: {
      statuses: readonly NotificationStatus[];
      where?: object;
      data: object;
      alreadyDone?: (row: { requestedTemplateVersion: number | null }) => boolean;
    },
  ): Promise<BulkNotificationActionResult<Config>[]> {
    const filterWhere =
      filter === undefined ? [] : [this.convertNotificationFilterToPrismaWhere(filter)];
    const results = new Map<string, BulkNotificationActionResult<Config>>();
    const missed: NotificationVersion<Config>[] = [];

    for (const target of targets) {
      const version = randomUUID();
      try {
        await this.prismaClient.notification.update({
          where: {
            id: target.id,
            status: { in: [...action.statuses] },
            AND: [
              expectedVersionWhere(target.version),
              ...filterWhere,
              ...(action.where === undefined ? [] : [action.where]),
            ],
          },
          data: { ...action.data, notificationVersion: version },
          select: { id: true },
        });
        results.set(String(target.id), { id: target.id, outcome: 'WRITTEN', version });
      } catch (error) {
        if (this.isRecordNotFoundError(error)) {
          missed.push(target);
        } else {
          this.logger?.warn(log`Bulk write to notification ${logId(target.id)} failed`);
          results.set(String(target.id), { id: target.id, outcome: 'FAILED' });
        }
      }
    }

    if (missed.length > 0) {
      const missedIds = missed.map((target) => target.id);
      const rows = (await this.prismaClient.notification.findMany({
        where: { id: { in: missedIds } },
        select: {
          id: true,
          status: true,
          notificationVersion: true,
          updatedAt: true,
          requestedTemplateVersion: true,
        },
      })) as unknown as {
        id: Config['NotificationIdType'];
        status: NotificationStatus;
        notificationVersion: string | null;
        updatedAt: Date;
        requestedTemplateVersion: number | null;
      }[];
      const matching =
        filter === undefined
          ? null
          : new Set(
              (
                (await this.prismaClient.notification.findMany({
                  where: { AND: [{ id: { in: missedIds } }, ...filterWhere] },
                  select: { id: true },
                })) as unknown as { id: Config['NotificationIdType'] }[]
              ).map((row) => String(row.id)),
            );
      const rowsById = new Map(rows.map((row) => [String(row.id), row]));

      for (const target of missed) {
        const key = String(target.id);
        const row = rowsById.get(key);
        if (!row || (matching !== null && !matching.has(key))) {
          results.set(key, { id: target.id, outcome: 'NOT_MATCHED' });
        } else if (effectiveVersion(row) !== target.version) {
          results.set(key, { id: target.id, outcome: 'CHANGED' });
        } else if (!action.statuses.includes(row.status)) {
          results.set(key, { id: target.id, outcome: 'INVALID_STATUS', status: row.status });
        } else if (action.alreadyDone?.(row)) {
          results.set(key, { id: target.id, outcome: 'UNCHANGED', version: target.version });
        } else {
          results.set(key, { id: target.id, outcome: 'CHANGED' });
        }
      }
    }

    return targets.map(
      (target) => results.get(String(target.id)) as BulkNotificationActionResult<Config>,
    );
  }

  /**
   * After a conditional `UPDATE` matched nothing, refuse with `CHANGED` when the row is no longer
   * at the expected version. This only says why; the `UPDATE`'s `WHERE` is what kept the write
   * from happening.
   */
  private assertUnchangedSince(
    action: 'requeue' | 'repin',
    notificationId: Config['NotificationIdType'],
    existing: { notificationVersion: string | null; updatedAt: Date },
    expectedVersion: string | undefined,
  ): void {
    if (expectedVersion !== undefined && effectiveVersion(existing) !== expectedVersion) {
      throw this.changedError(action, notificationId);
    }
  }

  private changedError(
    action: 'requeue' | 'repin',
    notificationId: Config['NotificationIdType'],
  ): NotificationActionError {
    return new NotificationActionError({
      action,
      reason: 'CHANGED',
      notificationId,
      message:
        `Cannot ${action} notification ${String(notificationId)}: ` +
        'it changed since the version that was expected',
    });
  }

  async getNotification(
    notificationId: NonNullable<
      Awaited<ReturnType<typeof this.prismaClient.notification.findUnique>>
    >['id'],
    _forUpdate: boolean,
  ): Promise<AnyDatabaseNotification<Config> | null> {
    const notification = await this.prismaClient.notification.findUnique({
      where: { id: notificationId as Config['NotificationIdType'] },
      include: notificationWithAttachmentsInclude,
    });

    if (!notification) return null;

    return this.serializeAnyNotification(notification);
  }

  async filterAllInAppUnreadNotifications(
    userId: NonNullable<
      Awaited<ReturnType<typeof this.prismaClient.notification.findUnique>>
    >['userId'],
  ): Promise<DatabaseNotification<Config>[]> {
    const notifications = await this.prismaClient.notification.findMany({
      include: notificationWithAttachmentsInclude,
      where: {
        userId,
        status: 'SENT',
        readAt: null,
      },
    });

    return notifications.map((n) => this.serializeRegularNotification(n));
  }

  async filterInAppUnreadNotifications(
    userId: NonNullable<
      Awaited<ReturnType<typeof this.prismaClient.notification.findUnique>>
    >['userId'],
    page: number,
    pageSize: number,
  ): Promise<DatabaseNotification<Config>[]> {
    const notifications = await this.prismaClient.notification.findMany({
      include: notificationWithAttachmentsInclude,
      where: {
        userId,
        status: 'SENT',
        readAt: null,
      },
      skip: page * pageSize,
      take: pageSize,
    });

    return notifications.map((n) => this.serializeRegularNotification(n));
  }

  async getUserEmailFromNotification(
    notificationId: NonNullable<
      Awaited<ReturnType<typeof this.prismaClient.notification.findUnique>>
    >['id'],
  ): Promise<string | undefined> {
    const notification = await this.prismaClient.notification.findUnique({
      where: {
        id: notificationId,
      },
      include: {
        user: true,
      },
    });

    return notification?.user?.email;
  }

  async storeAdapterAndContextUsed(
    notificationId: NonNullable<
      Awaited<ReturnType<typeof this.prismaClient.notification.findUnique>>
    >['id'],
    adapterKey: string,
    context: InputJsonValue,
    options?: NotificationWriteOptions,
  ): Promise<NotificationWriteResult> {
    const notificationVersion = nextVersion(options);
    await this.prismaClient.notification.update({
      where: { id: notificationId as Config['NotificationIdType'] },
      data: { contextUsed: context, adapterUsed: adapterKey, notificationVersion },
    });
    return { notificationVersion };
  }

  /**
   * What this backend can be asked to filter on, beyond the library defaults.
   *
   * Only the keys whose default is `false` need declaring: everything else defaults to supported,
   * and Prisma translates the rest of the vocabulary directly. These three are new filter
   * vocabulary that defaults to off precisely so a backend has to opt in — and this one has the
   * columns and the `WHERE` clauses for all of them.
   */
  getFilterCapabilities(): Record<string, boolean> {
    return {
      'fields.readAtRange': true,
      'negation.readAtRange': true,
      'fields.requestedTemplateVersion': true,
      'fields.usedTemplateVersion': true,
      'negation.requestedTemplateVersion': true,
      'negation.usedTemplateVersion': true,
      // `IS NULL` / `IS NOT NULL`, whose negation is exact: neither can be NULL itself.
      'fields.hasSendAfter': true,
      'negation.hasSendAfter': true,
      'fields.hasRequestedTemplateVersion': true,
      'negation.hasRequestedTemplateVersion': true,
      // `id = ?` / `id IN (...)`, and `NOT` of either.
      'fields.id': true,
      'negation.id': true,
    };
  }

  /**
   * Every optional action: re-pin and re-queue are single conditional `UPDATE`s that check
   * `expectedVersion` against `notificationVersion`, re-queue pins in the same `UPDATE`, and
   * `filterNotificationVersions` selects `id`, `notificationVersion` and `updatedAt` only.
   */
  getActionCapabilities(): NotificationActionCapabilities {
    return {
      'repin.expectedVersion': true,
      'requeue.expectedVersion': true,
      'requeue.templateVersion': true,
      'versions.filter': true,
      'repin.bulk': true,
      'requeue.bulk': true,
    };
  }

  /**
   * Record which version of the template actually rendered this notification.
   *
   * The service only calls this when the renderer reported a version that differs from what is
   * stored, so there is nothing to deduplicate here.
   */
  async storeTemplateVersion(
    notificationId: Config['NotificationIdType'],
    templateVersion: number,
    options?: NotificationWriteOptions,
  ): Promise<NotificationWriteResult> {
    const notificationVersion = nextVersion(options);
    await this.prismaClient.notification.update({
      where: { id: notificationId },
      data: { usedTemplateVersion: templateVersion, notificationVersion },
    });
    return { notificationVersion };
  }

  /**
   * Create every notification in one `INSERT`. `options.notificationVersions` is read by index, so
   * a replica can be handed the primary's token for some notifications and not others; any left
   * out gets a new one.
   */
  async bulkPersistNotifications(
    notifications: Omit<AnyNotification<Config>, 'id'>[],
    options?: BulkNotificationWriteOptions,
  ): Promise<Config['NotificationIdType'][]> {
    const created = await this.prismaClient.notification.createManyAndReturn({
      data: notifications.map((notification, index) => ({
        ...this.deserializeNotification(notification),
        notificationVersion: nextVersion({
          notificationVersion: options?.notificationVersions?.[index],
        }),
      })),
    });
    return created.map((n) => n.id);
  }

  /* Attachment management methods */

  async getAttachmentFile(fileId: string): Promise<AttachmentFileRecord | null> {
    const file = await this.prismaClient.attachmentFile.findUnique({
      where: { id: fileId },
    });

    if (!file) return null;

    return this.serializeAttachmentFileRecord(file);
  }

  /**
   * Find an attachment file by checksum for deduplication.
   * This allows the backend to check if a file already exists before uploading.
   */
  async findAttachmentFileByChecksum(checksum: string): Promise<AttachmentFileRecord | null> {
    const file = await this.prismaClient.attachmentFile.findUnique({
      where: { checksum },
    });

    if (!file) return null;

    return this.serializeAttachmentFileRecord(file);
  }

  async deleteAttachmentFile(fileId: string): Promise<void> {
    this.logger?.info(log`Deleting attachment file: ${logId(fileId)}`);
    const file = await this.prismaClient.attachmentFile.findUnique({
      where: { id: fileId },
    });

    // If there's no DB record, there's nothing to delete
    if (!file) {
      this.logger?.info(log`Attachment file ${logId(fileId)} not found, nothing to delete`);
      return;
    }

    // First delete the underlying stored file so DB and storage stay in sync
    const manager = this.getAttachmentManager();
    const storageIdentifiers = file.storageIdentifiers as StorageIdentifiers;
    await manager.deleteFileByIdentifiers(storageIdentifiers);

    // Only after successful storage deletion, remove the DB record
    await this.prismaClient.attachmentFile.delete({
      where: { id: fileId },
    });
    this.logger?.info(log`Attachment file ${logId(fileId)} deleted successfully`);
  }

  async getOrphanedAttachmentFiles(): Promise<AttachmentFileRecord[]> {
    const orphanedFiles = await this.prismaClient.attachmentFile.findMany({
      where: {
        notificationAttachments: { none: {} },
      },
    });

    return orphanedFiles.map((file) => this.serializeAttachmentFileRecord(file));
  }

  async getAttachments(notificationId: Config['NotificationIdType']): Promise<StoredAttachment[]> {
    const attachments = await this.prismaClient.notificationAttachment.findMany({
      where: { notificationId },
      include: { attachmentFile: true },
    });

    this.getAttachmentManager(); // Validate attachment manager exists

    return attachments.map((att) => this.serializeStoredAttachment(att));
  }

  async deleteNotificationAttachment(
    notificationId: Config['NotificationIdType'],
    attachmentId: string,
  ): Promise<void> {
    const result = await this.prismaClient.notificationAttachment.deleteMany({
      where: {
        id: attachmentId,
        notificationId,
      },
    });

    if (result.count === 0) {
      throw new Error(`Attachment ${attachmentId} not found for notification ${notificationId}`);
    }
  }

  async filterNotifications(
    filter: NotificationFilter<Config>,
    page: number,
    pageSize: number,
    orderBy?: NotificationOrderBy,
  ): Promise<AnyDatabaseNotification<Config>[]> {
    const where = this.convertNotificationFilterToPrismaWhere(filter);
    const notifications = await this.prismaClient.notification.findMany({
      include: notificationWithAttachmentsInclude,
      where,
      ...(orderBy ? { orderBy: this.convertNotificationOrderByToPrismaOrderBy(orderBy) } : {}),
      skip: page * pageSize,
      take: pageSize,
    });

    return notifications.map((n) => this.serializeAnyNotification(n));
  }

  /**
   * Process and store attachments for a notification within a transaction.
   * Handles both new file uploads and references to existing files.
   * Uses attachmentManager for checksum calculation and storage operations.
   * @private
   */
  private async processAndStoreAttachmentsInTransaction(
    tx: NotificationPrismaTransactionClientInterface<
      Config['NotificationIdType'],
      Config['UserIdType'],
      DelegateTypes
    >,
    notificationId: Config['NotificationIdType'],
    attachments: NotificationAttachment[],
  ): Promise<void> {
    this.getAttachmentManager(); // Validate attachment manager exists

    // Process each attachment
    for (const att of attachments) {
      if (isAttachmentReference(att)) {
        // Reference existing file - just create the notification link
        this.logger?.info(
          log`Linking existing attachment file ${logId(att.fileId)} to notification ${logId(notificationId)}`,
        );
        const fileRecord = await this.getAttachmentFileInTransaction(tx, att.fileId);
        if (!fileRecord) {
          throw new Error(`Referenced file ${att.fileId} not found`);
        }
        await this.createNotificationAttachmentLinkInTransaction(
          tx,
          notificationId,
          att.fileId,
          att.description,
        );
      } else {
        // Upload new file with deduplication
        this.logger?.info(
          log`Uploading new attachment file for notification ${logId(notificationId)}`,
        );
        const fileRecord = await this.getOrCreateFileRecordForUploadInTransaction(tx, att);
        await this.createNotificationAttachmentLinkInTransaction(
          tx,
          notificationId,
          fileRecord.id,
          att.description,
        );
      }
    }
  }

  /**
   * Serialize a Prisma attachment file model to AttachmentFileRecord
   * @private
   */
  private serializeAttachmentFileRecord(file: PrismaAttachmentFileModel): AttachmentFileRecord {
    const storageIdentifiers =
      file.storageIdentifiers ??
      file.storageMetadata ??
      (() => {
        throw new Error('Attachment file is missing storage identifiers metadata');
      })();

    return {
      id: file.id,
      filename: file.filename,
      contentType: file.contentType,
      size: file.size,
      checksum: file.checksum,
      storageIdentifiers: storageIdentifiers as StorageIdentifiers,
      createdAt: file.createdAt,
      updatedAt: file.updatedAt,
    };
  }

  /**
   * Serialize a Prisma notification attachment model to StoredAttachment
   * @private
   */
  private serializeStoredAttachment(
    attachment: PrismaNotificationAttachmentModel,
  ): StoredAttachment {
    const manager = this.getAttachmentManager();

    if (!attachment.attachmentFile) {
      throw new Error('AttachmentFile is required to reconstruct stored attachment');
    }

    const fileRecord = this.serializeAttachmentFileRecord(attachment.attachmentFile);
    const attachmentFile = manager.reconstructAttachmentFile(fileRecord.storageIdentifiers);

    return {
      id: attachment.id,
      fileId: attachment.fileId,
      filename: fileRecord.filename,
      contentType: fileRecord.contentType,
      size: fileRecord.size,
      checksum: fileRecord.checksum,
      createdAt: attachment.createdAt,
      file: attachmentFile,
      description: attachment.description ?? undefined,
      storageMetadata: fileRecord.storageIdentifiers,
    };
  }
}

export class PrismaNotificationBackendFactory<Config extends BaseNotificationTypeConfig> {
  create<
    // biome-ignore lint/suspicious/noExplicitAny: This is a generic type for the transaction runner function, which can vary greatly depending on the Prisma client setup, so we allow any here.
    TransactionRunner extends (...args: any[]) => Promise<unknown>,
    DelegateTypes extends NotificationPrismaDelegateTypes<
      Config['NotificationIdType'],
      Config['UserIdType']
    >,
    Client extends NotificationPrismaClientInterface<
      Config['NotificationIdType'],
      Config['UserIdType'],
      TransactionRunner,
      DelegateTypes
    >,
  >(prismaClient: Client, attachmentManager?: BaseAttachmentManager, identifier?: string) {
    return new PrismaNotificationBackend<
      Client,
      Config,
      InferTransactionIsolationLevel<TransactionRunner>,
      TransactionRunner,
      DelegateTypes
    >(prismaClient, attachmentManager, identifier);
  }
}
