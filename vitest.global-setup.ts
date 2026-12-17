/**
 * Renders the test schema as SQL once per run, for each integration test file to load into its own
 * PGlite database. Diffing against an empty schema needs no database, and the SQL is always the
 * schema as it stands, never a copy that drifted from it.
 */
import { execFileSync } from 'node:child_process';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    schemaSql: string;
  }
}

const SCHEMA = 'src/__tests__/prisma/schema.prisma';

export default function setup(project: TestProject): void {
  const sql = execFileSync(
    'npx',
    ['prisma', 'migrate', 'diff', '--from-empty', '--to-schema', SCHEMA, '--script'],
    { cwd: project.config.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
  );
  if (!sql.includes('CREATE TABLE')) {
    throw new Error(`prisma migrate diff produced no SQL for ${SCHEMA}.`);
  }
  project.provide('schemaSql', sql);
}
