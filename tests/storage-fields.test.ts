import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readSqliteMigrations } from '../src/hot-reload-sqlite.js';
import { resolve } from 'node:path';
import { decode, encode } from '../src/adapters/sqlite.js';
import { encode as pgEncode, decode as pgDecode } from '../src/adapters/postgres.js';
import { fieldType, tables } from '../src/adapters/fields.js';
import { examples, schemaCheck } from './storage-fixtures.js';

test('SQLite migrated tables and every field survive 50 read/write cycles', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    for (const migration of await readSqliteMigrations(resolve('dist/cli.js')))
      db.exec(Buffer.from(migration.bytes, 'base64').toString());
    const actual = new Map<string, string>();
    for (const table of tables)
      for (const col of db.prepare('SELECT name,type FROM pragma_table_info(?)').all(table))
        actual.set(table + '.' + col.name, String(col.type));
    schemaCheck(actual, 'sqlite');
    const echo = db.prepare('SELECT ? AS val');
    for (const { table, key, value } of examples) {
      let next: unknown = value;
      for (let n = 0; n < 50; n++) {
        const raw = echo.get(encode(table, key, next))!.val;
        next = decode(table, { [key]: raw })[key];
        assert.deepEqual(next, value, table + '.' + key);
      }
    }
  } finally {
    db.close();
  }
});
test('codecs scope shared column names and reject unregistered columns', () => {
  for (const read of [decode, pgDecode])
    assert.deepEqual(read('milestones', { cursor: '42', execution: null, work_kind: 'delivery' }), {
      cursor: '42',
      execution: null,
      work_kind: 'delivery',
    });
  const outcome = '"intentionally quoted"';
  assert.equal(pgEncode('milestones', 'outcome', outcome), outcome);
  assert.equal(encode('milestones', 'outcome', outcome), JSON.stringify(outcome));
  assert.equal(pgEncode('execution_observations', 'outcome', { ok: true }), '{"ok":true}');
  assert.equal(encode('tickets', 'execution_hints', null), null);
  assert.equal(encode('knowledge', 'fact', null), 'null');
  assert.equal(encode('projects', 'github_enabled', false), 0);
  assert.equal(fieldType('wake_conditions', 'active'), 'jsonb');
  assert.throws(() => pgEncode('tickets', 'evidence', 'text'), /Unknown storage field/);
  assert.throws(() => encode('tickets', 'evidence', 'text'), /Unknown storage field/);
});
