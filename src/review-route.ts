import {
  ensure,
  type Project,
  type ReviewDispatch,
  type ReviewWatcher,
  type ReviewWatcherObservation,
} from './contracts.js';

export const reviewObservationWindowMs = 60_000;
const issues = new Set([
  'TARGET_NOT_AUTHORIZED',
  'REVIEWER_MISMATCH',
  'WORKSPACE_UNAVAILABLE',
  'EVIDENCE_UNAVAILABLE',
  'PROJECT_NOT_INDEPENDENT',
  'REVIEWER_NOT_AUTHORIZED',
  'REVIEW_EVIDENCE_INCOMPLETE',
  'REVIEW_INTERRUPTED',
  'REVIEW_NATIVE_EXECUTION',
  'REVIEW_MANUAL_REQUIRED',
  'REVIEW_DISPATCH_ERROR',
  'REVIEW_FAILED',
  'RECORD_FAILED',
  'PROVIDER_UNAVAILABLE',
  'REVIEW_WATCHER_BUSY',
]);
const fresh = (at: string | null, now: number) =>
  at !== null &&
  Number.isFinite(Date.parse(at)) &&
  Date.parse(at) <= now + 5_000 &&
  Date.parse(at) > now - reviewObservationWindowMs;

/** Observation is diagnostic only; it never changes project consent or reviewer permissions. */
export function nextReviewWatcher(
  previous: ReviewWatcher | null,
  incoming: ReviewWatcherObservation,
): ReviewWatcher {
  const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
  ensure(
    ['shared', 'standalone'].includes(incoming.source) &&
      ['binding', 'advisory', 'none'].includes(incoming.authority) &&
      ['healthy', 'offline', 'disabled', 'yielded'].includes(incoming.state) &&
      (incoming.active === undefined || typeof incoming.active === 'boolean') &&
      (incoming.operation_id === undefined ||
        incoming.operation_id === null ||
        (typeof incoming.operation_id === 'string' && uuid.test(incoming.operation_id))) &&
      (incoming.active !== true || incoming.state !== 'healthy' || !!incoming.operation_id) &&
      (incoming.issue === undefined ||
        incoming.issue === null ||
        [
          'PROVIDER_UNAVAILABLE',
          'REVIEW_WATCHER_BUSY',
          'REVIEW_FAILED',
          'RECORD_FAILED',
          'REVIEW_DISPATCH_ERROR',
        ].includes(incoming.issue)) &&
      [incoming.project_id, incoming.reviewer_id, incoming.instance_id].every(
        (id) => typeof id === 'string' && uuid.test(id),
      ) &&
      (incoming.generation === null ||
        (typeof incoming.generation === 'string' && uuid.test(incoming.generation))) &&
      Number.isFinite(Date.parse(incoming.observed_at)),
    'INVALID_INPUT',
    'Invalid content-free watcher observation.',
  );
  const observation = {
    ...incoming,
    active: incoming.active ?? (previous?.instance_id === incoming.instance_id ? previous.active : false),
    operation_id:
      incoming.active === true
        ? (incoming.operation_id ?? null)
        : previous?.instance_id === incoming.instance_id
          ? previous.operation_id
          : null,
    issue: incoming.issue ?? null,
  };
  const now = Date.parse(incoming.observed_at);
  if (!previous) return { ...observation, conflict_at: null };
  const sameOwner =
    previous.instance_id === incoming.instance_id && previous.generation === incoming.generation;
  const sameOperation = incoming.operation_id != null && incoming.operation_id === previous.operation_id;
  const latestTime = now < Date.parse(previous.observed_at) ? previous.observed_at : incoming.observed_at;
  // Completion follows the private call token; clock rollback cannot strand its owner.
  if (sameOwner && sameOperation && incoming.active === false && incoming.state !== 'disabled')
    return {
      ...previous,
      active: false,
      state:
        previous.state === 'disabled'
          ? 'disabled'
          : ['offline', 'yielded'].includes(incoming.state)
            ? incoming.state
            : previous.state,
      observed_at: latestTime,
    };
  if (
    incoming.source === 'shared' &&
    incoming.state === 'disabled' &&
    previous.instance_id === incoming.instance_id &&
    (sameOperation || (sameOwner && previous.operation_id === null && incoming.operation_id == null))
  )
    return {
      ...previous,
      state: 'disabled',
      authority: 'none',
      generation: previous.active ? previous.generation : incoming.generation,
      observed_at: latestTime,
    };
  if (incoming.active === false && incoming.operation_id != null && (!sameOperation || !sameOwner))
    return previous;
  if (previous.active) {
    if (!sameOwner)
      return { ...previous, conflict_at: incoming.state === 'healthy' ? latestTime : previous.conflict_at };
    if (incoming.active !== undefined) return previous;
  }
  const admission =
    incoming.active === true &&
    !previous.active &&
    incoming.operation_id != null &&
    incoming.operation_id !== previous.operation_id;
  if (incoming.active === true && !admission) return previous;
  if (
    now < Date.parse(previous.observed_at) &&
    !(
      admission &&
      (sameOwner ||
        previous.state === 'offline' ||
        previous.state === 'yielded' ||
        (previous.state === 'disabled' && previous.generation !== incoming.generation))
    )
  )
    return previous;
  if (incoming.source === 'shared' && incoming.state === 'disabled')
    return {
      ...observation,
      instance_id: previous.instance_id,
      active: previous.active,
      operation_id: previous.operation_id,
      conflict_at: previous.conflict_at,
    };
  if (
    previous.instance_id !== incoming.instance_id &&
    (previous.active || (previous.state === 'healthy' && fresh(previous.observed_at, now)))
  )
    return {
      ...previous,
      conflict_at: incoming.state === 'healthy' ? incoming.observed_at : previous.conflict_at,
    };
  return {
    ...observation,
    observed_at: admission ? latestTime : incoming.observed_at,
    state:
      incoming.source === 'shared' &&
      previous.state === 'disabled' &&
      previous.generation === incoming.generation
        ? 'disabled'
        : incoming.state,
    conflict_at:
      previous.instance_id === incoming.instance_id && fresh(previous.conflict_at, now)
        ? previous.conflict_at
        : null,
  };
}

