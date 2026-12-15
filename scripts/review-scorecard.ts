import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { analyzeProfile } from '../src/profile-report.js';
import { outcomeSchema, type ReviewOutcome } from '../src/review-outcomes.js';
import { aggregateUsage, type Usage } from './real-client-observation.js';
import {
  initializeObservations,
  observationSchema,
  recordObservation,
  reportedUsage,
} from '../examples/review-observations.mjs';

export function sqliteReviewOutcomes(path: string): ReviewOutcome[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('BEGIN');
    const submissions = db
      .prepare(
        `SELECT 'submission' AS kind,id,ticket_id,project_id,
      requirements_revision,created_at FROM submissions`,
      )
      .all();
    const reviews = db
      .prepare(
        `SELECT 'review' AS kind,r.id,r.submission_id,r.ticket_id,r.project_id,
      s.requirements_revision,r.decision,r.created_at FROM reviews r
      JOIN submissions s ON s.id=r.submission_id AND s.ticket_id=r.ticket_id AND s.project_id=r.project_id`,
      )
      .all();
    const tickets = db
      .prepare(
        `SELECT 'ticket' AS kind,id,revision AS ticket_revision,requirements_revision,approved_submission_id,
      ? AS observed_at_ms FROM tickets`,
      )
      .all(Date.now());
    return [...submissions, ...reviews, ...tickets].map((row) => outcomeSchema.parse(row));
  } finally {
    db.exec('ROLLBACK');
    db.close();
  }
}

export function ledgerObservations(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='review_observations'").get()) return [];
    return db
      .prepare('SELECT observation FROM review_observations ORDER BY rowid')
      .all()
      .map((row) => observationSchema.parse(JSON.parse(String(row.observation))));
  } finally {
    db.close();
  }
}

