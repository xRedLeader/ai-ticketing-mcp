import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  ensure,
  type Project,
  type Ticket,
  type Submission,
  type Review,
  type ReviewDispatch,
  type ReviewWatcher,
  type ReviewProgress,
  type ReviewProgressRecord,
  type ReviewProgressObservation,
  type Transaction,
} from './contracts.js';
import type { EffectiveReviewRoute } from './review-route.js';

export const reviewProgressReasons = [
  'pending',
  'review_started',
  'evidence_paged',
  'execution_evidence',
  'evidence_ambiguous',
  'provider_unavailable',
  'review_failed',
  'review_interrupted',
  'verdict_saved',
  'advisory_decision',
  'recording_failed',
  'review_recorded',
  'manual_review',
  'submission_excluded',
  'route_unavailable',
  'route_conflict',
  'revision_changed',
  'reviewer_conflict',
  'record_unconfirmed',
  'progress_unavailable',
] as const;
const id = z.uuid(),
  timestamp = z.iso.datetime();
export const reviewProgressSchema = z
  .object({
    retry_fingerprint: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    submission_id: id,
    requirements_revision: z.number().int().positive(),
    state: z.enum([
      'queued',
      'reviewing',
      'awaiting_human_action',
      'unable_to_dispatch',
      'recorded',
      'unknown',
    ]),
    reason: z.enum(reviewProgressReasons),
    last_progress_at: timestamp.nullable(),
    decision: z.enum(['approve', 'request_changes']).optional(),
    review_id: id.optional(),
    next: z
      .object({
        role: z.enum(['dispatcher', 'reviewer', 'human_reviewer', 'project_admin', 'operator', 'worker']),
        actor_id: id.optional(),
        operation: z
          .enum([
            'ticket_get',
            'ticket_context',
            'ticket_history',
            'artifact_read',
            'ticket_review',
            'project_get',
            'project_update',
            'project_dispatcher_preview',
            'work_claim',
          ])
          .optional(),
        evidence_offset: z.number().int().min(0).max(50).optional(),
      })
      .strict()
      .nullable(),
  })
  .strict();
const observationSchema = z
  .object({
    project_id: id,
    ticket_id: id,
    submission_id: id,
    requirements_revision: z.number().int().positive(),
    ticket_revision: z.number().int().positive(),
    source: z.enum(['shared', 'standalone']),
    instance_id: id,
    reviewer_id: id,
    generation: id.nullable(),
    attempt_id: id.nullable(),
    state: z.enum(['queued', 'reviewing', 'awaiting_human_action', 'unable_to_dispatch', 'recorded']),
    reason: z.enum(reviewProgressReasons),
    observed_at: timestamp,
    progress_at: timestamp.nullable(),
    lease_expires_at: timestamp.nullable(),
    decision: z.enum(['approve', 'request_changes']).nullable(),
    review_id: id.nullable(),
    evidence_offset: z.number().int().min(0).max(50).nullable(),
    begin_attempt: z.boolean().optional(),
    replaces_attempt_id: id.nullable().optional(),
  })
  .strict()
  .refine(
    (value) => value.state !== 'reviewing' || (value.attempt_id !== null && value.lease_expires_at !== null),
    {
      message: 'Reviewing requires an attempt and lease.',
    },
  )
  .refine((value) => !value.begin_attempt || value.state === 'reviewing', {
    message: 'Only reviewing can begin an attempt.',
  });
export const reviewProgressColumns = [
  'project_id',
  'ticket_id',
  'submission_id',
  'requirements_revision',
  'ticket_revision',
  'source',
  'instance_id',
  'reviewer_id',
  'generation',
  'attempt_id',
  'state',
  'reason',
  'observed_at',
  'progress_at',
  'lease_expires_at',
  'decision',
  'review_id',
  'evidence_offset',
] as const;

