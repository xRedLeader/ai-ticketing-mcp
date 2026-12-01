import { DatabaseSync } from 'node:sqlite';
import type { rollupProfiles } from './profile-rollup.js';
import { workflowRevisionSha256 } from './workflow-identity.js';

export type WorkflowAttempt = {
  project_id: string;
  ticket_id: string;
  requirements_revision: number;
  run_id: string;
  attempt_id: string;
  actor_id: string;
  admitted_at: number;
  retry_of?: string | null;
  settlement: {
    outcome: string;
    usage: { input_tokens: number | null; output_tokens: number | null };
    submission_id?: string;
    review_id?: string;
  } | null;
};
export type RevisionReferenceUsage = Awaited<ReturnType<typeof rollupProfiles>>['revisions'];
const key = (...values: (string | number)[]) => JSON.stringify(values);

export function attributeWorkflowUsage(
  snapshot: string,
  input: WorkflowAttempt[],
  references?: RevisionReferenceUsage,
) {
  const db = new DatabaseSync(snapshot, { readOnly: true });
  try {
    db.exec('BEGIN');
    const accepted = db.prepare(`
      SELECT t.project_id, t.id, t.requirements_revision, r.created_at AS accepted_at
      FROM tickets t JOIN projects p ON p.id = t.project_id
      JOIN submissions s ON s.id = t.approved_submission_id AND s.ticket_id = t.id
        AND s.project_id = t.project_id AND s.requirements_revision = t.requirements_revision
      JOIN reviews r ON r.submission_id = s.id AND r.ticket_id = t.id AND r.project_id = t.project_id
        AND r.actor_id <> s.actor_id AND r.decision = 'approve'
      WHERE t.status = 'done' AND p.policy <> 'self'
      ORDER BY t.project_id, t.id, r.created_at, r.id`);
    const current = db.prepare('SELECT requirements_revision FROM tickets WHERE project_id = ? AND id = ?');
    const submission = db.prepare(
      'SELECT actor_id FROM submissions WHERE id = ? AND project_id = ? AND ticket_id = ? AND requirements_revision = ?',
    );
    const submissionsBeforeAcceptance = db.prepare(`
      SELECT count(*) AS total FROM submissions
      WHERE project_id = ? AND ticket_id = ? AND requirements_revision = ? AND created_at <= ?`);
    const review = db.prepare(`
      SELECT r.actor_id, r.submission_id FROM reviews r JOIN submissions s ON s.id = r.submission_id
        AND s.project_id = r.project_id AND s.ticket_id = r.ticket_id
      WHERE r.id = ? AND r.project_id = ? AND r.ticket_id = ? AND s.requirements_revision = ?`);
    const attempts = new Map<string, WorkflowAttempt>();
    const conflicts = new Set<string>();
    let duplicate_records = 0;
    for (const attempt of input) {
      const id = key(attempt.project_id, attempt.run_id, attempt.attempt_id);
      const prior = attempts.get(id);
      if (prior) {
        if (JSON.stringify(prior) === JSON.stringify(attempt)) duplicate_records++;
        else conflicts.add(id);
      } else attempts.set(id, attempt);
    }
    const outcomes = new Map<
      string,
      {
        project: string;
        ticket: string;
        revision: number;
        end: number;
        submissions: number;
        attempts: WorkflowAttempt[];
      }
    >();
    for (const row of accepted.all()) {
      const project = row.project_id as string;
      const ticket = row.id as string;
      const revision = row.requirements_revision as number;
      const id = key(project, ticket, revision);
      if (!outcomes.has(id)) {
        outcomes.set(id, {
          project,
          ticket,
          revision,
          end: Date.parse(row.accepted_at as string),
          submissions: Number(
            submissionsBeforeAcceptance.get(project, ticket, revision, row.accepted_at as string)!.total,
          ),
          attempts: [],
        });
      }
    }
    const coverage = {
      duplicate_records,
      ambiguous_attempts: conflicts.size,
      unknown_ticket: 0,
      superseded_attempts: 0,
      unaccepted_attempts: 0,
      after_acceptance: 0,
      invalid_links: 0,
      revision_matches: 0,
      exact_result_links: 0,
    };
    for (const [id, attempt] of attempts) {
      if (conflicts.has(id)) continue;
      const { project_id, ticket_id, requirements_revision, settlement, admitted_at } = attempt;
      const ticket = current.get(project_id, ticket_id);
      if (!ticket) {
        coverage.unknown_ticket++;
        continue;
      }
      if (ticket.requirements_revision !== requirements_revision) {
        coverage.superseded_attempts++;
        continue;
      }
      const result = outcomes.get(key(project_id, ticket_id, requirements_revision));
      if (!result) {
        coverage.unaccepted_attempts++;
        continue;
      }
      if (!Number.isFinite(result.end) || admitted_at > result.end) {
        coverage.after_acceptance++;
        continue;
      }
      const submissionId = settlement?.submission_id;
      const reviewId = settlement?.review_id;
      const args = [project_id, ticket_id, requirements_revision] as const;
      const savedReview = reviewId ? review.get(reviewId, ...args) : undefined;
      if (
        (submissionId && submission.get(submissionId, ...args)?.actor_id !== attempt.actor_id) ||
        (reviewId &&
          (!savedReview ||
            savedReview.actor_id !== attempt.actor_id ||
            (submissionId && savedReview.submission_id !== submissionId)))
      ) {
        coverage.invalid_links++;
        continue;
      }
      if (submissionId || reviewId) coverage.exact_result_links++;
      result.attempts.push(attempt);
      coverage.revision_matches++;
    }
    return {
      v: 1,
      coverage,
      elapsed_interval:
        'First observed revision-specific model admission through independently approving review, wall time.',
      maintenance: 'unknown',
      outcomes: [...outcomes.values()].map(({ project, ticket, revision, end, submissions, attempts }) => {
        let start = Number.POSITIVE_INFINITY;
        let input = 0,
          output = 0,
          inputKnown = 0,
          outputKnown = 0;
        let failed = 0,
          retries = 0;
        for (const attempt of attempts) {
          start = Math.min(start, attempt.admitted_at);
          const settlement = attempt.settlement;
          if (settlement && settlement.outcome !== 'succeeded') failed++;
          if (attempt.retry_of) retries++;
          if (settlement?.usage.input_tokens != null) {
            input += settlement.usage.input_tokens;
            inputKnown++;
          }
          if (settlement?.usage.output_tokens != null) {
            output += settlement.usage.output_tokens;
            outputKnown++;
          }
        }
        const complete =
          attempts.length > 0 && inputKnown === attempts.length && outputKnown === attempts.length;
        const revision_sha256 = workflowRevisionSha256(project, ticket, revision);
        const usage = references?.[revision_sha256];
        const referenceFields = [
          usage?.calls,
          usage?.model_calls,
          usage?.maintenance_calls,
          usage?.unknown_calls,
          usage?.request_tokens,
          usage?.canonical_result_tokens,
        ];
        const mcp_reference_usage =
          usage && referenceFields.every((value) => Number.isSafeInteger(value) && value! >= 0)
            ? {
                calls: usage.calls,
                model_calls: usage.model_calls,
                maintenance_calls: usage.maintenance_calls,
                unknown_calls: usage.unknown_calls,
                request_tokens: usage.request_tokens,
                canonical_result_tokens: usage.canonical_result_tokens,
              }
            : null;
        return {
          revision_sha256,
          requirements_revision: revision,
          model_attempts: attempts.length,
          submissions,
          resubmissions: Math.max(0, submissions - 1),
          failed_attempts: failed,
          retries,
          elapsed_ms: Number.isFinite(start) ? end - start : null,
          mcp_reference_usage,
          provider_tokens: {
            input_known: inputKnown ? input : null,
            output_known: outputKnown ? output : null,
            input_unknown_attempts: attempts.length - inputKnown,
            output_unknown_attempts: attempts.length - outputKnown,
            total: complete ? input + output : null,
          },
        };
      }),
    };
  } finally {
    db.close();
  }
}
