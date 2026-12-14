import { it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createApplication } from '../src/application.js';
import type { SearchAdapter } from '../src/contracts.js';
import { serializeSuccessEnvelope } from '../src/envelope.js';
import { schemas } from '../src/schemas.js';
import { countReferenceTokens } from '../src/tokens.js';
import { testEmbeddings } from '../src/testing/contracts.js';
import { contextFixture } from './context-fixture.js';

it('releases the read snapshot before bounded full-envelope packing and skips BPE for unchanged context', async () => {
  const fixture = contextFixture();
  let calls = 0;
  let fullCalls = 0;
  const app = createApplication({
    storage: fixture.storage,
    search: {} as SearchAdapter,
    embeddings: testEmbeddings,
    now: () => fixture.now,
    countReferenceTokens: (text) => {
      assert.equal(fixture.state.reading, false);
      assert.equal(fixture.state.mutating, false);
      calls++;
      if (text.includes('mandatory-snapshot-marker')) fullCalls++;
      return countReferenceTokens(text);
    },
  });
  const input = { project_id: fixture.project.id, ticket_id: fixture.ticket.id, detail: 'full' };
  const start = performance.now();
  const result = (await app.execute(fixture.actor.id, 'ticket_context', input)) as any;
  const total = performance.now() - start;
  assert.equal(result.reviews.length, 10);
  assert.equal(result.submissions.length, 10);
  assert.ok(fullCalls <= 2, `Whole-envelope counts: ${fullCalls}`);
  assert.ok(countReferenceTokens(serializeSuccessEnvelope(result)) <= 32768);
  console.log(
    JSON.stringify({
      context_packing: {
        full_envelope_counts: fullCalls,
        total_counter_calls: calls,
        snapshot_ms: +fixture.state.snapshot_ms.toFixed(2),
        cpu_after_snapshot_ms: +(total - fixture.state.snapshot_ms).toFixed(2),
      },
    }),
  );
  calls = 0;
  fullCalls = 0;
  assert.deepEqual(
    await app.execute(fixture.actor.id, 'ticket_context', { ...input, if_none_match: result.fingerprint }),
    { fingerprint: result.fingerprint, not_modified: true },
  );
  assert.equal(calls, 0);
});

it('repairs underestimated section joins with bounded exact full-envelope checks', async () => {
  const fixture = contextFixture();
  let fullCalls = 0;
  const app = createApplication({
    storage: fixture.storage,
    search: {} as SearchAdapter,
    embeddings: testEmbeddings,
    now: () => fixture.now,
    countReferenceTokens: (text) => {
      if (!text.includes('mandatory-snapshot-marker')) return 1;
      fullCalls++;
      return countReferenceTokens(text);
    },
  });
  const result = (await app.execute(fixture.actor.id, 'ticket_context', {
    project_id: fixture.project.id,
    ticket_id: fixture.ticket.id,
    detail: 'full',
    max_tokens: 4096,
  })) as any;
  assert.ok(fullCalls <= 5, `Whole-envelope counts: ${fullCalls}`);
  assert.ok(countReferenceTokens(serializeSuccessEnvelope(result)) <= 4096);
  assert.equal(result.ticket.description, fixture.ticket.description);
  assert.ok(result.omitted.length > 0);
});

it('credits the replaced omission when a small required checkpoint fits near the budget', async () => {
  const fixture = contextFixture();
  fixture.tables.reviews = [];
  fixture.tables.submissions = [];
  fixture.tables.notes![0].body = 'A small checkpoint.';
  const app = createApplication({
    storage: fixture.storage,
    search: {} as SearchAdapter,
    embeddings: testEmbeddings,
    now: () => fixture.now,
  });
  const input = { project_id: fixture.project.id, ticket_id: fixture.ticket.id, detail: 'full' };
  const roomy = await app.execute(fixture.actor.id, 'ticket_context', input);
  const maximum = countReferenceTokens(serializeSuccessEnvelope(roomy)) + 16;
  const bounded = (await app.execute(fixture.actor.id, 'ticket_context', {
    ...input,
    max_tokens: maximum,
  })) as any;
  assert.equal(bounded.latest_checkpoint?.body, 'A small checkpoint.');
  assert.ok(countReferenceTokens(serializeSuccessEnvelope(bounded)) <= maximum);
  assert.equal(
    bounded.omitted.some((entry: any) => entry.section === 'latest_checkpoint'),
    false,
  );
});