/** Called under the same project transaction lock as consent/submission changes. */
export async function observeReviewProgress(
  tx: Transaction,
  input: ReviewProgressObservation,
): Promise<boolean> {
  const {
    begin_attempt: begin = false,
    replaces_attempt_id: replaces,
    ...incoming
  } = observationSchema.parse(input);
  ensure(
    tx.setReviewProgress && tx.reviewProgress && tx.reviewWatchers,
    'UNSUPPORTED_REVIEW_PROGRESS',
    'Storage does not support review progress.',
  );
  const [ticket, project, submission, enrollment, watchers, previous, member] = await Promise.all([
    tx.get('tickets', incoming.ticket_id),
    tx.get('projects', incoming.project_id),
    tx.get('submissions', incoming.submission_id),
    tx.reviewDispatch?.(incoming.project_id),
    tx.reviewWatchers(incoming.project_id),
    tx.reviewProgress(incoming.project_id, incoming.ticket_id),
    tx.get('members', `${incoming.project_id}:${incoming.reviewer_id}`),
  ]);
  if (
    !ticket ||
    !project ||
    !submission ||
    ticket.project_id !== project.id ||
    submission.project_id !== project.id ||
    submission.ticket_id !== ticket.id ||
    submission.requirements_revision !== incoming.requirements_revision ||
    ticket.requirements_revision !== incoming.requirements_revision ||
    ticket.revision !== incoming.ticket_revision ||
    project.reviewer_actor_id !== incoming.reviewer_id ||
    !['admin', 'verifier'].includes(member?.role ?? '')
  )
    return false;
  const [latest] = await tx.find('submissions', {
    where: { project_id: project.id, ticket_id: ticket.id },
    order: [
      { field: 'ticket_revision', direction: 'desc' },
      { field: 'id', direction: 'desc' },
    ],
    limit: 1,
  });
  if (latest?.id !== submission.id) return false;
  const watcher = watchers.find((row) => row.source === incoming.source);
  if (
    !watcher ||
    watcher.instance_id !== incoming.instance_id ||
    watcher.reviewer_id !== incoming.reviewer_id ||
    watcher.generation !== incoming.generation ||
    watcher.state !== 'healthy'
  )
    return false;
  if (incoming.source === 'shared') {
    if (
      !enrollment ||
      enrollment.generation !== incoming.generation ||
      enrollment.reviewer_id !== incoming.reviewer_id
    )
      return false;
    if (enrollment.after_event_seq) {
      const [event] = await tx.find('events', {
        where: {
          project_id: project.id,
          entity_id: ticket.id,
          type: 'ticket.submitted',
          seq: { gt: enrollment.after_event_seq },
        },
        order: [{ field: 'seq', direction: 'desc' }],
        limit: 1,
      });
      if (event?.data.submission_id !== submission.id) return false;
    }
  } else if (enrollment || incoming.generation !== null) return false;
  if (incoming.state === 'recorded') {
    const review = incoming.review_id ? await tx.get('reviews', incoming.review_id) : null;
    if (
      !review ||
      review.project_id !== project.id ||
      review.ticket_id !== ticket.id ||
      review.submission_id !== submission.id ||
      review.decision !== incoming.decision
    )
      return false;
  }
  const same =
    previous &&
    previous.submission_id === incoming.submission_id &&
    previous.requirements_revision === incoming.requirements_revision &&
    previous.ticket_revision === incoming.ticket_revision &&
    previous.instance_id === incoming.instance_id &&
    previous.generation === incoming.generation;
  if (
    replaces !== undefined &&
    (!same ||
      previous.attempt_id !== replaces ||
      previous.decision ||
      previous.review_id ||
      !incoming.attempt_id ||
      incoming.state === 'reviewing' ||
      incoming.lease_expires_at)
  )
    return false;
  if (same) {
    if (Date.parse(incoming.observed_at) < Date.parse(previous.observed_at)) return false;
    const held =
      previous.state === 'reviewing' &&
      previous.lease_expires_at !== null &&
      Date.parse(previous.lease_expires_at) > Date.parse(incoming.observed_at);
    if (
      previous.attempt_id !== incoming.attempt_id &&
      (held || (!begin && replaces === undefined && incoming.attempt_id !== null))
    )
      return false;
    if (incoming.state === 'reviewing' && !begin && previous.state !== 'reviewing') return false;
    if (previous.state === 'recorded' && incoming.state !== 'recorded') return false;
    if (
      previous.attempt_id === incoming.attempt_id &&
      previous.state === incoming.state &&
      previous.reason === incoming.reason &&
      previous.decision === incoming.decision &&
      previous.review_id === incoming.review_id &&
      previous.evidence_offset === incoming.evidence_offset
    )
      incoming.progress_at = previous.progress_at;
  }
  await tx.setReviewProgress(incoming);
  return true;
}

