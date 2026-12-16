import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkStorageMonitor } from '../field-monitor.js';
import { adapters } from './helpers.js';
import { encode, decode } from '../../src/adapters/postgres.js';
import { examples, schemaCheck } from '../storage-fixtures.js';

test('PostgreSQL field types match the migrated schema and round-trip via pg 50 times', async () => {
  const a = adapters();
  try {
    await a.storage.migrate();
    const db = a.storage.pool;
    const rows = await db.query(
      'SELECT table_name,column_name,udt_name FROM information_schema.columns WHERE table_schema=current_schema()',
    );
    const actual = new Map<string, string>(
      rows.rows.map((r) => [r.table_name + '.' + r.column_name, r.udt_name]),
    );
    assert.equal(actual.get('review_watchers.active'), 'bool');
    schemaCheck(actual, 'postgres');
    const sql =
      'SELECT ' +
      examples
        .map(({ type }, i) => '$' + (i + 1) + '::' + (type === '_text' ? 'text[]' : type) + ' AS v' + i)
        .join(',');
    let values: unknown[] = examples.map((e) => e.value);
    for (let n = 0; n < 50; n++) {
      const result = await db.query(
        sql,
        examples.map(({ table, key }, i) => encode(table, key, values[i])),
      );
      values = examples.map(({ table, key, value }, i) => {
        const actual = decode(table, { [key]: result.rows[0]['v' + i] })[key];
        assert.deepEqual(actual, value, table + '.' + key);
        return actual;
      });
    }
  } finally {
    await a.dispose();
  }
});

checkStorageMonitor('PostgreSQL', async () => adapters());
