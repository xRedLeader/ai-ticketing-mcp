import {
  ensure,
  type Project,
  type ReviewDispatch,
  type ReviewHostTarget,
  type ReviewTargetCheck,
} from './contracts.js';

const fresh = (at: string, now: number) => Date.parse(at) > now - 60_000 && Date.parse(at) <= now + 5_000;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const alias = /^[a-z][a-z0-9_-]{0,63}$/;
const scope = /^[a-f0-9]{64}$/;
export function validateReviewTarget(target: ReviewHostTarget) {
  ensure(
    alias.test(target.target) &&
      uuid.test(target.reviewer_id) &&
      uuid.test(target.instance_id) &&
      scope.test(target.scope) &&
      typeof target.provision_workspaces === 'boolean' &&
      ['online', 'offline'].includes(target.state) &&
      Number.isFinite(Date.parse(target.observed_at)),
    'INVALID_INPUT',
    'Invalid content-free review target.',
  );
}
export function validateReviewTargetCheck(check: ReviewTargetCheck) {
  ensure(
    alias.test(check.target) &&
      uuid.test(check.project_id) &&
      uuid.test(check.instance_id) &&
      (check.generation === null || uuid.test(check.generation)) &&
      scope.test(check.scope) &&
      Number.isFinite(Date.parse(check.checked_at)) &&
      (check.issue === null ||
        [
          'REVIEWER_MISMATCH',
          'REVIEWER_NOT_AUTHORIZED',
          'PROJECT_NOT_INDEPENDENT',
          'WORKSPACE_UNAVAILABLE',
          'EVIDENCE_UNAVAILABLE',
          'REVIEW_DISPATCH_ERROR',
        ].includes(check.issue)),
    'INVALID_INPUT',
    'Invalid content-free readiness acknowledgement.',
  );
}
export function reviewReadiness(
  project: Project,
  enrollment: ReviewDispatch | null,
  targets: ReviewHostTarget[],
  checks: ReviewTargetCheck[],
  now: number,
  admin: boolean,
) {
  const target = targets.find((row) => row.target === enrollment?.target);
  const check = checks.find(
    (row) =>
      row.target === enrollment?.target &&
      row.generation === enrollment?.generation &&
      row.instance_id === target?.instance_id &&
      row.scope === target?.scope,
  );
  const online = targets.filter((row) => row.state === 'online' && fresh(row.observed_at, now));
  let status: 'manual' | 'pending' | 'blocked' | 'ready' = enrollment ? 'pending' : 'manual';
  let reason = enrollment ? 'HOST_ACK_PENDING' : 'NOT_ENROLLED';
  if (!enrollment && !online.length) {
    status = 'pending';
    reason = targets.length ? 'HOST_OFFLINE' : 'HOST_UNKNOWN';
  } else if (
    !enrollment &&
    project.policy !== 'self' &&
    !online.some((row) => row.reviewer_id === project.reviewer_actor_id)
  ) {
    status = 'blocked';
    reason = 'REVIEWER_MISMATCH';
  } else if (
    !enrollment &&
    project.policy !== 'self' &&
    !eligibleReviewTargets(project, targets, checks, now).length
  ) {
    const failed = checks.find(
      (row) =>
        row.issue &&
        fresh(row.checked_at, now) &&
        online.some(
          (target) =>
            target.target === row.target &&
            target.reviewer_id === project.reviewer_actor_id &&
            target.instance_id === row.instance_id &&
            target.scope === row.scope,
        ),
    );
    status = failed ? 'blocked' : 'pending';
    reason = failed?.issue ?? 'HOST_ACK_PENDING';
  }
  if (enrollment) {
    if (!target) reason = online.length ? 'TARGET_UNKNOWN' : targets.length ? 'HOST_OFFLINE' : 'HOST_UNKNOWN';
    else if (!online.includes(target)) reason = 'HOST_OFFLINE';
    else if (
      target.reviewer_id !== project.reviewer_actor_id ||
      target.reviewer_id !== enrollment.reviewer_id
    )
      reason = 'REVIEWER_MISMATCH';
    else if (check && fresh(check.checked_at, now)) {
      reason = check.issue ?? 'ACKNOWLEDGED';
      status = check.issue ? 'blocked' : 'ready';
    } else if (check) reason = 'READINESS_STALE';
    if (['TARGET_UNKNOWN', 'REVIEWER_MISMATCH'].includes(reason)) status = 'blocked';
  }
  const operator = [
    'HOST_UNKNOWN',
    'HOST_OFFLINE',
    'WORKSPACE_UNAVAILABLE',
    'EVIDENCE_UNAVAILABLE',
    'REVIEW_DISPATCH_ERROR',
  ].includes(reason);
  const action =
    reason === 'ACKNOWLEDGED'
      ? 'supply_evidence'
      : reason === 'HOST_ACK_PENDING' || reason === 'READINESS_STALE'
        ? 'wait_for_host_ack'
        : admin
          ? operator
            ? 'contact_operator'
            : 'configure_review_route'
          : 'contact_project_admin';
  return {
    status,
    reason,
    observed_at: check?.checked_at ?? target?.observed_at ?? null,
    action,
    ...(status === 'ready' ? { evidence_destination: '.review-evidence/' as const } : {}),
  };
}
export function eligibleReviewTargets(
  project: Project,
  targets: ReviewHostTarget[],
  checks: ReviewTargetCheck[],
  now: number,
  enrollment: ReviewDispatch | null = null,
) {
  return targets
    .filter((target) => {
      if (
        target.state !== 'online' ||
        !fresh(target.observed_at, now) ||
        target.reviewer_id !== project.reviewer_actor_id ||
        project.policy === 'self'
      )
        return false;
      const check = checks.find(
        (row) =>
          row.target === target.target &&
          row.instance_id === target.instance_id &&
          row.scope === target.scope &&
          row.generation === (enrollment?.target === target.target ? enrollment.generation : null) &&
          fresh(row.checked_at, now),
      );
      return check ? check.issue === null : target.provision_workspaces;
    })
    .slice(0, 100)
    .map((target) => ({
      target: target.target,
      reviewer_actor_id: target.reviewer_id,
      observed_at: target.observed_at,
      authorities: project.policy === 'human' ? ['advisory'] : ['advisory', 'binding'],
    }));
}
