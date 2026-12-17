/**
 * The integration tests run on the models users copy from schema.prisma.example. Only the
 * datasource and generator blocks may differ, so a column the backend writes and the example
 * leaves out fails those tests instead of every install that copied it.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function models(relativePath: string): string {
  const schema = readFileSync(new URL(relativePath, import.meta.url), 'utf8');
  return schema.slice(schema.search(/^model /m));
}

describe('schema.prisma.example', () => {
  it('has the same models as the schema the integration tests run on', () => {
    expect(models('./prisma/schema.prisma')).toBe(models('../../schema.prisma.example'));
  });
});
