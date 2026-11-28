import { it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  createManagedProfileRecorder,
  createProfileRecorder,
  profileCapacity,
  type ProfileRecorder,
} from '../src/profiling.js';

const reservation = 1024 + 2 * 256 * 1024;
async function captureDirectory(work: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'ticketing-profile-admission-'));
  try {
    await work(directory);
  } finally {
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    assert.ok(basename(directory).startsWith('ticketing-profile-admission-'));
    await rm(directory, { recursive: true, force: true });
  }
}
const start = (directory: string, quota: number) =>
  createManagedProfileRecorder({ directory, maxFileBytes: 1024, maxFiles: 1 }, quota);

it('preflights a transition from unlimited to bounded without touching the old captures', async () => {
  await captureDirectory(async (directory) => {
    const options = { directory, maxFileBytes: 1024, maxFiles: 1 };
    const old = await createProfileRecorder(options);
    assert.equal((await profileCapacity(options, null)).open_reservation_bytes, reservation);
    await old.close();
    const before = await readdir(directory);
    const report = await profileCapacity(options, reservation);
    assert.equal(report.reserved_bytes, 2 * 256 * 1024);
    assert.equal(report.open_reservation_bytes, 0);
    assert.ok(report.file_bytes > 0 && report.file_bytes < report.reserved_bytes);
    assert.equal(report.reason, 'CAPTURE_QUOTA');
    await assert.rejects(start(directory, reservation), /CAPTURE_QUOTA/);
    assert.deepEqual(await readdir(directory), before);
    assert.equal((await profileCapacity(options, report.reserved_bytes + reservation)).ready, true);
    const fresh = { ...options, directory: join(directory, 'next') };
    assert.equal((await profileCapacity(fresh, reservation)).ready, true);
    assert.deepEqual(await readdir(directory), before);
    await (await start(fresh.directory, reservation)).close();
  });
});

it('independent CLI processes cannot book the same last reservation', async () => {
  await captureDirectory(async (directory) => {
    const module = new URL('../src/profiling.ts', import.meta.url).href;
    const program = `import {createManagedProfileRecorder} from ${JSON.stringify(module)};
      try { const r=await createManagedProfileRecorder({directory:process.argv[1],maxFileBytes:1024,maxFiles:1},${reservation}); await r.close(); }
      catch(e) { process.exitCode=e.message==='CAPTURE_QUOTA'?2:1; }`;
    const exits = await Promise.all(
      Array.from({ length: 4 }, async () => {
        const child = spawn(
          process.execPath,
          ['--import', 'tsx', '--input-type=module', '-e', program, directory],
          { stdio: 'ignore', windowsHide: true },
        );
        return (await once(child, 'exit'))[0];
      }),
    );
    assert.deepEqual(exits.sort(), [0, 2, 2, 2]);
  });
});

it('admits simultaneous recorders when their reservations fit the quota', async () => {
  await captureDirectory(async (directory) => {
    const recorders = await Promise.all(Array.from({ length: 8 }, () => start(directory, reservation * 8)));
    try {
      assert.equal(new Set(recorders.map((recorder) => recorder.runDirectory)).size, 8);
      assert.equal((await readdir(directory)).includes('.capture-admission'), false);
    } finally {
      await Promise.all(recorders.map((recorder) => recorder.close()));
    }
  });
});

it('serializes simultaneous quota checks without overbooking or confusing contention with quota', async () => {
  await captureDirectory(async (directory) => {
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => start(directory, reservation)));
    const admitted = results.filter(
      (result): result is PromiseFulfilledResult<ProfileRecorder> => result.status === 'fulfilled',
    );
    try {
      assert.equal(admitted.length, 1);
      for (const result of results)
        if (result.status === 'rejected') assert.equal(result.reason.message, 'CAPTURE_QUOTA');
      assert.equal((await readdir(directory)).includes('.capture-admission'), false);
    } finally {
      await Promise.all(admitted.map((result) => result.value.close()));
    }
  });
});

it('bounds waiting on a stale admission lock and leaves it for operator inspection', async () => {
  await captureDirectory(async (directory) => {
    await mkdir(join(directory, '.capture-admission'));
    await assert.rejects(start(directory, reservation), { message: 'CAPTURE_ADMISSION_BUSY' });
    assert.deepEqual(await readdir(directory), ['.capture-admission']);
  });
});
