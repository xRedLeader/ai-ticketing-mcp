import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createSqliteAdapters } from '../src/adapters/sqlite.js';
import { migrateSqlite, readSqliteMigrations } from '../src/hot-reload-sqlite.js';
import { fixture } from '../src/testing/contracts.js';
import { registerReviewConsentContractTests } from '../src/testing/review-consent-contracts.js';

registerReviewConsentContractTests('SQLite', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'review-consent-'));
  const adapters = createSqliteAdapters(join(directory, 'tickets.sqlite'));
  return {
    ...adapters,
    async dispose() {
      await adapters.search.close();
      await adapters.storage.close();
      await rm(directory, { recursive: true });
    },
  };
});

it('upgrades only existing explicit shared enrollment to equivalent consent and leaves unregistered projects manual', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'review-consent-upgrade-'));
  const path = join(directory, 'tickets.sqlite');
  const db = new DatabaseSync(path);
  const migrations = await readSqliteMigrations(fileURLToPath(new URL('../src/cli.ts', import.meta.url)));
  migrateSqlite(
    db,
    migrations.filter((m) => m.name !== '026_review_consent.sql'),
    'controlled',
  );
  db.close();
  const adapters = createSqliteAdapters(path);
  try {
    const f = await fixture(adapters);
    await f.call(f.admin.id, 'member_set', { actor_id: f.other.id, role: 'verifier' });
    await f.call(f.admin.id, 'project_update', {
      expected_revision: f.project.revision,
      reviewer_actor_id: f.other.id,
    });
    const unregistered = (await f.app.execute(f.admin.id, 'project_create', {
      key: 'LEGACY',
      name: 'No consent',
      reviewer_actor_id: f.other.id,
      idempotency_key: randomUUID(),
    })) as any;
    const generation = randomUUID();
    const legacy = new DatabaseSync(path);
    legacy
      .prepare(
        'INSERT INTO review_dispatches(project_id,reviewer_id,target,generation,heartbeat_at,issue) VALUES(?,?,?,?,?,?)',
      )
      .run(f.project.id, f.other.id, 'approved', generation, '2026-01-01T00:00:00.000Z', null);
    legacy.close();
    await adapters.storage.migrate();
    const registration = (await adapters.storage.reviewDispatch!(f.project.id))!;
    assert.equal(registration.generation, generation);
    assert.equal(registration.heartbeat_at, '2026-01-01T00:00:00.000Z');
    assert.equal(registration.authority, 'binding');
    assert.equal(registration.provider, 'openai');
    assert.equal(registration.evidence_scope, 'submission_and_project_evidence');
    assert.equal(registration.backlog, 'include_pending');
    assert.equal(registration.after_event_seq, 0);
    assert.equal(await adapters.storage.reviewDispatch!(unregistered.id), null);
    assert.deepEqual(
      ((await f.app.execute(f.admin.id, 'project_get', { project_id: unregistered.id })) as any)
        .review_dispatch,
      { mode: 'manual' },
    );
  } finally {
    await adapters.search.close();
    await adapters.storage.close();
    await rm(directory, { recursive: true });
  }
});
