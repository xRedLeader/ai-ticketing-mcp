import assert from 'node:assert/strict';
import { columns, fieldType, tables } from '../src/adapters/fields.js';
import type { Table } from '../src/contracts.js';

export const examples = tables.flatMap((table) =>
  columns[table].map((key) => {
    const type = fieldType(table, key);
    const literal = '"quoted" 雪 😀\nC:\\work\\file';
    const value = {
      uuid: '74db6145-1f80-46b1-8ee6-c4d9e58952e3',
      text: literal,
      timestamptz: '2026-12-16T12:00:00.123Z',
      int4: 42,
      int8: 4294967297,
      bool: true,
      jsonb: { list: [literal, 0, false, null] },
      _text: [literal, 'a,b'],
    }[type];
    return { table, key, type, value };
  }),
);

export function schemaCheck(actual: Map<string, string>, dialect: 'sqlite' | 'postgres') {
  for (const { table, key, type } of examples) {
    const expected =
      dialect === 'postgres' ? type : ['int4', 'int8', 'bool'].includes(type) ? 'INTEGER' : 'TEXT';
    assert.equal(actual.get(table + '.' + key), expected, table + '.' + key);
    actual.delete(table + '.' + key);
  }
  assert.deepEqual(
    [...actual.keys()].filter((k) => tables.includes(k.split('.')[0] as Table)),
    [],
  );
}
