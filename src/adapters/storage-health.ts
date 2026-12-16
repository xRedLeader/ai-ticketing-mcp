import { setImmediate as yieldTurn } from 'node:timers/promises';
import { columns, fieldType, tables } from './fields.js';
import type { StorageAdapter } from '../contracts.js';

export interface FieldSample {
  field: string;
  max_bytes: number;
  suspicious: number;
}

// A single aggregate per table, never return field contents or record identifiers.
export async function fieldSamples(
  dialect: 'postgres' | 'sqlite',
  read: (sql: string) => Promise<Record<string, unknown>>,
) {
  const pg = dialect === 'postgres';
  const result: FieldSample[] = [];
  for (const table of tables) {
    const keys = columns[table].filter((k) => ['text', 'jsonb'].includes(fieldType(table, k)));
    if (!keys.length) continue;
    const projections = keys.map((key, index) => {
      const raw = `"${key}"`;
      const json = fieldType(table, key) === 'jsonb';
      const wrapped = !pg && table === 'milestones' && key === 'outcome';
      const value = wrapped ? `json_extract(${raw},'$')` : raw;
      const bytes = json && pg ? `pg_column_size(${raw})` : `octet_length(${raw})`;
      const char = pg ? 'chr' : 'char';
      const prefix = `${char}(34)||${char}(92)||${char}(34)`;
      const suffix = `${char}(92)||${char}(34)||${char}(34)`;
      const last = pg ? `right(${value},3)` : `substr(${value},-3)`;
      const suspect = json
        ? pg
          ? `jsonb_typeof(${raw})='string'`
          : `json_type(${raw})='text'`
        : `substr(${value},1,3)=(${prefix}) AND ${last}=(${suffix})`;
      // Do not expand an oversized value just to classify it.
      const invalid = !pg && (json || wrapped) ? `WHEN NOT json_valid(${raw}) THEN 1` : '';
      return `coalesce(max(${bytes}),0) AS b${index},
        count(CASE WHEN ${raw} IS NULL OR ${bytes}>=1048576 THEN NULL
          ${invalid} WHEN ${suspect} THEN 1 END) AS n${index}`;
    });
    const row = await read('SELECT ' + projections.join(',') + ' FROM "' + table + '"');
    keys.forEach((key, i) =>
      result.push({
        field: table + '.' + key,
        max_bytes: Number(row['b' + i]),
        suspicious: Number(row['n' + i]),
      }),
    );
    await yieldTurn();
  }
  return result;
}

export function storageReport(current: FieldSample[], previous: FieldSample[] = []) {
  const prior = new Map(previous.map((x) => [x.field, x.max_bytes]));
  const warnings = current.flatMap((sample) => {
    const last = prior.get(sample.field);
    const growth = last !== undefined && sample.max_bytes >= 65536 && sample.max_bytes >= last * 2;
    if (!growth && !sample.suspicious && sample.max_bytes < 1048576) return [];
    return [{ ...sample, ...(growth ? { previous_bytes: last } : {}) }];
  });
  return { event: 'storage_health', fields: current.length, warnings };
}

export function startStorageMonitor(
  storage: StorageAdapter,
  log: (report: object) => void,
  interval = 3600000,
) {
  let previous: FieldSample[] = [];
  let stopped = false;
  const scan = async () => {
    try {
      const samples = await storage.fieldSamples!();
      const report = storageReport(samples, previous);
      previous = samples;
      log({ ...report, level: report.warnings.length ? 'warn' : 'info' });
    } catch {
      log({ level: 'warn', event: 'storage_health_failed' });
    }
  };
  let pending = Promise.resolve();
  const tick = () => {
    pending = scan().finally(() => {
      if (!stopped) timer = setTimeout(tick, interval).unref();
    });
  };
  let timer = setTimeout(tick, 0).unref();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await pending;
  };
}
