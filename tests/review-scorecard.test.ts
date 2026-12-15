import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { it } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createSqliteAdapters } from '../src/adapters/sqlite.js';
import { fixture } from '../src/testing/contracts.js';
import { createMcpServer } from '../src/mcp.js';
import { createProfileRecorder } from '../src/profiling.js';
import { analyzeProfile } from '../src/profile-report.js';
import {
  buildReviewScorecard,
  ledgerObservations,
  sqliteReviewOutcomes,
} from '../scripts/review-scorecard.js';
// @ts-expect-error Production dispatcher examples are plain ESM.
import { modelReview, openLedger, scanReviews, ReviewLaunchError } from '../examples/review-dispatch.mjs';
// @ts-expect-error Offline review packet fixture is plain ESM.
import { createReviewFixture } from '../scripts/fixtures/review-fixture.mjs';
// @ts-expect-error Shared metadata contract is plain ESM.
import { recordObservation, reportedUsage } from '../examples/review-observations.mjs';

it('counts an advisory handoff, failed attempt and restart against the exact persisted submission', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'review-scorecard-'));
  const database = join(directory, 'tickets.sqlite');
  const ledger = join(directory, 'reviews.sqlite');
  const adapters = createSqliteAdapters(database);
  let db = openLedger(ledger);
  try {
    await adapters.storage.migrate();
    const f = await fixture(adapters);
    const epoch = Date.parse('2030-01-01T00:00:00.000Z');
    let time = epoch;
    f.clock.now = new Date(time);
    await f.call(f.admin.id, 'member_set', { actor_id: f.other.id, role: 'verifier' });
    await f.call(f.admin.id, 'project_update', {
      expected_revision: f.project.revision,
      reviewer_actor_id: f.other.id,
    });
    const ticket = await f.ticket({ description: 'PRIVATE_EVIDENCE_CONTENT' });
    const claim = await f.claim(ticket.id);
    const submitted = await f.submit(ticket.id, claim.claim.token);
    const identity = {
      submission_id: submitted.submission.id,
      requirements_revision: submitted.submission.requirements_revision,
    };
    const launch = {
      id: randomUUID(),
      type: 'intervention',
      ...identity,
      at_ms: time,
      intervention: 'manual_launch',
    };
    recordObservation(db, launch);
    recordObservation(db, { ...launch, at_ms: time + 1 });
    const scan = (review: (request: any) => Promise<unknown>) =>
      scanReviews({
        app: f.app,
        db,
        projectId: f.project.id,
        reviewerId: f.other.id,
        now: () => time,
        review,
      });
    await scan(async ({ observe }) => {
      observe('provider_started', { transport: 'codex-cli' });
      observe('provider_usage', { usage: reportedUsage({ input_tokens: 10, output_tokens: 4 }) });
      throw new ReviewLaunchError({ code: 'RATE_LIMITED', message: 'PRIVATE_PROVIDER_DIAGNOSTIC' });
    });
    db.close();
    db = openLedger(ledger);
    time += 6_000;
    f.clock.now = new Date(time);
    await scan(async ({ observe }) => {
      observe('provider_started', { transport: 'codex-cli' });
      observe('provider_usage', {
        usage: reportedUsage({ input_tokens: 30, output_tokens: 6, cached_input_tokens: 0 }),
      });
      return { decision: 'approve', feedback: 'PRIVATE_REVIEW_FEEDBACK' };
    });
    await scan(assert.fail);
    let report = buildReviewScorecard(ledgerObservations(ledger), sqliteReviewOutcomes(database), {
      stateComplete: true,
    });
    let row = report.rows.find((entry) => entry.submission_id === identity.submission_id)!;
    assert.deepEqual(
      row.attempts.map((attempt) => attempt.state),
      ['failed', 'completed'],
    );
    assert.equal(row.dispatcher_retry_attempts, 1);
    assert.equal(row.attempts[0]!.binding, false);
    assert.equal(row.attempts[0]!.reviewer_id, f.other.id);
    assert.equal(row.attempts[0]!.binding_revision, null);
    assert.equal(row.observed_provider_invocations, 2);
    assert.equal(row.observed_repeat_provider_invocations, 1);
    assert.equal(row.reported_usage.input_tokens.known_total, 40);
    assert.equal(row.reported_usage.output_tokens.known_total, 10);
    assert.equal(row.reported_usage.cached_input_tokens.unknown_invocations, 1);
    assert.equal(row.usage_complete_for_observed_invocations, false);
    assert.equal(row.recorded.length, 0);
    assert.equal(row.accepted_revision, false);
    assert.equal(
      buildReviewScorecard(ledgerObservations(ledger), sqliteReviewOutcomes(database)).rows[0]!
        .accepted_revision,
      false,
    );
    assert.equal(row.recommendation_without_persisted_review, true);
    assert.equal(row.interventions.manual_launches_observed, 1);
    assert.equal(row.interventions.total, null);
    assert.equal(row.billed_cost_usd, null);
    time += 5_000;
    f.clock.now = new Date(time);
    const current = await f.read(ticket.id);
    const recorder = await createProfileRecorder({ directory: join(directory, 'captures') });
    const server = createMcpServer(
      f.app,
      { actorId: f.reviewer.id, scopes: new Set(['ticketing:read', 'ticketing:write']) },
      'reviewer',
    );
    const client = new Client({ name: 'offline-operator-signoff', version: '1' });
    const [front, back] = InMemoryTransport.createLinkedPair();
    let persisted: any;
    try {
      await server.connect(recorder.wrapTransport(back, { transport: 'stdio', profile: 'reviewer' }));
      await client.connect(front);
      const scope = { project_id: f.project.id, ticket_id: ticket.id };
      for (const operation of ['ticket_get', 'ticket_context'])
        assert.equal(
          (await client.callTool({ name: operation, arguments: scope })).structuredContent?.ok,
          true,
        );
      const result = await client.callTool({
        name: 'ticket_review',
        arguments: {
          ...scope,
          expected_revision: current.ticket.revision,
          submission_id: identity.submission_id,
          decision: 'approve',
          feedback: 'PRIVATE_OPERATOR_FEEDBACK',
          idempotency_key: randomUUID(),
        },
      });
      assert.equal(result.structuredContent?.ok, true, JSON.stringify(result.structuredContent?.error));
      persisted = result.structuredContent!.data;
      assert.equal(Object.hasOwn(persisted.review, 'actor_id'), false);
      await client.callTool({ name: 'ticket_get', arguments: scope });
    } finally {
      await client.close();
      await server.close();
      await recorder.close();
    }
    const captured = (await analyzeProfile(recorder.runDirectory, { reviewOutcomes: true })).review_outcomes!;
    assert.equal(captured.find((entry) => entry.kind === 'review')?.id, persisted.review.id);
    assert.equal(buildReviewScorecard(ledgerObservations(ledger), captured).rows[0]!.accepted_revision, true);
    const authoritative = sqliteReviewOutcomes(database);
    const sparse = authoritative.filter((entry) => entry.kind !== 'review');
    const partial = buildReviewScorecard(ledgerObservations(ledger), sparse).rows[0]!;
    assert.equal(partial.accepted_revision, null);
    assert.equal(partial.persisted_review_absence_verified, false);
    assert.equal(
      buildReviewScorecard(ledgerObservations(ledger), sparse, { stateComplete: true }).rows[0]!
        .accepted_revision,
      false,
    );
    assert.equal(
      buildReviewScorecard(ledgerObservations(ledger), authoritative, { stateComplete: true }).rows[0]!
        .accepted_revision,
      true,
    );
    // A human actor alone does not establish that an operator accepted the recommendation.
    report = buildReviewScorecard(ledgerObservations(ledger), sqliteReviewOutcomes(database), {
      stateComplete: true,
    });
    assert.equal(report.rows[0]!.recorded[0]!.recording_mode, 'unknown');
    recordObservation(db, {
      id: randomUUID(),
      type: 'intervention',
      ...identity,
      at_ms: time,
      intervention: 'sign_off',
      review_id: persisted.review.id,
      accepts_advice: true,
    });
    const events = ledgerObservations(ledger);
    const signoff = events.find((event: any) => event.intervention === 'sign_off');
    const retried = JSON.parse(
      execFileSync(
        process.execPath,
        [
          '--import',
          'tsx',
          'scripts/review-scorecard.ts',
          '--ledger',
          ledger,
          '--capture',
          recorder.runDirectory,
          '--submission',
          identity.submission_id,
          '--requirements-revision',
          String(identity.requirements_revision),
          '--event-id',
          signoff.id,
          '--intervention',
          'sign_off',
          '--review',
          persisted.review.id,
          '--accepts-advice',
        ],
        { encoding: 'utf8', windowsHide: true },
      ),
    );
    assert.equal(retried.recorded_intervention, signoff.id);
    report = buildReviewScorecard([...events, ...events], [...sqliteReviewOutcomes(database), ...captured], {
      stateComplete: true,
    });
    row = report.rows[0]!;
    assert.equal(row.recorded.length, 1);
    assert.equal(row.recorded[0]!.recording_mode, 'operator_accepted_advice');
    assert.equal(row.recorded[0]!.eligible_observed_to_recorded_ms, 11_000);
    assert.equal(row.accepted_revision, true);
    assert.equal(row.recommendation_without_persisted_review, false);
    assert.equal(row.interventions.sign_offs_observed, 1);
    assert.equal(
      buildReviewScorecard(
        events.filter((event: any) => event.type !== 'recommended'),
        sqliteReviewOutcomes(database),
      ).rows[0]!.recorded[0]!.recording_mode,
      'unknown',
    );
    recordObservation(db, {
      id: randomUUID(),
      type: 'operator_observation',
      ...identity,
      at_ms: time + 1_000,
      from_ms: epoch,
      through_ms: time,
    });
    row = buildReviewScorecard(ledgerObservations(ledger), sqliteReviewOutcomes(database), {
      stateComplete: true,
    }).rows[0]!;
    assert.equal(row.interventions.total, 2);
    assert.equal(row.interventions.unobserved_interventions_unknown, false);
    const command = JSON.parse(
      execFileSync(
        process.execPath,
        ['--import', 'tsx', 'scripts/review-scorecard.ts', '--ledger', ledger, '--sqlite', database],
        { encoding: 'utf8', windowsHide: true },
      ),
    );
    assert.equal(command.rows[0].recorded[0].review_id, persisted.review.id);
    assert.equal(command.totals.recorded.approve.operator_accepted_advice, 1);
    t.diagnostic(
      JSON.stringify({
        fixture: 'offline advisory handoff + failure + restart',
        provider_invocations: row.observed_provider_invocations,
        retries: row.dispatcher_retry_attempts,
        reported_input: row.reported_usage.input_tokens,
        reported_output: row.reported_usage.output_tokens,
        interventions: row.interventions.total,
        mode: row.recorded[0]!.recording_mode,
        eligible_observed_to_recorded_ms: row.recorded[0]!.eligible_observed_to_recorded_ms,
        accepted_revision: row.accepted_revision,
        billed_cost_usd: row.billed_cost_usd,
      }),
    );
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE_/);
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE_/);
    assert.throws(() => recordObservation(db, { ...launch, intervention: 'other' }), /different metadata/);
    const rejected = await f.ticket();
    const nextClaim = await f.claim(rejected.id);
    const next = await f.submit(rejected.id, nextClaim.claim.token);
    await scan(async () => ({ decision: 'request_changes', feedback: 'PRIVATE_LEGACY_REJECTION' }));
    const legacy = buildReviewScorecard(ledgerObservations(ledger), sqliteReviewOutcomes(database)).rows.find(
      (entry) => entry.submission_id === next.submission.id,
    )!;
    assert.equal(legacy.recorded[0]!.recording_mode, 'binding');
    assert.equal(legacy.recorded[0]!.configured_binding, false);
    assert.equal((await f.read(rejected.id)).ticket.status, 'ready');
  } finally {
    db.close();
    await adapters.search.close();
    await adapters.storage.close();
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    assert.ok(basename(directory).startsWith('review-scorecard-'));
    await rm(directory, { recursive: true, force: true });
  }
});

