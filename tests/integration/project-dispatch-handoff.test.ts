import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import pg from 'pg';
import { PostgresSearch, PostgresStorage } from '../../src/adapters/postgres.js';
import { verifyProjectDispatchHandoff } from '../fixtures/project-dispatch-handoff.js';

it('automatically hands an MCP-created PostgreSQL project to its verifier and records one decision across restart', async (t) => {
  assert.ok(
    process.env.TEST_DATABASE_URL,
    'TEST_DATABASE_URL must point to disposable PostgreSQL with pgvector.',
  );
  const schema = 'dispatch_' + randomUUID().replaceAll('-', '');
  const url = new URL(process.env.TEST_DATABASE_URL);
  const control = new pg.Pool({ connectionString: url.href });
  await control.query(`CREATE SCHEMA "${schema}"`);
  url.searchParams.set('options', `-csearch_path=${schema},public`);
  const previous = process.env.DATABASE_URL;
  try {
    process.env.DATABASE_URL = url.href;
    await verifyProjectDispatchHandoff(t, () => {
      const storage = new PostgresStorage(url.href);
      return {
        adapters: { storage, search: new PostgresSearch(storage.pool) },
        hostStorage: { storageAdapter: 'postgres' },
      };
    });
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
    await control.query(`DROP SCHEMA "${schema}" CASCADE`);
    await control.end();
  }
});
