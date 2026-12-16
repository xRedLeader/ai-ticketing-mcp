import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

// Both arguments are immutable, built checkouts. Database paths are always created here.
const [baseline, candidate] = process.argv.slice(2);
if (!baseline || !candidate) throw new Error('Pass the previous and candidate release roots.');
const load = (release, file) => import(pathToFileURL(resolve(release, 'dist', file)).href);
const [old, next, oldApp, nextApp, testing] = await Promise.all([
  load(baseline, 'adapters/sqlite.js'),
  load(candidate, 'adapters/sqlite.js'),
  load(baseline, 'application.js'),
  load(candidate, 'application.js'),
  load(baseline, 'testing/contracts.js'),
]);
const { openLedger, scanReviews } = await import(
  pathToFileURL(resolve(candidate, 'examples/review-dispatch.mjs')).href
);
const { readSqliteMigrations } = await load(candidate, 'hot-reload-sqlite.js');
const [previousFiles, nextFiles] = await Promise.all(
  [baseline, candidate].map((release) => readSqliteMigrations(resolve(release, 'dist/cli.js'))),
);
assert.ok(
  nextFiles.length > previousFiles.length,
  'Use a candidate with actual additional SQLite migrations.',
);
assert.deepEqual(nextFiles.slice(0, previousFiles.length), previousFiles);
const dir = await mkdtemp(join(tmpdir(), 'ticketing-upgrade-'));
const filename = join(dir, 'upgraded.sqlite'),
  before = join(dir, 'before.sqlite');