it('batches prior checkpoints independently of the brief preview and advances by actual UTF-8 page size', async () => {
  const f = contextFixture();
  f.ticket.description = 'Resume work.';
  f.tables.reviews = [];
  f.tables.submissions = [];
  const notes = Array.from({ length: 13 }, (_, i) => ({
    ...f.tables.notes![0],
    id: randomUUID(),
    ticket_revision: 40 - i,
    body: 'Checkpoint ' + i,
  }));
  f.tables.notes = notes;
  const app = createApplication({ storage: f.storage, search: {} as SearchAdapter, now: () => f.now });
  const input = { project_id: f.project.id, ticket_id: f.ticket.id, detail: 'brief', max_tokens: 1200 };
  const preview = (await app.execute(f.actor.id, 'ticket_context', input)) as any;
  assert.equal(preview.prior_checkpoints.length, 1);
  const more = preview.omitted.find((o: any) => o.section === 'prior_checkpoints_more');
  assert.equal(more.arguments.offset, 2);
  assert.equal(more.arguments.limit, 10);
  notes[1]!.body = 'g'.repeat(14336);
  const brief = (await app.execute(f.actor.id, 'ticket_context', input)) as any;
  const omitted = brief.omitted.find((o: any) => o.section === 'prior_checkpoints');
  assert.deepEqual(omitted.arguments, {
    project_id: f.project.id,
    ticket_id: f.ticket.id,
    kind: 'checkpoints',
    limit: 10,
    offset: 1,
  });
  const history = async (offset: number, item_id?: string) =>
    app.execute(f.actor.id, 'ticket_history', { ...omitted.arguments, offset, item_id }) as Promise<any>;
  const first = await history(1);
  assert.equal(first.next_offset, 11);
  assert.equal(first.has_more, true);
  const last = await history(first.next_offset);
  assert.equal(last.has_more, false);
  assert.deepEqual([...first.items, ...last.items], notes.slice(1));

  // Two notes fit in UTF-16 code units but exceed the UTF-8 page target.
  for (const note of notes.slice(1, 3)) note.metadata = { decisions: Array(23).fill('証'.repeat(2000)) };
  notes[3]!.metadata = { decisions: Array(50).fill('証'.repeat(2000)) };
  for (const offset of [1, 2, 3]) {
    const page = await history(offset);
    assert.deepEqual(page.items, [notes[offset]]);
    assert.equal(page.has_more, true);
    assert.equal(page.next_offset, offset + 1);
  }
  const exact = await history(0, notes[3]!.id);
  assert.deepEqual(exact.items, [notes[3]]);
  assert.equal(exact.has_more, false);
  assert.deepEqual((await history(4)).items, notes.slice(4));
});

it('makes reference-token telemetry opt-in without disabling context budgets', async () => {
  const fixture = contextFixture();
  let calls = 0;
  const app = createApplication({
    storage: fixture.storage,
    search: {} as SearchAdapter,
    embeddings: testEmbeddings,
    countReferenceTokens: () => {
      calls++;
      return 1;
    },
  });
  app.recordReferenceTokens('request', '{}');
  app.recordReferenceTokens('result', '{}');
  assert.equal(calls, 0);
  await app.execute(fixture.actor.id, 'ticket_context', {
    project_id: fixture.project.id,
    ticket_id: fixture.ticket.id,
  });
  assert.ok(calls > 0);
  const enabled = createApplication({
    storage: fixture.storage,
    search: {} as SearchAdapter,
    embeddings: testEmbeddings,
    referenceTokenMetrics: true,
    countReferenceTokens: () => 7,
  });
  enabled.recordReferenceTokens('request', '{}');
  enabled.recordReferenceTokens('result', '{}');
  assert.equal(enabled.metrics.request_reference_tokens, 7);
  assert.equal(enabled.metrics.result_reference_tokens, 7);
});

