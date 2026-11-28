import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, readdir, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

async function migrations(cli) {
  const dir = join(dirname(cli), '..', 'migrations', 'sqlite');
  const files = (await readdir(dir)).filter((name) => name.endsWith('.sql')).sort();
  if (!files.length) throw new Error('Missing release migrations.');
  return Promise.all(
    files.map(async (name) => [
      name,
      createHash('sha256')
        .update(await readFile(join(dir, name)))
        .digest('hex'),
    ]),
  );
}

// Each trusted supervisor hook must be idempotent. The fence must survive this process exiting.
export async function cutover(plan, checkpoint, planHash) {
  const { database, baseline, candidate, pointer } = plan;
  for (const file of [database, baseline, candidate, pointer, checkpoint])
    if (!isAbsolute(file)) throw new Error('Use absolute cutover paths.');
  for (const hook of ['fence', 'assertFenced', 'publish', 'verify', 'resume'])
    if (typeof plan[hook] !== 'function') throw new Error('Missing cutover hook: ' + hook);
  const live = await realpath(database);
  const old = await realpath(baseline),
    next = await realpath(candidate);
  if (old === next) throw new Error('Use distinct immutable release paths.');
  await mkdir(checkpoint, { recursive: true, mode: 0o700 });
  const destination = await realpath(checkpoint);
  const [prior, expected] = await Promise.all([migrations(old), migrations(next)]);
  const candidateHashes = new Map(expected);
  if (prior.some(([name, hash]) => candidateHashes.get(name) !== hash))
    throw new Error('Candidate changed the previous SQLite migration history.');
  const operation = JSON.stringify({
    live,
    old,
    next,
    pointer,
    checkpoint: destination,
    planHash,
    migrations: createHash('sha256')
      .update(JSON.stringify([prior, expected]))
      .digest('hex'),
  });
  const guard = live + '.cutover-owner';
  const lock = live + '.cutover-lock';
  const stateFile = join(destination, 'state.json');
  let copy, digest;
  const selected = async () => realpath((await readFile(pointer, 'utf8')).trim());
  const save = async (phase) => {
    const tmp = stateFile + '.' + randomUUID();
    await writeFile(tmp, JSON.stringify({ operation, phase, copy, digest }) + '\n', {
      mode: 0o600,
      flag: 'wx',
      flush: true,
    });
    await rename(tmp, stateFile);
  };
  await mkdir(lock, { mode: 0o700 });
  try {
    let state;
    try {
      state = JSON.parse(await readFile(stateFile, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (state && state.operation !== operation) throw new Error('Checkpoint belongs to a different cutover.');
    if (state && (!/^before-[a-f0-9-]{36}\.sqlite$/.test(state.copy) || !/^[a-f0-9]{64}$/.test(state.digest)))
      throw new Error('Checkpoint backup identity is missing.');
    copy = state?.copy;
    digest = state?.digest;
    if (state?.phase === 'complete') {
      if ((await selected()) !== next)
        throw new Error('Completed checkpoint no longer matches the selector.');
      // Release may have succeeded immediately before the process lost its final acknowledgement.
      await plan.verify();
      try {
        if ((await readFile(guard, 'utf8')) !== operation)
          throw new Error('Another cutover owns this database.');
        await unlink(guard);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      return;
    }
    try {
      await writeFile(guard, operation, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code !== 'EEXIST' || (await readFile(guard, 'utf8')) !== operation) throw error;
    }
    await plan.fence();
    await plan.assertFenced();
    const current = await selected();
    if (current !== old && !(state && current === next)) throw new Error('Unexpected selected release.');
    const db = new DatabaseSync(live, { readOnly: true });
    try {
      if (
        db.prepare("SELECT 1 FROM claims WHERE julianday(expires_at)>julianday('now') LIMIT 1").get() ||
        db
          .prepare("SELECT 1 FROM execution_jobs WHERE status IN ('queued','reserved','running') LIMIT 1")
          .get()
      )
        throw new Error('Drain active claims and execution before controlled cutover.');
      if (!state) {
        // A crash before the initial journal leaves an unused backup. Never overwrite it.
        copy = 'before-' + randomUUID() + '.sqlite';
        const saved = join(destination, copy);
        await (await open(saved, 'wx', 0o600)).close();
        await backup(db, saved);
      }
    } finally {
      db.close();
    }
    const saved = join(destination, copy);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(saved)) hash.update(chunk);
    const actual = hash.digest('hex');
    if (state && actual !== digest) throw new Error('Checkpoint backup changed.');
    digest = actual;
    if (!state) await save('backed_up');
    const checkDatabase = (path, files) => {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        if (
          db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' ||
          db.prepare('PRAGMA foreign_key_check').get()
        )
          throw new Error('SQLite integrity verification failed.');
        const rows = db.prepare('SELECT name FROM schema_migrations ORDER BY name').all();
        if (rows.length !== files.length || rows.some((row, i) => row.name !== files[i][0]))
          throw new Error('Database migration filenames do not match the release.');
        if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='_mcp_hot_reload_migrations'").get()) {
          const hashes = db.prepare('SELECT name,sha256 FROM _mcp_hot_reload_migrations ORDER BY name').all();
          if (
            hashes.length !== files.length ||
            hashes.some((r, i) => r.name !== files[i][0] || r.sha256 !== files[i][1])
          )
            throw new Error('Database migration checksums do not match the release.');
        }
      } finally {
        db.close();
      }
    };
    checkDatabase(saved, prior);
    await plan.assertFenced();
    execFileSync(process.execPath, [next, 'migrate', '--sqlite', live], {
      env: { ...process.env, EMBEDDING_PROVIDER: 'none' },
      stdio: 'pipe',
      windowsHide: true,
    });
    checkDatabase(live, expected);
    await save('migrated');
    await plan.assertFenced();
    await plan.publish();
    await save('published');
    await plan.assertFenced();
    execFileSync(
      process.execPath,
      [join(dirname(next), 'stdio-hot-reload.js'), '--pointer', pointer, '--select', next],
      { stdio: 'pipe', windowsHide: true },
    );
    if ((await selected()) !== next) throw new Error('Candidate selector verification failed.');
    await save('selected');
    await plan.verify();
    await plan.assertFenced();
    await save('verified');
    try {
      await plan.resume();
    } catch (error) {
      await plan.fence();
      await plan.assertFenced();
      throw error;
    }
    await save('complete');
    await unlink(guard);
  } finally {
    await rmdir(lock);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [, , file, checkpoint] = process.argv;
  if (!file || !checkpoint)
    throw new Error('Usage: node scripts/sqlite-cutover.mjs PLAN.mjs CHECKPOINT_DIRECTORY');
  const path = await realpath(file);
  const hash = createHash('sha256')
    .update(await readFile(path))
    .digest('hex');
  await cutover((await import(pathToFileURL(path).href)).default, resolve(checkpoint), hash);
}
