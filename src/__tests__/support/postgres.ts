/**
 * A real PostgreSQL for the integration tests, in process: PGlite, loaded with the SQL the test
 * schema renders to, behind the Prisma 7 client generated from the same schema. One database per
 * test file, emptied before each test.
 */
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import {
  type AttachmentFile,
  type AttachmentFileRecord,
  BaseAttachmentManager,
  type FileAttachment,
  type StorageIdentifiers,
} from 'vintasend';
import { afterAll, beforeAll, beforeEach, inject } from 'vitest';

import { PrismaClient } from '../generated/prisma/client.js';

export type TestDatabase = { prisma: PrismaClient };

/** Registers the hooks that open, empty and close one database for the calling test file. */
export function useDatabase(): TestDatabase {
  const database = {} as TestDatabase;
  let pglite: PGlite;

  beforeAll(async () => {
    pglite = new PGlite();
    await pglite.exec(inject('schemaSql'));
    database.prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) });
  });

  beforeEach(async () => {
    await pglite.exec(
      'TRUNCATE "NotificationAttachment", "AttachmentFile", "Notification", "User" ' +
        'RESTART IDENTITY CASCADE',
    );
  });

  afterAll(async () => {
    await database.prisma?.$disconnect();
    await pglite?.close();
  });

  return database;
}

/** Keeps uploaded files in memory, so attachments can be stored and read back without storage. */
export class MemoryAttachmentManager extends BaseAttachmentManager {
  readonly files = new Map<string, Buffer>();

  async uploadFile(
    file: FileAttachment,
    filename: string,
    contentType?: string,
  ): Promise<AttachmentFileRecord> {
    const buffer = await this.fileToBuffer(file);
    const id = randomUUID();
    this.files.set(id, buffer);
    const now = new Date();
    return {
      id,
      filename,
      contentType: contentType ?? this.detectContentType(filename),
      size: buffer.length,
      checksum: this.calculateChecksum(buffer),
      storageIdentifiers: { id, key: `memory/${id}` },
      createdAt: now,
      updatedAt: now,
    };
  }

  reconstructAttachmentFile(storageIdentifiers: StorageIdentifiers): AttachmentFile {
    const read = async (): Promise<Buffer> => {
      const buffer = this.files.get(storageIdentifiers.id);
      if (!buffer) throw new Error(`No file ${storageIdentifiers.id}`);
      return buffer;
    };
    return {
      read,
      stream: async () => new Blob([new Uint8Array(await read())]).stream(),
      url: async () => `memory://${storageIdentifiers.id}`,
      delete: async () => {
        this.files.delete(storageIdentifiers.id);
      },
    };
  }

  async deleteFileByIdentifiers(storageIdentifiers: StorageIdentifiers): Promise<void> {
    this.files.delete(storageIdentifiers.id);
  }
}
