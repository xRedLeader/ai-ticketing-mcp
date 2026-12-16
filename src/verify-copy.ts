import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type pg from 'pg';
import { columns, fieldType, sqliteJson, tables } from './adapters/fields.js';
import { ensure, type Table } from './contracts.js';

const reviewTables = [
  'review_dispatches',
  'review_host_targets',
  'review_target_checks',
  'review_watchers',
  'review_progress',
];
const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';

// Compare persisted values, including nulls and defaults omitted from normal MCP responses.
export async function verifyCopy(source: DatabaseSync, target: Pick<pg.Client, 'query'>) {
  let rows = 0;
  const inventory = [...tables, ...reviewTables];
  source.exec('BEGIN');
  try {
    await target.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    try {
      const schema = await target.query(
        'SELECT table_name,column_name,udt_name FROM information_schema.columns WHERE table_schema=current_schema()',
      );
      for (const table of inventory) {
        const cols = source.prepare('SELECT name,pk FROM pragma_table_info(?) ORDER BY pk,name').all(table);
        const keys = cols.filter((c) => c.pk).map((c) => quote(String(c.name)));
        const types = new Map<string, string>(
          schema.rows.filter((r) => r.table_name === table).map((r) => [r.column_name, r.udt_name]),
        );
        const t = table as Table;
        const mapped = tables.includes(t);
        ensure(
          keys.length &&
            cols.length === types.size &&
            cols.every((c) => types.has(String(c.name))) &&
            (!mapped ||
              (columns[t].length === cols.length &&
                columns[t].every((k) => types.get(k) === fieldType(t, k)))),
          'COPY_MISMATCH',
          'Column mismatch in ' + table + '.',
        );
        const local = source
          .prepare(
            'SELECT * FROM ' + quote(table) + ' ORDER BY ' + keys.map((k) => k + ' COLLATE BINARY').join(','),
          )
          .iterate();
        const order = keys.map((k) => k + '::text COLLATE "C"').join(',');
        await target.query(
          'DECLARE copied_rows NO SCROLL CURSOR FOR SELECT * FROM ' + quote(table) + ' ORDER BY ' + order,
        );
        for (;;) {
          const page = await target.query('FETCH FORWARD 64 FROM copied_rows');
          for (const row of page.rows) {
            const prior = local.next();
            ensure(!prior.done, 'COPY_MISMATCH', 'Extra row in ' + table + '.');
            for (const [key, type] of types) {
              let a: unknown = prior.value[key],
                b: unknown = row[key];
              if (mapped && sqliteJson(t, key) && typeof a === 'string') {
                try {
                  a = JSON.parse(a);
                } catch {
                  ensure(false, 'COPY_MISMATCH', 'Invalid SQLite JSON in ' + table + '.' + key + '.');
                }
              } else if (type === 'bool' && (a === 0 || a === 1)) a = a === 1;
              if (b instanceof Date) b = b.toISOString();
              if (type === 'int8' && b !== null) b = Number(b);
              ensure(
                isDeepStrictEqual(a, b),
                'COPY_MISMATCH',
                'Logical value mismatch in ' + table + '.' + key + '.',
              );
            }
            rows++;
          }
          if (page.rows.length < 64) break;
        }
        ensure(local.next().done, 'COPY_MISMATCH', 'Missing row in ' + table + '.');
        await target.query('CLOSE copied_rows');
      }
    } finally {
      await target.query('ROLLBACK');
    }
  } finally {
    source.exec('ROLLBACK');
  }
  return { verified: true, tables: inventory.length, rows };
}