it('retains reported Responses usage on a failed provider boundary without retaining its diagnostics', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'review-failed-usage-'));
  try {
    await mkdir(join(directory, 'evidence'));
    const observations: unknown[] = [];
    await assert.rejects(
      modelReview(
        {
          workspace: directory,
          evidenceRoot: join(directory, 'evidence'),
          reviewEvidencePreflight: false,
          apiKey: 'offline-only',
        },
        {
          ...createReviewFixture('pass').review,
          observe: (type: string, data: unknown) => observations.push({ type, data }),
        },
        async () =>
          new Response(
            JSON.stringify({
              error: { message: 'PRIVATE_PROVIDER_DIAGNOSTIC' },
              usage: { input_tokens: 12, output_tokens: 2, prompt: 'PRIVATE_PROMPT' },
            }),
            { status: 429 },
          ),
      ),
      (error: any) => error.code === 'REVIEW_ACCEPTANCE_UNKNOWN',
    );
    assert.deepEqual(observations, [
      { type: 'provider_started', data: { transport: 'openai-responses' } },
      { type: 'provider_usage', data: { usage: reportedUsage({ input_tokens: 12, output_tokens: 2 }) } },
    ]);
    assert.doesNotMatch(JSON.stringify(observations), /PRIVATE_/);
  } finally {
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    assert.ok(basename(directory).startsWith('review-failed-usage-'));
    await rm(directory, { recursive: true, force: true });
  }
});

