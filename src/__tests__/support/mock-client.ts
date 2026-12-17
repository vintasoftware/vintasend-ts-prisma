/**
 * Types for the unit tests' hand-written Prisma doubles: plain objects with string IDs and
 * untyped delegate arguments, standing in for a client generated from a real schema.
 */
import type {
  NotificationPrismaClientInterface,
  NotificationPrismaDelegateTypes,
  PrismaNotificationBackend,
} from '../../prisma-notification-backend.js';

type MockTransactionRunner = (...args: any[]) => Promise<unknown>;
type MockDelegateTypes = NotificationPrismaDelegateTypes<string, string>;

export type MockPrismaClient = NotificationPrismaClientInterface<
  string,
  string,
  MockTransactionRunner,
  MockDelegateTypes
>;

/** A backend over a double. `Config` stays open: the tests use more than one context shape. */
export type MockBackend<Client extends MockPrismaClient = MockPrismaClient> =
  PrismaNotificationBackend<Client, any, string, MockTransactionRunner, MockDelegateTypes>;