const handles = new Set();
function open(module, file) {
  const adapters = module.createSqliteAdapters(file);
  handles.add(adapters);
  return adapters;
}
async function close(adapters) {
  await adapters.storage.close();
  await adapters.search.close();
  handles.delete(adapters);
}
const key = () => ({ idempotency_key: randomUUID() });
try {
  const a = open(old, filename);
  await a.storage.migrate();
  const f = await testing.fixture(a);
  await f.call(f.admin.id, 'member_set', { actor_id: f.outsider.id, role: 'verifier' });
  await f.call(f.admin.id, 'project_update', {
    expected_revision: f.project.revision,
    reviewer_actor_id: f.outsider.id,
  });
  const now = () => f.clock.now;
  const source = oldApp.createApplication({ ...a, autoAssignProjects: ['*'], now });
  const survivor = await f.ticket(),
    expired = await f.ticket(),
    reviewTicket = await f.ticket();
  const reviewClaim = await f.claim(reviewTicket.id);
  await f.submit(reviewTicket.id, reviewClaim.claim.token);
  const scope = { project_id: f.project.id };
  async function offer(ticket) {
    const args = { ...scope, ticket_id: ticket.id };
    const { claim } = await source.execute(f.worker.id, 'work_claim', { ...args, ...key() });
    const { checkpoint } = await source.execute(f.worker.id, 'ticket_checkpoint', {
      ...args,
      ...key(),
      claim_token: claim.token,
      progress: 'Old build offered handoff.',
      remaining: ['Verify the receipt.'],
      handoff: { recipient_id: f.other.id, workspace_id: 'shared-checkout', commit: 'a'.repeat(40) },
    });
    return { claim, ack: { ...args, ...key(), handoff_checkpoint_id: checkpoint.id } };
  }
  const timedOut = await offer(expired);
  f.clock.now = new Date(now().getTime() + 60000);
  const active = await offer(survivor);
  await close(a);
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    await backup(db, before);
  } finally {
    db.close();
  }
  const b = open(next, filename);
  await b.storage.migrate('controlled');
  const { tables } = await load(candidate, 'adapters/fields.js');
  const prior = open(old, before);
  const schema = new DatabaseSync(before, { readOnly: true });
  try {
    // Compare the fixture through each release's own decoder before any upgraded writes.
    for (const table of tables) {
      if (!schema.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)) continue;
      const query = { order: [{ field: 'id' }], limit: 10001 };
      const original = await prior.storage.find(table, query);
      const current = await b.storage.find(table, query);
      assert.ok(original.length < query.limit, 'Fixture exceeds one page in ' + table);
      assert.equal(current.length, original.length, table);
      for (const [index, row] of original.entries())
        for (const [key, value] of Object.entries(row))
          assert.deepEqual(current[index][key], value, table + '.' + key);
    }
  } finally {
    schema.close();
    await close(prior);
  }
  f.clock.now = new Date(timedOut.claim.expires_at);
  const make = (adapters) => nextApp.createApplication({ ...adapters, autoAssignProjects: [], now });
  const upgraded = make(b);
  await assert.rejects(
    upgraded.execute(f.other.id, 'work_claim', timedOut.ack),
    (e) => e.code === 'HANDOFF_STALE',
  );
  const taken = await upgraded.execute(f.other.id, 'work_claim', active.ack);
  assert.notEqual(taken.claim.token, active.claim.token);
  assert.equal(taken.claim.actor_id, f.other.id);
  await assert.rejects(
    upgraded.execute(f.worker.id, 'work_heartbeat', {
      ...scope,
      ...key(),
      ticket_id: survivor.id,
      claim_token: active.claim.token,
    }),
    (e) => e.code === 'CLAIM_EXPIRED',
  );
  // Stand-in for an external review receiver. Its durable acknowledgement is outside the ticket backup.
  const receiver = new DatabaseSync(join(dir, 'receiver.sqlite'));
  try {
    receiver.exec('CREATE TABLE effects(submission TEXT PRIMARY KEY)');
    const dispatch = async (app) => {
      const ledger = openLedger(join(dir, 'review.sqlite'));
      try {
        await scanReviews({
          app,
          db: ledger,
          projectId: f.project.id,
          reviewerId: f.outsider.id,
          review: async ({ submission }) => {
            receiver.prepare('INSERT INTO effects VALUES(?)').run(submission.id);
            return {
              decision: 'request_changes',
              feedback: 'Synthetic change request for rollback verification.',
            };
          },
        });
      } finally {
        ledger.close();
      }
    };
    await dispatch(upgraded);
    assert.equal((await b.storage.get('tickets', reviewTicket.id)).status, 'ready');
    const [receipt] = await b.storage.find('receipts', {
      where: { project_id: f.project.id, actor_id: f.other.id, operation: 'work_claim' },
    });
    assert.ok(receipt);
    await close(b);
    const restored = join(dir, 'restored.sqlite');
    await copyFile(before, restored);
    const original = open(old, restored);
    const restoredApp = oldApp.createApplication({ ...original, now });
    const view = await restoredApp.execute(f.worker.id, 'ticket_get', { ...scope, ticket_id: survivor.id });
    assert.equal(view.claim.actor_id, f.worker.id);
    assert.ok(await original.storage.get('claim_handoffs', active.ack.handoff_checkpoint_id));
    assert.equal(await original.storage.get('receipts', receipt.id), null);
    assert.equal((await original.storage.get('tickets', reviewTicket.id)).status, 'in_review');
    // The backup predates an acknowledged effect. Keep it fenced and recover forward on the preserved file.
    await close(original);
    const recovered = open(next, filename);
    const replay = await make(recovered).execute(f.other.id, 'work_claim', active.ack);
    assert.deepEqual(replay, taken);
    await dispatch(make(recovered));
    assert.equal(receiver.prepare('SELECT count(*) AS n FROM effects').get().n, 1);
    assert.equal((await recovered.storage.get('claims', survivor.id)).token, taken.claim.token);
    console.log(
      JSON.stringify({
        old_offer: true,
        expired_offer_rejected: true,
        source_fenced: true,
        historical_backup_readable: true,
        post_cutover_receipt_replayed: true,
        external_effects: 1,
      }),
    );
  } finally {
    receiver.close();
  }
} finally {
  for (const adapters of handles) await close(adapters);
  await rm(dir, { recursive: true, force: true });
}
