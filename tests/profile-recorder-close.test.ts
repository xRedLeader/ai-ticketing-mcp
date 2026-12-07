import { it } from 'node:test';
import assert from 'node:assert/strict';
import fsPromises, { mkdtemp, readFile, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Transport } from '@modelcontextprotocol/server';
import { createProfileRecorder, type ProfileRecorder } from '../src/profiling.js';

it('serializes a late transport-error manifest with final close and waits for both writes', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'profile-close-test-'));
  const original: Transport = { async start() {}, async send() {}, async close() {} };
  const write = fsPromises.writeFile;
  let active = 0,
    peak = 0,
    fired = false,
    recorder: ProfileRecorder | undefined;
  t.mock.method(fsPromises, 'writeFile', async (...args: Parameters<typeof write>) => {
    if (typeof args[0] !== 'string' || !args[0].endsWith('run.json.tmp')) return write(...args);
    peak = Math.max(peak, ++active);
    try {
      if (!fired && typeof args[1] === 'string' && args[1].includes('"ended_at"')) {
        fired = true;
        original.onerror!(new Error('private late transport error'));
        await Promise.resolve();
      }
      return await write(...args);
    } finally {
      active--;
    }
  });
  syncBuiltinESMExports();
  try {
    recorder = await createProfileRecorder({ directory });
    recorder.wrapTransport(original, { transport: 'http', profile: 'worker' });
    await recorder.close();
    assert.equal(fired, true);
    assert.equal(peak, 1, 'A close callback must not create concurrent writers of run.json.tmp.');
    assert.equal(active, 0, 'close must await the late manifest drain.');
    const run = JSON.parse(await readFile(join(recorder.runDirectory, 'run.json'), 'utf8'));
    assert.equal(run.status, 'error');
    assert.deepEqual(run.error_codes, ['TRANSPORT_ERROR']);
    assert.equal(run.counters.profile_capture_errors, 1);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await recorder?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