it('drains bounded background accounting and credits every coalesced request and result', async () => {
  const app = createApplication({
    storage: contextFixture().storage,
    search: {} as SearchAdapter,
    referenceTokenMetrics: true,
  });
  const text = '🧪 checkpoint <|endoftext|>';
  const metrics = app.metrics;
  for (let i = 0; i < 3; i++) app.recordReferenceTokens('request', text);
  app.recordReferenceTokens('result', text);
  assert.equal(metrics.token_accounting_pending, 4);
  assert.equal(metrics.token_accounting_pending_bytes, 2 * Buffer.byteLength(text));
  assert.equal(metrics.request_reference_tokens, 0);
  app.recordReferenceTokens('result', '証'.repeat(3 * 1024 * 1024));
  assert.equal(metrics.token_accounting_dropped, 1);
  for (let i = 0; i < 1022; i++) app.recordReferenceTokens('result', String(i));
  app.recordReferenceTokens('request', 'overflow');
  app.recordReferenceTokens('result', text);
  assert.equal(metrics.token_accounting_dropped, 2);
  await Promise.all([app.closeTokenAccounting(), app.closeTokenAccounting()]);
  assert.equal(metrics.request_reference_tokens, countReferenceTokens(text) * 3);
  // Decimal strings through 999 are one token, the remaining 22 have two.
  assert.equal(metrics.result_reference_tokens, countReferenceTokens(text) * 2 + 1044);
  assert.equal(metrics.token_accounting_failures, 0);
  assert.equal(metrics.token_accounting_pending, 0);
  assert.equal(metrics.token_accounting_pending_bytes, 0);
  assert.ok(!JSON.stringify(metrics).includes(text));
  app.recordReferenceTokens('result', text);
  assert.equal(metrics.token_accounting_dropped, 3);
  assert.equal(metrics.token_accounting_pending, 0);
});

it('validates the exact unanswered-question history filter combinations', () => {
  const fixture = contextFixture();
  const base = { project_id: fixture.project.id, ticket_id: fixture.ticket.id, nonblocking_unanswered: true };
  assert.equal(schemas.ticket_history.safeParse(base).success, true);
  for (const input of [
    { ...base, kind: 'reviews' },
    { ...base, kind: 'submissions' },
    { ...base, kind: 'github' },
    { ...base, item_id: fixture.ticket.id },
    { ...base, nonblocking_unanswered: false },
    { project_id: fixture.project.id, ticket_id: fixture.ticket.id, unanswered_questions: true },
  ])
    assert.equal(schemas.ticket_history.safeParse(input).success, false);
});

it('keeps failed, missing and stale review evidence visible when payloads are omitted', async () => {
  const f = contextFixture();
  f.ticket.description = 'Current requirements.';
  f.ticket.status = 'in_review';
  f.project.github_enabled = true;
  (f.ticket as any).github_pull_request = { repository: 'owner/repo', number: 7 };
  const submission = f.tables.submissions![0];
  submission.evidence[0].result = 'fail';
  submission.evidence[0].summary = 'Observed failed requests 0123456789. '.repeat(500);
  const app = createApplication({ storage: f.storage, search: {} as SearchAdapter, now: () => f.now });
  const input = { project_id: f.project.id, ticket_id: f.ticket.id, max_tokens: 1536 };
  const failed = (await app.execute(f.actor.id, 'ticket_context', input, 'reviewer')) as any;
  assert.ok(failed.review_blockers.some((item: any) => item.code === 'EVIDENCE_FAILED'));
  assert.ok(
    failed.review_blockers.some(
      (item: any) => item.code === 'GITHUB_EVIDENCE_UNVERIFIED' && item.message.includes('missing'),
    ),
  );
  assert.equal(failed.submissions, undefined);
  assert.ok(
    failed.omitted.some((item: any) => item.section === 'submissions' && item.required_before === 'review'),
  );
  assert.ok(countReferenceTokens(serializeSuccessEnvelope(failed)) <= input.max_tokens);
  submission.evidence = [];
  const missing = (await app.execute(f.actor.id, 'ticket_context', input, 'reviewer')) as any;
  assert.ok(missing.review_blockers.some((item: any) => item.code === 'EVIDENCE_INCOMPLETE'));
  submission.requirements_revision = 0;
  const stale = (await app.execute(f.actor.id, 'ticket_context', input, 'reviewer')) as any;
  assert.ok(stale.review_blockers.some((item: any) => item.code === 'STALE_SUBMISSION'));
});