export interface EffectiveReviewRoute {
  source: 'shared' | 'standalone' | 'unknown' | 'conflicting';
  authority: 'binding' | 'advisory' | 'none' | 'unknown';
  health: 'unknown' | 'enrolled' | 'healthy' | 'stale' | 'offline' | 'disabled' | 'conflicting' | 'blocked';
  observed_at: string | null;
  reason?: string;
  /** Legacy standalone advice cannot approve, but may request changes. */
  request_changes?: 'binding';
}

export function effectiveReviewRoute(
  project: Project,
  enrollment: ReviewDispatch | null,
  observations: ReviewWatcher[],
  now: number,
): EffectiveReviewRoute {
  const standalone = observations.find((row) => row.source === 'standalone');
  const shared = observations.find((row) => row.source === 'shared');
  const activeStandalone = standalone && standalone.state === 'healthy' && fresh(standalone.observed_at, now);
  const matchingShared = shared && enrollment?.generation === shared.generation ? shared : undefined;
  const conflicts =
    observations.some((row) => fresh(row.conflict_at, now)) ||
    (enrollment && (activeStandalone || standalone?.active)) ||
    (activeStandalone &&
      (shared?.active ||
        standalone.reviewer_id !== project.reviewer_actor_id ||
        project.policy !== 'independent'));
  const times = [enrollment?.heartbeat_at, ...observations.map((row) => row.observed_at)].filter(
    (at): at is string => !!at,
  );
  const observed = times.sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;
  if (conflicts)
    return { source: 'conflicting', authority: 'unknown', health: 'conflicting', observed_at: observed };
  if (enrollment) {
    if (matchingShared?.state === 'disabled')
      return {
        source: 'shared',
        authority: 'none',
        health: 'disabled',
        observed_at: matchingShared.observed_at,
      };
    if (
      project.reviewer_actor_id !== enrollment.reviewer_id ||
      project.policy === 'self' ||
      (project.policy === 'human' && enrollment.authority === 'binding')
    )
      return { source: 'shared', authority: 'unknown', health: 'conflicting', observed_at: observed };
    const at = matchingShared?.observed_at ?? enrollment.heartbeat_at;
    const health =
      matchingShared?.state === 'offline'
        ? 'offline'
        : !at
          ? 'enrolled'
          : fresh(at, now)
            ? enrollment.issue
              ? 'blocked'
              : 'healthy'
            : 'stale';
    return {
      source: 'shared',
      authority: enrollment.authority,
      health,
      observed_at: at,
      ...(enrollment.issue
        ? { reason: issues.has(enrollment.issue) ? enrollment.issue : 'REVIEW_ROUTE_UNAVAILABLE' }
        : {}),
    };
  }
  if (standalone && standalone.state !== 'yielded') {
    const health =
      standalone.state === 'disabled'
        ? 'disabled'
        : standalone.state === 'offline'
          ? 'offline'
          : fresh(standalone.observed_at, now)
            ? standalone.issue
              ? 'blocked'
              : 'healthy'
            : 'stale';
    const authority =
      health === 'disabled'
        ? 'none'
        : standalone.reviewer_id === project.reviewer_actor_id && project.policy === 'independent'
          ? standalone.authority
          : 'unknown';
    return {
      source: 'standalone',
      authority,
      health,
      observed_at: standalone.observed_at,
      ...(authority === 'advisory' ? { request_changes: 'binding' as const } : {}),
      ...(standalone.issue ? { reason: standalone.issue } : {}),
    };
  }
  if (shared?.state === 'disabled')
    return { source: 'shared', authority: 'none', health: 'disabled', observed_at: shared.observed_at };
  return { source: 'unknown', authority: 'unknown', health: 'unknown', observed_at: observed };
}

export function standaloneReviewActive(observations: ReviewWatcher[]) {
  return observations.some((row) => row.source === 'standalone' && row.active);
}