export function buildReviewScorecard(
  input: unknown[],
  state: ReviewOutcome[],
  { stateComplete = false } = {},
) {
  const unique = new Map<string, any>();
  for (const value of input) {
    const event = observationSchema.parse(value);
    const previous = unique.get(event.id);
    assert(!previous || JSON.stringify(previous) === JSON.stringify(event), 'Conflicting observation IDs.');
    unique.set(event.id, event);
  }
  const events = [...unique.values()];
  const outcomes = state.map((row) => outcomeSchema.parse(row));
  const groups = new Map<string, { submission_id: string; requirements_revision: number }>();
  for (const row of [...events, ...outcomes.filter((row) => row.kind !== 'ticket')]) {
    const submission = row.kind === 'submission' ? row.id : row.submission_id;
    groups.set(`${submission}:${row.requirements_revision}`, {
      submission_id: submission,
      requirements_revision: row.requirements_revision,
    });
  }
  const rows = [...groups.values()].map((identity) => {
    const observed = events.filter(
      (row) =>
        row.submission_id === identity.submission_id &&
        row.requirements_revision === identity.requirements_revision,
    );
    const eligible = observed.filter((row) => row.type === 'eligible').sort((a, b) => a.at_ms - b.at_ms)[0];
    const attemptIds = new Set<string>(observed.filter((row) => row.attempt_id).map((row) => row.attempt_id));
    const attempts = [...attemptIds].map((id) => {
      const attempt = observed.filter((row) => row.attempt_id === id);
      const started = attempt.find((row) => row.type === 'attempt_started');
      const validation = attempt.find((row) => row.type === 'provider_usage')?.codex_validation;
      return {
        id,
        ...(validation && { codex_validation: validation }),
        binding: started?.binding ?? null,
        generation: started?.generation ?? null,
        reviewer_id: started?.reviewer_id ?? null,
        binding_revision: started?.binding_revision ?? null,
        interruption_basis:
          attempt.find((row) => row.type === 'attempt_interrupted')?.interruption_basis ?? null,
        provider_execution_terminated: null,
        state: attempt.some((row) => row.type === 'recommended')
          ? 'completed'
          : attempt.some((row) => row.type === 'attempt_failed')
            ? 'failed'
            : attempt.some((row) => row.type === 'attempt_interrupted')
              ? 'interrupted'
              : 'unknown',
        start_observed: attempt.some((row) => row.type === 'attempt_started'),
      };
    });
    const providers = observed.filter((row) => row.type === 'provider_started');
    const invocations = providers.map((row) => ({
      usage: reportedUsage(
        observed.find(
          (entry) =>
            entry.type === 'provider_usage' &&
            entry.attempt_id === row.attempt_id &&
            entry.request_number === row.request_number,
        )?.usage,
      ) as Usage,
    }));
    const usage = aggregateUsage(invocations);
    const interventions = observed.filter((row) => row.type === 'intervention');
    const recommendations = observed.filter((row) => row.type === 'recommended');
    const persisted = new Map<string, Extract<ReviewOutcome, { kind: 'review' }>>();
    for (const review of outcomes.filter(
      (row): row is Extract<ReviewOutcome, { kind: 'review' }> =>
        row.kind === 'review' &&
        row.submission_id === identity.submission_id &&
        row.requirements_revision === identity.requirements_revision,
    )) {
      const previous = persisted.get(review.id);
      assert(
        !previous || JSON.stringify(previous) === JSON.stringify(review),
        'Conflicting persisted review metadata.',
      );
      persisted.set(review.id, review);
    }
    const recorded = [...persisted.values()].map((review) => {
      const automatic = observed.find(
        (row) => row.type === 'recorded' && row.review_id === review.id && row.decision === review.decision,
      );
      const operator = interventions.find(
        (row) => row.intervention === 'sign_off' && row.review_id === review.id,
      );
      const advice = recommendations.find(
        (row) => row.decision === review.decision && row.at_ms <= Date.parse(review.created_at),
      );
      const elapsed = eligible ? Date.parse(review.created_at) - eligible.at_ms : null;
      return {
        review_id: review.id,
        decision: review.decision,
        configured_binding: automatic?.binding ?? null,
        recording_mode: automatic
          ? 'binding'
          : operator
            ? operator.accepts_advice === true
              ? advice
                ? 'operator_accepted_advice'
                : 'unknown'
              : 'operator_sign_off'
            : 'unknown',
        recorded_at: review.created_at,
        elapsed_time_basis:
          'first dispatcher eligibility observation to persisted server timestamp; clock alignment unverified',
        eligible_observed_to_recorded_ms: elapsed !== null && elapsed >= 0 ? elapsed : null,
      };
    });
    const submission = outcomes.find(
      (row): row is Extract<ReviewOutcome, { kind: 'submission' }> =>
        row.kind === 'submission' &&
        row.id === identity.submission_id &&
        row.requirements_revision === identity.requirements_revision,
    );
    const ticketId = submission?.ticket_id ?? [...persisted.values()][0]?.ticket_id;
    const snapshots = outcomes
      .filter(
        (row): row is Extract<ReviewOutcome, { kind: 'ticket' }> =>
          row.kind === 'ticket' && row.id === ticketId,
      )
      .sort((a, b) => b.ticket_revision - a.ticket_revision);
    const ticket = snapshots[0];
    const ambiguousTicket =
      ticket &&
      snapshots.some(
        (row) =>
          row.ticket_revision === ticket.ticket_revision &&
          (row.requirements_revision !== ticket.requirements_revision ||
            row.approved_submission_id !== ticket.approved_submission_id),
      );
    const latestRequirements = Math.max(...snapshots.map((row) => row.requirements_revision));
    const end = Math.max(
      ...recorded.map((row) => Date.parse(row.recorded_at)),
      ...interventions.map((row) => row.at_ms),
    );
    const window =
      submission && recorded.length
        ? observed.find(
            (row) =>
              row.type === 'operator_observation' &&
              row.from_ms <=
                Math.min(Date.parse(submission.created_at), ...interventions.map((entry) => entry.at_ms)) &&
              row.through_ms >= end &&
              row.through_ms <= row.at_ms,
          )
        : null;
    return {
      ...identity,
      eligibility: { observed_at_ms: eligible?.at_ms ?? null, prior_eligible_time_unknown: true },
      attempts,
      dispatcher_retry_attempts: observed.filter(
        (row) => row.type === 'attempt_started' && row.attempt_number > 1,
      ).length,
      observed_provider_invocations: providers.length,
      observed_repeat_provider_invocations: Math.max(0, providers.length - 1),
      provider_internal_retries: null,
      reported_usage: usage,
      usage_complete_for_observed_invocations:
        providers.length > 0 && Object.values(usage).every((field) => field.unknown_invocations === 0),
      billed_cost_usd: null,
      interventions: {
        manual_launches_observed: interventions.filter((row) => row.intervention === 'manual_launch').length,
        sign_offs_observed: interventions.filter((row) => row.intervention === 'sign_off').length,
        other_observed: interventions.filter((row) => row.intervention === 'other').length,
        total: window ? interventions.length : null,
        unobserved_interventions_unknown: !window,
        complete_operator_observation_window: window
          ? { from_ms: window.from_ms, through_ms: window.through_ms }
          : null,
      },
      recommendations: recommendations.map((row) => ({
        decision: row.decision,
        binding: row.binding,
        attempt_id: row.attempt_id,
      })),
      recorded,
      accepted_revision:
        ticket &&
        !ambiguousTicket &&
        ticket.requirements_revision === latestRequirements &&
        ticket.requirements_revision === identity.requirements_revision
          ? ticket.approved_submission_id !== identity.submission_id
            ? false
            : recorded.some((row) => row.decision === 'approve')
              ? true
              : stateComplete
                ? false
                : null
          : null,
      recommendation_without_persisted_review: recommendations.length > 0 && recorded.length === 0,
      persisted_review_absence_verified: stateComplete,
      recorded_observation_without_authoritative_review: observed.some(
        (row) => row.type === 'recorded' && !persisted.has(row.review_id),
      ),
    };
  });
  return {
    v: 1,
    measurement:
      'Metadata observations and exact persisted submission/requirements revision outcomes; observed counts are not complete human activity, provider internal retries, billing or prompt-token estimates.',
    totals: {
      observed_provider_invocations: rows.reduce((sum, row) => sum + row.observed_provider_invocations, 0),
      dispatcher_retry_attempts: rows.reduce((sum, row) => sum + row.dispatcher_retry_attempts, 0),
      recommendations_without_persisted_review: rows.filter(
        (row) => row.recommendation_without_persisted_review,
      ).length,
      recorded: Object.fromEntries(
        ['approve', 'request_changes'].map((decision) => [
          decision,
          Object.fromEntries(
            ['binding', 'operator_accepted_advice', 'operator_sign_off', 'unknown'].map((mode) => [
              mode,
              rows.reduce(
                (sum, row) =>
                  sum +
                  row.recorded.filter(
                    (review) => review.decision === decision && review.recording_mode === mode,
                  ).length,
                0,
              ),
            ]),
          ),
        ]),
      ),
    },
    rows,
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      ledger: { type: 'string' },
      sqlite: { type: 'string' },
      capture: { type: 'string', multiple: true },
      output: { type: 'string' },
      intervention: { type: 'string' },
      submission: { type: 'string' },
      'requirements-revision': { type: 'string' },
      'event-id': { type: 'string' },
      review: { type: 'string' },
      'accepts-advice': { type: 'boolean' },
      'intervention-from': { type: 'string' },
      'intervention-through': { type: 'string' },
    },
  });
  assert(values.ledger, 'Pass --ledger PATH.');
  const state = values.sqlite ? sqliteReviewOutcomes(values.sqlite) : [];
  for (const path of values.capture ?? []) {
    const profile = await analyzeProfile(path, { reviewOutcomes: true });
    state.push(...(profile.review_outcomes ?? []));
  }
  if (values.intervention || values['intervention-from'] || values['intervention-through']) {
    assert(
      (values.sqlite || values.capture?.length) && values.submission,
      'Interventions require exact --sqlite or --capture outcome evidence and --submission.',
    );
    const revision = Number(values['requirements-revision']);
    assert(
      state.some(
        (row) =>
          ((row.kind === 'submission' && row.id === values.submission) ||
            (row.kind === 'review' && row.submission_id === values.submission)) &&
          row.requirements_revision === revision,
      ),
      'Exact submission/revision was not found.',
    );
    const window = values['intervention-from'] !== undefined || values['intervention-through'] !== undefined;
    const from = Date.parse(values['intervention-from'] ?? ''),
      through = Date.parse(values['intervention-through'] ?? '');
    if (window)
      assert(
        !values.intervention &&
          Number.isSafeInteger(from) &&
          Number.isSafeInteger(through) &&
          from <= through &&
          through <= Date.now(),
        'Attest one complete, elapsed operator-observation window.',
      );
    if (values.intervention === 'sign_off')
      assert(
        state.some(
          (row) =>
            row.kind === 'review' &&
            row.id === values.review &&
            row.submission_id === values.submission &&
            row.requirements_revision === revision,
        ),
        'Sign-off requires the exact persisted --review.',
      );
    else
      assert(
        !values.review && !values['accepts-advice'],
        'Only a sign-off can name a review or accept advice.',
      );
    const id = values['event-id'];
    assert(id, 'Supply a stable --event-id for safe retries.');
    const observation = observationSchema.parse({
      id,
      type: window ? 'operator_observation' : 'intervention',
      submission_id: values.submission,
      requirements_revision: revision,
      at_ms: Date.now(),
      ...(window ? { from_ms: from, through_ms: through } : { intervention: values.intervention }),
      ...(values.review
        ? {
            review_id: values.review,
            ...(values['accepts-advice'] === true ? { accepts_advice: true } : {}),
          }
        : {}),
    });
    const db = new DatabaseSync(values.ledger);
    try {
      initializeObservations(db);
      recordObservation(db, observation);
      console.log(JSON.stringify({ recorded_intervention: id }));
    } finally {
      db.close();
    }
    return;
  }
  const report = buildReviewScorecard(ledgerObservations(values.ledger), state, {
    stateComplete: !!values.sqlite,
  });
  const json = JSON.stringify(report, null, 2) + '\n';
  if (values.output) await writeFile(values.output, json, { flag: 'wx', mode: 0o600 });
  else process.stdout.write(json);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(() => {
    process.stderr.write('Invalid review observations, outcome state or scorecard arguments.\n');
    process.exitCode = 1;
  });
