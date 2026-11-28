import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { it } from 'node:test';
// @ts-expect-error Standalone operator command uses Node without a build step.
import { cutover } from '../scripts/sqlite-cutover.mjs';

for (const failure of ['migrated', 'published', 'selected', 'verified', 'resume']) {
  it(`keeps the cutover fenced after ${failure} and resumes from the same backup`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'ticketing-cutover-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const release = join(root, 'release', 'dist');
    const previous = join(root, 'old', 'dist');
    for (const directory of [release, previous]) {
      await mkdir(directory, { recursive: true });
      await mkdir(join(directory, '../migrations/sqlite'), { recursive: true });
      await writeFile(join(directory, '../migrations/sqlite/001.sql'), 'CREATE TABLE retained(n INTEGER);');
    }
    await writeFile(
      join(release, '../migrations/sqlite/002.sql'),
      'CREATE TABLE candidate_only(id INTEGER PRIMARY KEY);',
    );
    const database = join(root, 'tickets.sqlite'),
      pointer = join(root, 'pointer'),
      checkpoint = join(root, 'checkpoint');
    const candidate = join(release, 'cli.js'),
      baseline = join(previous, 'cli.js');
    await writeFile(baseline, '');
    await writeFile(
      candidate,
      `const {DatabaseSync}=require('node:sqlite'); const d=new DatabaseSync(process.argv[4]);
      d.exec("CREATE TABLE IF NOT EXISTS candidate_only(id INTEGER PRIMARY KEY); INSERT OR IGNORE INTO schema_migrations VALUES('002.sql')");d.close();`,
    );
    await writeFile(
      join(release, 'stdio-hot-reload.js'),
      "require('node:fs').writeFileSync(process.argv[3],process.argv[5]);",
    );
    await writeFile(pointer, baseline);
    const db = new DatabaseSync(database);
    db.exec(
      'CREATE TABLE claims(expires_at TEXT); CREATE TABLE execution_jobs(status TEXT); CREATE TABLE retained(n INTEGER); INSERT INTO retained VALUES(1);',
    );
    db.exec(
      "CREATE TABLE schema_migrations(name TEXT PRIMARY KEY); INSERT INTO schema_migrations VALUES('001.sql')",
    );
    db.close();
    let fenced = false,
      published = false,
      verified = false,
      inject = true;
    const fault = (phase: string) => {
      if (inject && phase === failure) throw new Error('injected ' + phase);
    };
    const plan = {
      database,
      pointer,
      candidate,
      baseline,
      fence() {
        fenced = true;
      },
      assertFenced() {
        assert.ok(fenced);
        if (verified) fault('verified');
      },
      publish() {
        fault('migrated');
        published = true;
        fault('published');
      },
      async verify() {
        assert.ok(published);
        assert.equal(await realpath(await readFile(pointer, 'utf8')), await realpath(candidate));
        fault('selected');
        verified = true;
      },
      resume() {
        assert.ok(verified);
        fenced = false;
        fault('resume');
      },
    };
    await assert.rejects(cutover(plan, checkpoint, 'plan-v1'), /injected/);
    assert.ok(fenced);
    const journal = JSON.parse(await readFile(join(checkpoint, 'state.json'), 'utf8'));
    const preserved = new DatabaseSync(join(checkpoint, journal.copy), { readOnly: true });
    try {
      assert.equal(
        preserved.prepare("SELECT 1 FROM sqlite_schema WHERE name='candidate_only'").get(),
        undefined,
      );
      assert.equal(preserved.prepare('SELECT n FROM retained').get()!.n, 1);
    } finally {
      preserved.close();
    }
    await assert.rejects(cutover(plan, checkpoint, 'other-plan'), /different cutover/);
    if (failure === 'published') {
      const migration = join(release, '../migrations/sqlite/001.sql');
      const trusted = await readFile(migration);
      await writeFile(migration, 'SELECT 1;');
      await assert.rejects(
        cutover(plan, checkpoint, 'plan-v1'),
        /changed the previous SQLite migration history/,
      );
      assert.ok(fenced);
      await writeFile(migration, trusted);
    }
    inject = false;
    await cutover(plan, checkpoint, 'plan-v1');
    assert.equal(fenced, false);
    const complete = JSON.parse(await readFile(join(checkpoint, 'state.json'), 'utf8'));
    assert.equal(complete.phase, 'complete');
    assert.equal(complete.digest, journal.digest);
    assert.equal(complete.copy, journal.copy);
    await cutover(plan, checkpoint, 'plan-v1');
  });
}
