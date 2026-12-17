// Only for this package's own tests: generating the test client and diffing the test schema into
// the SQL the tests load into PGlite. Neither connects to a database, so the URL is a placeholder.
import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'src/__tests__/prisma/schema.prisma',
  datasource: {
    url: process.env.DATABASE_URL ?? 'postgresql://localhost:5432/unused',
  },
});