export function reviewProgressView({
  project,
  ticket,
  submission,
  review,
  progress,
  enrollment,
  watchers,
  route,
  eligible,
  now,
}: {
  project: Project;
  ticket: Ticket;
  submission: Submission | null;
  review: Review | null;
  progress: ReviewProgressRecord | null;
  enrollment: ReviewDispatch | null;
  watchers: ReviewWatcher[];
  route: EffectiveReviewRoute;
  eligible: boolean;
  now: number;
}): ReviewProgress | undefined {
  if (
    !submission ||
    submission.requirements_revision !== ticket.requirements_revision ||
    project.policy === 'self'
  )
    return;
  const base = { submission_id: submission.id, requirements_revision: submission.requirements_revision };
  const reviewer =
    project.policy === 'human'
      ? { role: 'human_reviewer' as const }
      : {
          role: 'reviewer' as const,
          ...(project.reviewer_actor_id ? { actor_id: project.reviewer_actor_id } : {}),
        };
  const operator = { role: 'operator' as const, operation: 'project_get' as const };
  if (
    review &&
    review.submission_id === submission.id &&
    review.project_id === project.id &&
    review.ticket_id === ticket.id
  )
    return {
      ...base,
      state: 'recorded',
      reason: 'review_recorded',
      last_progress_at: review.created_at,
      decision: review.decision,
      review_id: review.id,
      next:
        review.decision === 'request_changes' && ticket.status === 'ready'
          ? {
              role: 'worker',
              operation: 'work_claim',
              ...(ticket.assignee_id ? { actor_id: ticket.assignee_id } : {}),
            }
          : null,
    };
  if (ticket.status !== 'in_review') return;
  if (!eligible)
    return {
      ...base,
      state: 'awaiting_human_action',
      reason: 'submission_excluded',
      last_progress_at: null,
      next: { role: 'project_admin', operation: 'project_dispatcher_preview' },
    };
  const watcher = watchers.find((row) => row.source === progress?.source);
  const current =
    progress &&
    progress.project_id === project.id &&
    progress.ticket_id === ticket.id &&
    progress.submission_id === submission.id &&
    progress.requirements_revision === submission.requirements_revision &&
    progress.reviewer_id === project.reviewer_actor_id &&
    watcher?.instance_id === progress.instance_id &&
    watcher.reviewer_id === progress.reviewer_id &&
    watcher.generation === progress.generation &&
    (progress.source === 'shared'
      ? enrollment?.generation === progress.generation
      : !enrollment && progress.generation === null)
      ? progress
      : null;
  if (route.health === 'conflicting')
    return {
      ...base,
      state: 'unable_to_dispatch',
      reason: 'route_conflict',
      last_progress_at: current?.progress_at ?? null,
      next: operator,
    };
  if (current && current.ticket_revision !== ticket.revision)
    return {
      ...base,
      state: route.authority === 'binding' ? 'queued' : 'awaiting_human_action',
      reason: 'revision_changed',
      last_progress_at: null,
      next: { ...reviewer, operation: 'ticket_context' },
    };
  if (current) {
    const result = {
      ...base,
      ...(current.source === 'shared' &&
      route.authority === 'binding' &&
      current.state === 'unable_to_dispatch' &&
      ['review_failed', 'provider_unavailable'].includes(current.reason) &&
      current.attempt_id &&
      !current.decision &&
      !current.review_id &&
      !current.lease_expires_at &&
      watcher?.state === 'healthy' &&
      ['healthy', 'blocked'].includes(route.health)
        ? { retry_fingerprint: createHash('sha256').update(current.attempt_id).digest('hex') }
        : {}),
      last_progress_at: current.progress_at,
      ...(current.decision ? { decision: current.decision } : {}),
    };
    if (current.state === 'awaiting_human_action')
      return {
        ...result,
        state: current.state,
        reason: current.reason,
        next:
          current.reason === 'reviewer_conflict'
            ? { role: 'project_admin', operation: 'project_update' }
            : {
                ...reviewer,
                operation:
                  current.reason === 'execution_evidence'
                    ? 'artifact_read'
                    : current.reason === 'advisory_decision'
                      ? 'ticket_review'
                      : 'ticket_history',
                ...(current.evidence_offset !== null ? { evidence_offset: current.evidence_offset } : {}),
              },
      };
    if (current.state === 'recorded')
      return { ...result, state: 'unable_to_dispatch', reason: 'record_unconfirmed', next: operator };
    if (
      current.state === 'reviewing' &&
      (!current.lease_expires_at || Date.parse(current.lease_expires_at) <= now)
    )
      return { ...result, state: 'unable_to_dispatch', reason: 'review_interrupted', next: operator };
    if (['stale', 'offline', 'disabled'].includes(route.health))
      return {
        ...result,
        state: 'unable_to_dispatch',
        reason:
          current.reason === 'verdict_saved' || current.reason === 'recording_failed'
            ? current.reason
            : 'route_unavailable',
        next: operator,
      };
    return {
      ...result,
      state: current.state,
      reason: current.reason,
      next:
        current.state === 'unable_to_dispatch'
          ? operator
          : {
              role: 'dispatcher',
              ...(project.reviewer_actor_id ? { actor_id: project.reviewer_actor_id } : {}),
            },
    };
  }
  if (project.policy === 'human' || route.health === 'disabled' || route.authority === 'none')
    return {
      ...base,
      state: 'awaiting_human_action',
      reason: 'manual_review',
      last_progress_at: null,
      next: { ...reviewer, operation: 'ticket_review' },
    };
  const routeBlocked =
    ['stale', 'offline'].includes(route.health) ||
    (route.health === 'blocked' &&
      ![
        'REVIEW_FAILED',
        'RECORD_FAILED',
        'REVIEW_EVIDENCE_INCOMPLETE',
        'REVIEW_NATIVE_EXECUTION',
        'REVIEW_MANUAL_REQUIRED',
        'REVIEW_INTERRUPTED',
      ].includes(route.reason ?? ''));
  if (routeBlocked)
    return {
      ...base,
      state: 'unable_to_dispatch',
      reason: route.reason === 'PROVIDER_UNAVAILABLE' ? 'provider_unavailable' : 'route_unavailable',
      last_progress_at: null,
      next: operator,
    };
  if (route.source === 'unknown')
    return {
      ...base,
      state: 'unknown',
      reason: 'progress_unavailable',
      last_progress_at: null,
      next: operator,
    };
  return {
    ...base,
    state: 'queued',
    reason: 'pending',
    last_progress_at: null,
    next: {
      role: 'dispatcher',
      ...(project.reviewer_actor_id ? { actor_id: project.reviewer_actor_id } : {}),
    },
  };
}