it('keeps interrupted attempts, changed requirements, missing usage and persisted-review modes separate', () => {
  const submission = randomUUID(),
    ticket = randomUUID(),
    project = randomUUID();
  const attempt = randomUUID(),
    retry = randomUUID(),
    review = randomUUID();
  const identity = { submission_id: submission, requirements_revision: 2 };
  const event = (type: string, fields: any = {}) => ({
    id: randomUUID(),
    type,
    ...identity,
    at_ms: 1000,
    ...fields,
  });
  const events = [
    event('eligible'),
    event('attempt_started', { attempt_id: attempt, attempt_number: 1 }),
    event('provider_started', { attempt_id: attempt, transport: 'codex-cli' }),
    event('attempt_interrupted', { attempt_id: attempt }),
    event('attempt_started', { attempt_id: retry, attempt_number: 2 }),
    event('recommended', { attempt_id: retry, decision: 'request_changes', binding: true }),
    event('recorded', { review_id: review, decision: 'request_changes', binding: true }),
    event('eligible', { requirements_revision: 3 }),
  ];
  const state: any[] = [
    {
      kind: 'submission',
      id: submission,
      ticket_id: ticket,
      project_id: project,
      requirements_revision: 2,
      created_at: '2030-01-01T00:00:00.000Z',
    },
    {
      kind: 'review',
      id: review,
      submission_id: submission,
      ticket_id: ticket,
      project_id: project,
      requirements_revision: 2,
      decision: 'request_changes',
      created_at: '2030-01-01T00:00:01.000Z',
    },
  ];
  const report = buildReviewScorecard(events, state);
  assert.equal(report.rows.length, 2);
  const row = report.rows.find((entry) => entry.requirements_revision === 2)!;
  assert.deepEqual(
    row.attempts.map((item) => item.state),
    ['interrupted', 'completed'],
  );
  assert.equal(row.reported_usage.input_tokens.unknown_invocations, 1);
  assert.equal(row.recorded[0]!.decision, 'request_changes');
  assert.equal(row.recorded[0]!.recording_mode, 'binding');
  assert.equal(report.rows.find((entry) => entry.requirements_revision === 3)!.recorded.length, 0);
  const complete = buildReviewScorecard(
    [
      ...events,
      event('operator_observation', {
        from_ms: Date.parse('2030-01-01T00:00:00.000Z'),
        through_ms: Date.parse('2030-01-01T00:00:01.000Z'),
        at_ms: Date.parse('2030-01-01T00:00:02.000Z'),
      }),
    ],
    state,
  );
  assert.equal(complete.rows.find((entry) => entry.requirements_revision === 2)!.interventions.total, 0);
  const ambiguous = buildReviewScorecard(events, [
    ...state,
    {
      kind: 'ticket',
      id: ticket,
      ticket_revision: 3,
      requirements_revision: 2,
      approved_submission_id: null,
      observed_at_ms: 5000,
    },
    {
      kind: 'ticket',
      id: ticket,
      ticket_revision: 3,
      requirements_revision: 2,
      approved_submission_id: submission,
      observed_at_ms: 5000,
    },
  ]);
  assert.equal(ambiguous.rows.find((entry) => entry.requirements_revision === 2)!.accepted_revision, null);
  const staleClock = buildReviewScorecard(
    events,
    [
      ...state,
      {
        kind: 'ticket',
        id: ticket,
        ticket_revision: 8,
        requirements_revision: 2,
        approved_submission_id: submission,
        observed_at_ms: 99999,
      },
      {
        kind: 'ticket',
        id: ticket,
        ticket_revision: 9,
        requirements_revision: 3,
        approved_submission_id: null,
        observed_at_ms: 1000,
      },
    ],
    { stateComplete: true },
  );
  assert.equal(staleClock.rows.find((entry) => entry.requirements_revision === 2)!.accepted_revision, null);
  assert.throws(() => buildReviewScorecard([{ ...events[0], prompt: 'PRIVATE_PROMPT' }], []));
});
