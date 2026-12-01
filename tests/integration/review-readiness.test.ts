import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { PostgresSearch, PostgresStorage } from '../../src/adapters/postgres.js';
import { registerReviewReadinessContractTests } from '../../src/testing/review-readiness-contracts.js';

registerReviewReadinessContractTests('PostgreSQL', async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL required.');
  const url = new URL(process.env.TEST_DATABASE_URL);
  const admin = new pg.Pool({ connectionString: url.href });
  const schema = 'readiness_' + randomUUID().replaceAll('-', '');
  await admin.query(`CREATE SCHEMA "${schema}"`);
  url.searchParams.set('options', `-c search_path=${schema},public`);
  const storage = new PostgresStorage(url.href);
  return {
    storage,
    search: new PostgresSearch(storage.pool),
    initialTime: async () =>
      (await storage.pool.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now,
    async dispose() {
      try {
        await storage.close();
        await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      } finally {
        await admin.end();
      }
    },
  };
});
