import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createSqliteAdapters } from '../src/adapters/sqlite.js';
import { startStorageMonitor } from '../src/adapters/storage-health.js';
import type { StorageAdapter } from '../src/contracts.js';
import { checkStorageMonitor } from './field-monitor.js';

checkStorageMonitor('SQLite', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ticket-health-'));
  const f = createSqliteAdapters(join(dir, 'db'));
  return {
    ...f,
    dispose: async () => {
      await f.storage.close();
      await f.search.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
});
test('failed scans are content-free, do not overlap, and stop on shutdown', async () => {
  let running = 0,
    peak = 0;
  const records: object[] = [];
  const retry = Promise.withResolvers<void>();
  const stop = startStorageMonitor(
    {
      async fieldSamples() {
        peak = Math.max(peak, ++running);
        await delay(5);
        running--;
        if (!records.length) throw Error('private');
        return [];
      },
    } as StorageAdapter,
    (r) => {
      records.push(r);
      if (records.length === 2) retry.resolve();
    },
    1,
  );
  try {
    await Promise.race([retry.promise, delay(1000)]);
  } finally {
    await stop();
  }
  assert.equal(peak, 1);
  assert.deepEqual(records.slice(0, 2), [
    { level: 'warn', event: 'storage_health_failed' },
    { event: 'storage_health', level: 'info', fields: 0, warnings: [] },
  ]);
  const n = records.length;
  await delay(10);
  assert.equal(records.length, n);
});
