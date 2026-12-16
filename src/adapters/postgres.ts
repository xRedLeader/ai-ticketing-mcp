import { timePhase } from '../server-timing.js';
import pg from 'pg';
import { readdir, readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  DomainError,
  ensure,
  type StorageAdapter,
  type Reader,
  type Transaction,
  type Table,
  type Tables,
  type Query,
  type Job,
  type OutboundDelivery,
  type DeliveryOutcome,
  type SearchAdapter,
  type SearchDocument,
  type SearchHit,
  type EmbeddingProfile,
  type Note,
  type SchedulingPolicy,
  type ReviewDispatch,
  type ReviewWatcher,
  type ReviewWatcherObservation,
  type ReviewProgressRecord,
  type ReviewProgressObservation,
  type ReviewHostTarget,
  type ReviewTargetCheck,
} from '../contracts.js';
import { observeReviewProgress as persistReviewProgress, reviewProgressColumns } from '../review-progress.js';
import { MAX_INDEX_JOB_ATTEMPTS } from './index-job-policy.js';
import { artifactPinSql } from './artifact-pins.js';
import { milestoneProgress, milestoneProgressSql } from './milestones.js';
import { nextReviewWatcher } from '../review-route.js';
import { validateReviewTarget, validateReviewTargetCheck } from '../review-readiness.js';

const knowledgeColumns = [
  'id',
  'project_id',
  'title',
  'body',
  'kind',
  'sources',
  'fact',
  'expires_at',
  'supersedes',
  'status',
  'verification',
  'revision',
  'archived',
  'actor_id',
  'updated_at',
];
const columns: Record<Table, string[]> = {
  branch_dispatches: [
    'id',
    'project_id',
    'actor_id',
    'claim_token',
    'requirements_revision',
    'capacity_id',
    'budget_run_id',
    'host_id',
    'dispatch',
  ],
  research_spikes: [
    'id',
    'project_id',
    'idea_id',
    'question',
    'time_budget_ms',
    'first_claimed_at',
    'findings',
    'evidence',
    'recommendation',
    'completed_at',
    'completed_by',
  ],
  ideas: [
    'id',
    'project_id',
    'title',
    'problem',
    'proposal',
    'why',
    'status',
    'revision',
    'created_by',
    'decided_by',
    'rationale',
    'created_at',
    'updated_at',
  ],
  milestones: [
    'id',
    'project_id',
    'name',
    'outcome',
    'exit_criteria',
    'revision',
    'created_at',
    'updated_at',
    'completed_at',
    'completed_by',
  ],
  milestone_memberships: ['id', 'project_id', 'milestone_id'],
  idea_tickets: ['id', 'project_id', 'idea_id', 'idea_revision', 'ticket_id', 'spike_ids'],
  claim_handoffs: [
    'id',
    'project_id',
    'ticket_id',
    'source_actor_id',
    'recipient_id',
    'source_claim_hash',
    'requirements_revision',
    'ticket_revision',
  ],
  artifact_retirements: [
    'id',
    'project_id',
    'run_id',
    'attempt_id',
    'ticket_id',
    'checkpoint_id',
    'actor_id',
    'requested_at',
    'expires_at',
    'size_bytes',
    'sha256',
    'root_identity',
    'file_identity',
  ],
  execution_admissions: ['id', 'paused', 'actor_id', 'updated_at'],
  execution_cancellations: [
    'id',
    'project_id',
    'requested_by',
    'requested_at',
    'process_state',
    'effects_state',
    'reconciliation_note',
    'reconciled_by',
    'reconciled_at',
  ],
  wake_conditions: [
    'id',
    'project_id',
    'ticket_id',
    'actor_id',
    'condition',
    'deadline',
    'cursor',
    'revision',
    'generation',
    'observed',
    'deadline_fired',
    'pending',
    'active',
    'finished_token',
    'updated_at',
  ],
  execution_controllers: ['id', 'owner_id', 'token', 'generation', 'expires_at'],
  execution_attempts: [
    'id',
    'project_id',
    'run_id',
    'previous_attempt_id',
    'ordinal',
    'process_token',
    'created_at',
  ],
  execution_observations: [
    'id',
    'project_id',
    'run_id',
    'attempt_id',
    'sequence',
    'controller_generation',
    'kind',
    'next_step',
    'process_identity',
    'outcome',
    'created_at',
  ],
  execution_jobs: [
    'id',
    'project_id',
    'ticket_id',
    'actor_id',
    'checkpoint_id',
    'continuation_id',
    'claim_token',
    'requirements_revision',
    'recipe_id',
    'recipe_fingerprint',
    'status',
    'reservation_token',
    'locked_until',
    'started_at',
    'finished_at',
    'exit_code',
    'signal',
    'artifacts',
    'error_code',
    'created_at',
  ],
  continuations: [
    'id',
    'project_id',
    'ticket_id',
    'run_id',
    'checkpoint_id',
    'requirements_revision',
    'completion_condition',
    'status',
    'failure_reason',
    'created_at',
    'settled_at',
  ],
  outbound_deliveries: [
    'id',
    'event_id',
    'project_id',
    'body',
    'target_fingerprint',
    'attempt_count',
    'next_attempt_at',
    'locked_until',
    'lock_token',
    'sent_at',
    'last_error',
    'created_at',
  ],
  github_evidence: [
    'id',
    'project_id',
    'ticket_id',
    'actor_id',
    'repository',
    'pull_request_number',
    'head_sha',
    'observed_head_sha',
    'status',
    'requirements_revision',
    'ticket_revision',
    'checks',
    'observed_at',
  ],
  actors: ['id', 'issuer', 'subject', 'name', 'kind', 'system_admin'],
  projects: [
    'github_enabled',
    'id',
    'key',
    'name',
    'instructions',
    'policy',
    'execution_hints',
    'revision',
    'ticket_seq',
    'event_seq',
    'created_at',
    'scheduling_policy',
    'reviewer_actor_id',
  ],
  members: ['id', 'project_id', 'actor_id', 'role'],
  tickets: [
    'work_kind',
    'id',
    'project_id',
    'key',
    'title',
    'description',
    'execution_hints',
    'github_pull_request',
    'status',
    'priority',
    'labels',
    'capabilities',
    'assignee_id',
    'parent_id',
    'revision',
    'requirements_revision',
    'created_by',
    'approved_submission_id',
    'created_at',
    'updated_at',
  ],
  criteria: ['id', 'project_id', 'ticket_id', 'text', 'position'],
  links: ['id', 'project_id', 'source_id', 'target_id', 'kind'],
  notes: [
    'id',
    'project_id',
    'ticket_id',
    'actor_id',
    'kind',
    'body',
    'blocking',
    'answer_to',
    'metadata',
    'ticket_revision',
    'created_at',
  ],
  claims: ['id', 'project_id', 'ticket_id', 'actor_id', 'token', 'expires_at', 'execution'],
  submissions: [
    'id',
    'project_id',
    'ticket_id',
    'actor_id',
    'requirements_revision',
    'evidence',
    'summary',
    'requirements_snapshot',
    'ticket_revision',
    'created_at',
  ],
  reviews: [
    'id',
    'project_id',
    'ticket_id',
    'submission_id',
    'actor_id',
    'decision',
    'feedback',
    'ticket_revision',
    'created_at',
  ],
  knowledge: knowledgeColumns,
  knowledge_revisions: [...knowledgeColumns, 'knowledge_id'],
  knowledge_promotions: [
    'id',
    'project_id',
    'source_project_id',
    'source_knowledge_id',
    'source_revision',
    'fact',
    'actor_id',
    'created_at',
    'withdrawn_by',
    'withdrawn_at',
  ],
  events: ['id', 'project_id', 'seq', 'actor_id', 'type', 'entity_id', 'data', 'created_at'],
  receipts: ['id', 'project_id', 'actor_id', 'operation', 'input_hash', 'result', 'created_at'],
  jobs: [
    'id',
    'project_id',
    'entity_id',
    'kind',
    'revision',
    'attempts',
    'available_at',
    'locked_until',
    'lock_token',
    'last_error',
  ],
};
const jsonColumns = new Set([
  'dispatch',
  'exit_criteria',
  'spike_ids',
  'condition',
  'observed',
  'pending',
  'active',
  'process_identity',
  'artifacts',
  'completion_condition',
  'metadata',
  'evidence',
  'data',
  'result',
  'requirements_snapshot',
  'execution_hints',
  'execution',
  'github_pull_request',
  'checks',
  'sources',
  'fact',
  'supersedes',
  'verification',
]);
function encode(table: Table, key: string, value: unknown) {
  // Milestones store outcome as text. Only execution observations use a JSONB outcome.
  return jsonColumns.has(key) || (table === 'execution_observations' && key === 'outcome')
    ? JSON.stringify(value)
    : value;
}
type Executor = Pick<pg.Pool, 'query'> | Pick<pg.PoolClient, 'query'>;
function decode(row: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(row)
      .filter(
        ([key, value]) =>
          !(
            (key === 'work_kind' && value === 'delivery') ||
            (key === 'spike_ids' && Array.isArray(value) && !value.length)
          ) &&
          (![
            'execution_hints',
            'execution',
            'github_pull_request',
            'scheduling_policy',
            'reviewer_actor_id',
          ].includes(key) ||
            value !== null),
      )
      .map(([key, value]) => [
        key,
        value instanceof Date
          ? value.toISOString()
          : key === 'seq' ||
              key === 'event_seq' ||
              key === 'after_event_seq' ||
              key === 'cursor' ||
              (key === 'exit_code' && value !== null)
            ? Number(value)
            : value,
      ]),
  );
}
function translate(error: unknown): never {
  const code = (error as { code?: string }).code;
  if (code === '23505') throw new DomainError('CONFLICT', 'A record with this identifier already exists.');
  if (code === '23503' || code === '23514')
    throw new DomainError('INVALID_REFERENCE', 'A reference or database invariant is invalid.');
  throw error;
}
function repository(db: Executor): Transaction {
  const runQuery = (sql: string, values?: unknown[]) => timePhase('storage_ms', () => db.query(sql, values));
  const field = (table: Table, key: string) => {
    ensure(columns[table]?.includes(key), 'INVALID_QUERY', 'Unknown storage field.');
    return `"${key}"`;
  };
  return {
    async reviewProgress(projectId, ticketId) {
      const row = (
        await db.query('SELECT * FROM review_progress WHERE project_id=$1 AND ticket_id=$2', [
          projectId,
          ticketId,
        ])
      ).rows[0];
      return row ? (decode(row) as unknown as ReviewProgressRecord) : null;
    },
    async setReviewProgress(progress) {
      await db.query(
        `INSERT INTO review_progress(${reviewProgressColumns.join(',')}) VALUES(${reviewProgressColumns.map((_, index) => '$' + (index + 1)).join(',')})
        ON CONFLICT(project_id,ticket_id) DO UPDATE SET ${reviewProgressColumns
          .filter((name) => !['project_id', 'ticket_id'].includes(name))
          .map((name) => `${name}=excluded.${name}`)
          .join(',')}`,
        reviewProgressColumns.map((name) => progress[name]),
      );
    },
    async reviewTargets(reviewerId = null, target = null, now = Date.now(), projectId) {
      return (
        await runQuery(
          `SELECT h.* FROM review_host_targets h
          LEFT JOIN review_dispatches d ON d.project_id=$5::uuid
          LEFT JOIN review_target_checks c ON c.project_id=$5::uuid AND c.target=h.target
            AND c.instance_id=h.instance_id AND c.scope=h.scope
            AND c.generation IS NOT DISTINCT FROM (CASE WHEN d.target=h.target THEN d.generation ELSE NULL END)
            AND c.checked_at>$3 AND c.checked_at<=$4
          ORDER BY CASE WHEN h.target=$2 THEN 0
            WHEN h.state='online' AND h.observed_at>$3 AND h.observed_at<=$4 THEN
              CASE WHEN h.reviewer_id=$1::uuid THEN
                CASE WHEN c.issue IS NULL AND (c.target IS NOT NULL OR h.provision_workspaces) THEN 1 ELSE 2 END
                ELSE 3 END
            WHEN h.reviewer_id=$1::uuid THEN 4 ELSE 5 END,h.target LIMIT 101`,
          [
            reviewerId,
            target,
            new Date(now - 60_000).toISOString(),
            new Date(now + 5_000).toISOString(),
            projectId ?? null,
          ],
        )
      ).rows.map(decode) as unknown as ReviewHostTarget[];
    },
    async reviewTargetChecks(projectId, targets) {
      return (
        await runQuery(
          'SELECT * FROM review_target_checks WHERE project_id=$1 AND ($2::text[] IS NULL OR target=ANY($2::text[])) ORDER BY target LIMIT 101',
          [projectId, targets ?? null],
        )
      ).rows.map(decode) as unknown as ReviewTargetCheck[];
    },
    async setReviewTarget(target, heartbeat = false) {
      validateReviewTarget(target);
      if (heartbeat) {
        await runQuery(
          "UPDATE review_host_targets SET observed_at=$1 WHERE target=$2 AND instance_id=$3 AND scope=$4 AND state='online'",
          [target.observed_at, target.target, target.instance_id, target.scope],
        );
        return;
      }
      await db.query(
        "INSERT INTO review_host_targets(target,reviewer_id,instance_id,scope,provision_workspaces,state,observed_at) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(target) DO UPDATE SET reviewer_id=excluded.reviewer_id,instance_id=excluded.instance_id,scope=excluded.scope,provision_workspaces=excluded.provision_workspaces,state=excluded.state,observed_at=excluded.observed_at WHERE excluded.observed_at>=review_host_targets.observed_at AND (excluded.state='online' OR excluded.instance_id=review_host_targets.instance_id)",
        [
          target.target,
          target.reviewer_id,
          target.instance_id,
          target.scope,
          target.provision_workspaces,
          target.state,
          target.observed_at,
        ],
      );
    },
    async setReviewTargetCheck(check) {
      validateReviewTargetCheck(check);
      await db.query(
        "INSERT INTO review_target_checks(project_id,target,generation,instance_id,scope,checked_at,issue) SELECT $1,$2,$3,$4,$5,$6,$7 WHERE EXISTS(SELECT 1 FROM review_host_targets WHERE target=$2 AND instance_id=$4 AND scope=$5 AND state='online') AND (($3::uuid IS NULL AND NOT EXISTS(SELECT 1 FROM review_dispatches WHERE project_id=$1 AND target=$2)) OR EXISTS(SELECT 1 FROM review_dispatches WHERE project_id=$1 AND generation=$3 AND target=$2)) ON CONFLICT(project_id,target) DO UPDATE SET generation=excluded.generation,instance_id=excluded.instance_id,scope=excluded.scope,checked_at=excluded.checked_at,issue=excluded.issue WHERE excluded.checked_at>=review_target_checks.checked_at OR excluded.generation IS DISTINCT FROM review_target_checks.generation OR excluded.instance_id<>review_target_checks.instance_id OR excluded.scope<>review_target_checks.scope",
        [
          check.project_id,
          check.target,
          check.generation,
          check.instance_id,
          check.scope,
          check.checked_at,
          check.issue,
        ],
      );
    },
    async reviewWatchers(projectId) {
      return (
        await runQuery('SELECT * FROM review_watchers WHERE project_id=$1 ORDER BY source', [projectId])
      ).rows.map(decode) as unknown as ReviewWatcher[];
    },
    async setReviewWatcher(incoming) {
      if (incoming.source === 'shared' && incoming.state === 'healthy') {
        const registration = (
          await runQuery('SELECT generation FROM review_dispatches WHERE project_id=$1', [
            incoming.project_id,
          ])
        ).rows[0];
        if (registration?.generation !== incoming.generation) return;
      }
      const row = (
        await runQuery('SELECT * FROM review_watchers WHERE project_id=$1 AND source=$2', [
          incoming.project_id,
          incoming.source,
        ])
      ).rows[0];
      const next = nextReviewWatcher(row ? (decode(row) as unknown as ReviewWatcher) : null, incoming);
      await runQuery(
        'INSERT INTO review_watchers(project_id,source,instance_id,reviewer_id,authority,state,observed_at,generation,active,conflict_at,issue,operation_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(project_id,source) DO UPDATE SET instance_id=excluded.instance_id,reviewer_id=excluded.reviewer_id,authority=excluded.authority,state=excluded.state,observed_at=excluded.observed_at,generation=excluded.generation,active=excluded.active,conflict_at=excluded.conflict_at,issue=excluded.issue,operation_id=excluded.operation_id',
        [
          next.project_id,
          next.source,
          next.instance_id,
          next.reviewer_id,
          next.authority,
          next.state,
          next.observed_at,
          next.generation,
          next.active,
          next.conflict_at,
          next.issue,
          next.operation_id,
        ],
      );
    },
    async pendingReviewCount(projectId) {
      return (
        await runQuery(
          "SELECT count(*)::float AS count FROM tickets WHERE project_id=$1 AND status='in_review'",
          [projectId],
        )
      ).rows[0]!.count;
    },
    async reviewDispatch(projectId) {
      const row = (await runQuery('SELECT * FROM review_dispatches WHERE project_id=$1', [projectId]))
        .rows[0];
      return row ? (decode(row) as unknown as ReviewDispatch) : null;
    },
    async reviewDispatches(limit, afterProjectId) {
      ensure(
        Number.isSafeInteger(limit) && limit >= 1 && limit <= 10001,
        'INVALID_QUERY',
        'Page limit must be 1–10001.',
      );
      const rows =
        afterProjectId === undefined
          ? await runQuery('SELECT * FROM review_dispatches ORDER BY project_id LIMIT $1', [limit])
          : await runQuery(
              'SELECT * FROM review_dispatches WHERE project_id>$1 ORDER BY project_id LIMIT $2',
              [afterProjectId, limit],
            );
      return rows.rows.map(decode) as unknown as ReviewDispatch[];
    },
    async setReviewDispatch(
      projectId,
      reviewerId,
      target,
      consent = {
        authority: 'binding',
        provider: 'openai',
        evidence_scope: 'submission_and_project_evidence',
        backlog: 'include_pending',
        after_event_seq: 0,
      },
    ) {
      ensure(
        (reviewerId === null) === (target === null),
        'INVALID_INPUT',
        'Reviewer and target must both be supplied or null.',
      );
      if (reviewerId === null) {
        await runQuery('DELETE FROM review_dispatches WHERE project_id=$1', [projectId]);
        return;
      }
      ensure(
        typeof target === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(target),
        'INVALID_INPUT',
        'Review target must be a configured alias.',
      );
      await runQuery(
        'INSERT INTO review_dispatches(project_id,reviewer_id,target,generation,authority,provider,evidence_scope,backlog,after_event_seq) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(project_id) DO UPDATE SET reviewer_id=excluded.reviewer_id,target=excluded.target,generation=excluded.generation,authority=excluded.authority,provider=excluded.provider,evidence_scope=excluded.evidence_scope,backlog=excluded.backlog,after_event_seq=excluded.after_event_seq,heartbeat_at=NULL,issue=NULL WHERE (review_dispatches.reviewer_id,review_dispatches.target,review_dispatches.authority,review_dispatches.provider,review_dispatches.evidence_scope,review_dispatches.backlog,review_dispatches.after_event_seq) IS DISTINCT FROM (excluded.reviewer_id,excluded.target,excluded.authority,excluded.provider,excluded.evidence_scope,excluded.backlog,excluded.after_event_seq)',
        [
          projectId,
          reviewerId,
          target,
          randomUUID(),
          consent.authority,
          consent.provider,
          consent.evidence_scope,
          consent.backlog,
          consent.after_event_seq,
        ],
      );
    },
    async executionStatusCounts(projectId, ticketId) {
      const rows = (
        await runQuery(
          'SELECT status,count(*) AS count FROM execution_jobs WHERE project_id=$1 AND ticket_id=$2 GROUP BY status',
          [projectId, ticketId],
        )
      ).rows;
      return Object.fromEntries(rows.map((row) => [row.status, Number(row.count)]));
    },
    async milestoneProgress(projectId, milestoneId) {
      return milestoneProgress(
        (await runQuery(milestoneProgressSql('$1', '$2'), [projectId, milestoneId])).rows[0],
      );
    },
    async lockArtifactReferences(exclusive = false) {
      await runQuery(
        `SELECT ${exclusive ? 'pg_advisory_xact_lock' : 'pg_advisory_xact_lock_shared'}(71402912)`,
      );
    },
    async artifactPinned(query) {
      const installed = (
        await runQuery(
          "SELECT to_regclass('ideas') IS NOT NULL AS ideas, to_regclass('milestones') IS NOT NULL AS milestones, to_regclass('research_spikes') IS NOT NULL AS research_spikes",
        )
      ).rows[0];
      const tables = ['ideas', 'milestones', 'research_spikes'].filter((table) => installed[table]);
      const values: string[] = [];
      const sql = artifactPinSql(
        query,
        (value) => {
          values.push(value);
          return `$${values.length}`;
        },
        tables,
      );
      return (await runQuery(sql, values)).rows[0].pinned === true;
    },
    async lockExecutionController() {
      const result = await runQuery("SELECT * FROM execution_controllers WHERE id='execution' FOR UPDATE");
      return result.rows[0] ? (decode(result.rows[0]) as unknown as Tables['execution_controllers']) : null;
    },
    async compareExecutionRun(previous, next) {
      ensure(
        previous.id === next.id && previous.project_id === next.project_id,
        'INVALID_INPUT',
        'Execution identity cannot change.',
      );
      if (previous.status === 'succeeded' || previous.status === 'failed') return false;
      const keys = [
        'status',
        'reservation_token',
        'locked_until',
        'started_at',
        'finished_at',
        'exit_code',
        'signal',
        'artifacts',
        'error_code',
      ] as const;
      const values = keys.map((key) => encode('execution_jobs', key, next[key]));
      values.push(
        previous.id,
        previous.project_id,
        previous.status,
        previous.reservation_token,
        previous.locked_until,
      );
      const result = await runQuery(
        `UPDATE execution_jobs SET ${keys.map((key, i) => `${key}=$${i + 1}`).join(',')} WHERE id=$10 AND project_id=$11 AND status=$12 AND reservation_token IS NOT DISTINCT FROM $13::uuid AND locked_until IS NOT DISTINCT FROM $14::timestamptz`,
        values,
      );
      return result.rowCount === 1;
    },
    async automaticallyAssigned(ticket) {
      const {
        rows: [row],
      } = await runQuery(
        `SELECT type,actor_id,data->>'auto_assignee_id' AS assignee
        FROM events WHERE project_id=$1 AND entity_id=$2 AND
        (type IN ('work.claimed','ticket.assigned') OR
         (type IN ('ticket.updated','ticket.invalidated') AND data->'assignment_unchanged' IS DISTINCT FROM 'true'::jsonb))
        ORDER BY seq DESC LIMIT 1`,
        [ticket.project_id, ticket.id],
      );
      return (
        row?.type === 'work.claimed' &&
        row.actor_id === ticket.assignee_id &&
        row.assignee === ticket.assignee_id
      );
    },
    async unansweredQuestions(projectId, ticketId, blocking, limit, offset) {
      ensure(
        Number.isInteger(limit) && limit >= 1 && limit <= 10001 && Number.isInteger(offset) && offset >= 0,
        'INVALID_QUERY',
        'Question page limit must be 1–10001 and offset must be nonnegative.',
      );
      const result = await runQuery(
        `SELECT q.* FROM notes q WHERE q.project_id=$1 AND q.ticket_id=$2 AND q.kind='question' AND q.blocking=$3 AND NOT EXISTS(SELECT 1 FROM notes a WHERE a.project_id=q.project_id AND a.ticket_id=q.ticket_id AND a.answer_to=q.id AND a.kind='answer') ORDER BY q.created_at,q.id LIMIT $4 OFFSET $5`,
        [projectId, ticketId, blocking, limit, offset],
      );
      return result.rows.map(decode) as unknown as Note[];
    },
    async workCandidates(
      projectId,
      actorId,
      capabilities,
      labels,
      now,
      limit,
      offset,
      policy = 'priority_age',
    ) {
      ensure(
        Number.isSafeInteger(limit) &&
          limit >= 1 &&
          limit <= 10001 &&
          Number.isSafeInteger(offset) &&
          offset >= 0,
        'INVALID_QUERY',
        'Work page limit must be 1–10001 and offset must be nonnegative.',
      );
      ensure(['priority_age', 'unblocking'].includes(policy), 'INVALID_QUERY', 'Unknown scheduling policy.');
      const order =
        policy === 'unblocking'
          ? `t.priority,CASE WHEN t.created_at<=($5::timestamptz-interval '24 hours') THEN 0 ELSE 1 END,CASE WHEN t.created_at<=($5::timestamptz-interval '24 hours') THEN 0 ELSE (SELECT count(*) FROM links outgoing JOIN tickets dependent ON dependent.id=outgoing.target_id AND dependent.project_id=t.project_id WHERE outgoing.project_id=t.project_id AND outgoing.source_id=t.id AND outgoing.kind='blocks' AND dependent.status NOT IN ('done','cancelled')) END DESC,t.created_at,t.id`
          : 't.priority,t.created_at,t.id';
      const result = await runQuery(
        `SELECT t.* FROM tickets t WHERE t.project_id=$1 AND t.work_kind='delivery' AND t.status IN ('ready','in_progress') AND (t.assignee_id IS NULL OR t.assignee_id=$2) AND t.capabilities <@ $3::text[] AND t.labels @> $4::text[] AND NOT EXISTS(SELECT 1 FROM claims c WHERE c.ticket_id=t.id AND c.expires_at>$5) AND NOT EXISTS(SELECT 1 FROM links l JOIN tickets prerequisite ON prerequisite.id=l.source_id WHERE l.target_id=t.id AND l.kind='blocks' AND prerequisite.status<>'done') AND NOT EXISTS(SELECT 1 FROM notes q WHERE q.ticket_id=t.id AND q.kind='question' AND q.blocking AND NOT EXISTS(SELECT 1 FROM notes a WHERE a.answer_to=q.id AND a.kind='answer')) ORDER BY ${order} LIMIT $6 OFFSET $7`,
        [projectId, actorId, capabilities, labels, now, limit, offset],
      );
      return result.rows.map(decode) as unknown as Tables['tickets'][];
    },
    async get<K extends Table>(table: K, id: string) {
      const rows = await this.find(table, { where: { id } as Query<Tables[K]>['where'], limit: 1 });
      return rows[0] ?? null;
    },
    async find<K extends Table>(table: K, query: Query<Tables[K]> = {}) {
      ensure(Object.hasOwn(columns, table), 'INVALID_QUERY', 'Unknown storage table.');
      const values: unknown[] = [];
      const conditions = Object.entries(query.where ?? {}).map(([key, value]) => {
        const name = field(table, key);
        if (value === null) return `${name} IS NULL`;
        if (typeof value === 'object' && value && !Array.isArray(value)) {
          if ('in' in value) {
            values.push(value.in);
            return `${name} = ANY($${values.length})`;
          }
          if ('gt' in value) {
            values.push(value.gt);
            return `${name} > $${values.length}`;
          }
        }
        values.push(value);
        return `${name} = $${values.length}`;
      });
      const order = query.order
        ?.map((item) => `${field(table, String(item.field))} ${item.direction === 'desc' ? 'DESC' : 'ASC'}`)
        .join(',');
      const limit = query.limit ?? 1000;
      ensure(
        Number.isInteger(limit) && limit >= 1 && limit <= 10001,
        'INVALID_QUERY',
        'Storage page limit must be 1–10001.',
      );
      ensure(
        Number.isInteger(query.offset ?? 0) && (query.offset ?? 0) >= 0,
        'INVALID_QUERY',
        'Invalid offset.',
      );
      values.push(limit, query.offset ?? 0);
      const result = await runQuery(
        `SELECT * FROM "${table}"${conditions.length ? ` WHERE ${conditions.join(' AND ')}` : ''}${order ? ` ORDER BY ${order}` : ''} LIMIT $${values.length - 1} OFFSET $${values.length}`,
        values,
      );
      return result.rows.map(decode) as unknown as Tables[K][];
    },
    async put<K extends Table>(table: K, value: Tables[K]) {
      ensure(Object.hasOwn(columns, table), 'INVALID_QUERY', 'Unknown storage table.');
      const record = value as unknown as Record<string, unknown>;
      const keys = columns[table]!.filter(
        (key) => !['work_kind', 'spike_ids', 'github_enabled'].includes(key) || record[key] !== undefined,
      );
      const values = keys.map((key) => encode(table, key, record[key]));
      const names = keys.map((key) => field(table, key));
      const conflict =
        table === 'idea_tickets' ||
        table === 'claim_handoffs' ||
        table === 'artifact_retirements' ||
        table === 'github_evidence' ||
        table === 'outbound_deliveries' ||
        table === 'knowledge_revisions' ||
        table === 'execution_jobs' ||
        table === 'execution_attempts' ||
        table === 'execution_observations'
          ? ''
          : ` ON CONFLICT(id) DO UPDATE SET ${names
              .filter((name) => name !== '"id"')
              .map((name) => `${name}=EXCLUDED.${name}`)
              .join(',')}`;
      await runQuery(
        `INSERT INTO "${table}" (${names.join(',')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')})${conflict}`,
        values,
      );
    },
    async remove(table, id) {
      ensure(Object.hasOwn(columns, table), 'INVALID_QUERY', 'Unknown storage table.');
      ensure(table !== 'claim_handoffs', 'IMMUTABLE_HANDOFF', 'Handoff generation fences cannot be deleted.');
      ensure(
        table !== 'branch_dispatches',
        'IMMUTABLE_BRANCH_DISPATCH',
        'Branch admission fences cannot be deleted.',
      );
      ensure(
        table !== 'wake_conditions',
        'IMMUTABLE_WAKE',
        'Durable wake cursors and consumption fences cannot be deleted.',
      );
      ensure(
        ![
          'artifact_retirements',
          'execution_jobs',
          'continuations',
          'execution_attempts',
          'execution_observations',
          'execution_controllers',
          'execution_admissions',
          'execution_cancellations',
        ].includes(table),
        'IMMUTABLE_EXECUTION',
        'Execution history cannot be deleted.',
      );
      ensure(
        table !== 'knowledge' && table !== 'knowledge_revisions',
        'IMMUTABLE_KNOWLEDGE',
        'Archive knowledge instead of deleting its revision history.',
      );
      ensure(table !== 'github_evidence', 'IMMUTABLE_EVIDENCE', 'GitHub evidence snapshots are immutable.');
      ensure(table !== 'outbound_deliveries', 'IMMUTABLE_DELIVERY', 'Outbound deliveries are immutable.');
      await runQuery(`DELETE FROM "${table}" WHERE id=$1`, [id]);
    },
  };
}

const snapshotClients = new WeakMap<Reader, { pool: pg.Pool; client: pg.PoolClient }>();

export class PostgresStorage implements StorageAdapter {
  reviewProgress(projectId: string, ticketId: string) {
    return this.reader.reviewProgress!(projectId, ticketId);
  }
  observeReviewProgress(observation: ReviewProgressObservation) {
    return this.transaction(observation.project_id, (tx) => persistReviewProgress(tx, observation));
  }
  reviewTargets(reviewerId?: string | null, target?: string | null, now?: number, projectId?: string) {
    return this.reader.reviewTargets!(reviewerId, target, now, projectId);
  }
  reviewTargetChecks(projectId: string, targets?: string[]) {
    return this.reader.reviewTargetChecks!(projectId, targets);
  }
  publishReviewTarget(target: ReviewHostTarget) {
    return this.transaction('catalog', async (tx) => tx.setReviewTarget!(target));
  }
  heartbeatReviewTarget(target: ReviewHostTarget) {
    return this.transaction('catalog', async (tx) => tx.setReviewTarget!(target, true));
  }
  recordReviewTargetCheck(check: ReviewTargetCheck) {
    return this.transaction(check.project_id, async (tx) => tx.setReviewTargetCheck!(check));
  }
  reviewWatchers(projectId: string) {
    return this.reader.reviewWatchers!(projectId);
  }
  observeReviewWatcher(observation: ReviewWatcherObservation) {
    return this.transaction(observation.project_id, async (tx) => tx.setReviewWatcher!(observation));
  }
  pendingReviewCount(projectId: string) {
    return this.reader.pendingReviewCount!(projectId);
  }
  reviewDispatch(projectId: string) {
    return this.reader.reviewDispatch!(projectId);
  }
  reviewDispatches(limit: number, afterProjectId?: string) {
    return this.reader.reviewDispatches!(limit, afterProjectId);
  }
  async heartbeatReviewDispatch(
    projectId: string,
    generation: string,
    heartbeatAt: string,
    issue: string | null,
  ) {
    ensure(
      Number.isFinite(Date.parse(heartbeatAt)),
      'INVALID_INPUT',
      'Review heartbeat must be a timestamp.',
    );
    ensure(
      issue === null || typeof issue === 'string',
      'INVALID_INPUT',
      'Review issue must be text or null.',
    );
    return (
      (
        await this.pool.query(
          'UPDATE review_dispatches SET heartbeat_at=$1,issue=$2 WHERE project_id=$3 AND generation=$4',
          [heartbeatAt, issue, projectId, generation],
        )
      ).rowCount === 1
    );
  }
  executionStatusCounts(projectId: string, ticketId: string) {
    return this.reader.executionStatusCounts!(projectId, ticketId);
  }
  readonly researchSpikes = true as const;
  readonly ideaIntake = true as const;
  readonly milestones = true as const;
  milestoneProgress(projectId: string, milestoneId: string) {
    return this.reader.milestoneProgress!(projectId, milestoneId);
  }
  readonly artifactRetention = true as const;
  readonly wakeDecisions = true;
  readonly executionRuns = true as const;
  readonly branchDispatches = true as const;
  readonly executionLaunchStorage;
  readonly schedulingPolicies = Object.freeze(['priority_age', 'unblocking'] as const);
  readonly pool: pg.Pool;
  private reader: Transaction;
  constructor(connectionString: string) {
    this.executionLaunchStorage = Object.freeze({
      adapter: 'postgres' as const,
      connection_string: connectionString,
    });
    this.pool = new pg.Pool({
      connectionString,
      max: 20,
      connectionTimeoutMillis: 5000,
      statement_timeout: 15000,
    });
    this.reader = repository(this.pool);
  }
  get<K extends Table>(table: K, id: string) {
    return this.reader.get(table, id);
  }
  find<K extends Table>(table: K, query?: Query<Tables[K]>) {
    return this.reader.find(table, query);
  }
  unansweredQuestions(projectId: string, ticketId: string, blocking: boolean, limit: number, offset: number) {
    return this.reader.unansweredQuestions(projectId, ticketId, blocking, limit, offset);
  }
  workCandidates(
    projectId: string,
    actorId: string,
    capabilities: string[],
    labels: string[],
    now: string,
    limit: number,
    offset: number,
    policy: SchedulingPolicy = 'priority_age',
  ) {
    return this.reader.workCandidates(projectId, actorId, capabilities, labels, now, limit, offset, policy);
  }
  async transaction<T>(scope: string, work: (tx: Transaction) => Promise<T>) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // A project lock orders writes and event cursors by commit, including graph mutations.
      await timePhase('lock_ms', () =>
        client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [scope]),
      );
      const result = await work(repository(client));
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      return translate(error);
    } finally {
      client.release();
    }
  }
  async readSnapshot<T>(work: (reader: Reader) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const {
        get,
        find,
        unansweredQuestions,
        workCandidates,
        milestoneProgress,
        executionStatusCounts,
        reviewDispatch,
        reviewDispatches,
        pendingReviewCount,
        reviewWatchers,
        reviewProgress,
        reviewTargets,
        reviewTargetChecks,
      } = repository(client);
      const reader = {
        get,
        find,
        unansweredQuestions,
        workCandidates,
        milestoneProgress,
        executionStatusCounts,
        reviewDispatch,
        reviewDispatches,
        pendingReviewCount,
        reviewWatchers,
        reviewProgress,
        reviewTargets,
        reviewTargetChecks,
      };
      snapshotClients.set(reader, { pool: this.pool, client });
      let result: T;
      try {
        result = await work(reader);
      } finally {
        snapshotClients.delete(reader);
      }
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      return translate(error);
    } finally {
      client.release();
    }
  }
  async migrate() {
    const client = await this.pool.connect();
    try {
      await client.query('SELECT pg_advisory_lock(71402911)');
      await client.query(
        'CREATE TABLE IF NOT EXISTS schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
      );
      const directory = fileURLToPath(new URL('../../migrations/', import.meta.url));
      for (const name of (await readdir(directory)).filter((name) => name.endsWith('.sql')).sort()) {
        if ((await client.query('SELECT 1 FROM schema_migrations WHERE name=$1', [name])).rowCount) continue;
        await client.query('BEGIN');
        try {
          await client.query(await readFile(`${directory}/${name}`, 'utf8'));
          await client.query('INSERT INTO schema_migrations(name) VALUES($1)', [name]);
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        }
      }
    } finally {
      await client.query('SELECT pg_advisory_unlock(71402911)');
      client.release();
    }
  }
  async leaseJobs(limit: number, leaseMs: number): Promise<Job[]> {
    const result = await this.pool.query(
      `UPDATE jobs SET locked_until=now()+($2 * interval '1 millisecond'), lock_token=$3 WHERE id IN (SELECT id FROM jobs WHERE available_at<=now() AND attempts<$4 AND (locked_until IS NULL OR locked_until<now()) ORDER BY available_at,id FOR UPDATE SKIP LOCKED LIMIT $1) RETURNING *`,
      [limit, leaseMs, randomUUID(), MAX_INDEX_JOB_ATTEMPTS],
    );
    return result.rows.map(decode) as unknown as Job[];
  }
  async finishJob(job: Job, error?: string) {
    if (!error) {
      await this.pool.query('DELETE FROM jobs WHERE id=$1 AND lock_token=$2 AND revision=$3', [
        job.id,
        job.lock_token,
        job.revision,
      ]);
      return;
    }
    await this.pool.query(
      `UPDATE jobs SET attempts=attempts+1, available_at=now()+($4 * interval '1 second'), locked_until=NULL,lock_token=NULL,last_error=$5 WHERE id=$1 AND lock_token=$2 AND revision=$3`,
      [
        job.id,
        job.lock_token,
        job.revision,
        Math.min(3600, 2 ** Math.min(job.attempts + 1, 12)),
        error.slice(0, 500),
      ],
    );
  }
  async pruneReceipts(before: string) {
    return (await this.pool.query('DELETE FROM receipts WHERE created_at<$1', [before])).rowCount ?? 0;
  }
  async health() {
    await this.pool.query('SELECT 1 FROM schema_migrations LIMIT 1');
  }
  async leaseDeliveries(
    targetFingerprint: string,
    limit: number,
    leaseMs: number,
  ): Promise<OutboundDelivery[]> {
    ensure(
      Number.isInteger(limit) && limit >= 1 && limit <= 100,
      'INVALID_INPUT',
      'Delivery batch must be 1–100.',
    );
    ensure(
      Number.isInteger(leaseMs) && leaseMs >= 1 && leaseMs <= 3600000,
      'INVALID_INPUT',
      'Invalid delivery lease.',
    );
    const result = await this.pool.query(
      `UPDATE outbound_deliveries SET locked_until=now()+($3 * interval '1 millisecond'), lock_token=gen_random_uuid(), attempt_count=least(attempt_count::bigint+1,2147483647)::integer WHERE id IN (SELECT id FROM outbound_deliveries WHERE target_fingerprint=$1 AND sent_at IS NULL AND next_attempt_at<=now() AND (locked_until IS NULL OR locked_until<=now()) ORDER BY next_attempt_at,id FOR UPDATE SKIP LOCKED LIMIT $2) RETURNING *`,
      [targetFingerprint, limit, leaseMs],
    );
    return result.rows.map(decode) as unknown as OutboundDelivery[];
  }
  async finishDelivery(delivery: OutboundDelivery, outcome: DeliveryOutcome): Promise<void> {
    if (!delivery.lock_token) return;
    if ('sent_at' in outcome) {
      await this.pool.query(
        'UPDATE outbound_deliveries SET sent_at=$3,locked_until=NULL,lock_token=NULL,last_error=NULL WHERE id=$1 AND lock_token=$2 AND sent_at IS NULL',
        [delivery.id, delivery.lock_token, outcome.sent_at],
      );
    } else {
      ensure(
        /^[A-Z][A-Z0-9_]{0,79}$/.test(outcome.error_code),
        'INVALID_INPUT',
        'Delivery errors must be safe codes.',
      );
      await this.pool.query(
        'UPDATE outbound_deliveries SET next_attempt_at=$3,last_error=$4,locked_until=NULL,lock_token=NULL WHERE id=$1 AND lock_token=$2 AND sent_at IS NULL',
        [delivery.id, delivery.lock_token, outcome.next_attempt_at, outcome.error_code],
      );
    }
  }
  async deliveryMetrics() {
    const result = await this.pool.query(
      `SELECT count(*) FILTER(WHERE sent_at IS NULL)::float webhook_pending,count(*) FILTER(WHERE sent_at IS NULL AND last_error IS NOT NULL)::float webhook_failed,least(coalesce(sum(attempt_count),0),9007199254740991)::float webhook_attempts FROM outbound_deliveries`,
    );
    return result.rows[0] as { webhook_pending: number; webhook_failed: number; webhook_attempts: number };
  }
  async metrics() {
    const result = await this.pool.query(
      `SELECT (SELECT count(*)::integer FROM claims WHERE expires_at>now()) active_claims,(SELECT count(*)::integer FROM claims WHERE expires_at<=now()) expired_claims,(SELECT count(*)::integer FROM tickets WHERE status='in_review') review_backlog,(SELECT count(*)::integer FROM jobs WHERE attempts<$1) indexing_pending,(SELECT coalesce(greatest(0,extract(epoch FROM now()-min(available_at))),0)::float FROM jobs WHERE attempts<$1) indexing_lag_seconds,(SELECT count(*)::integer FROM jobs WHERE attempts>=$1) indexing_failed`,
      [MAX_INDEX_JOB_ATTEMPTS],
    );
    return result.rows[0];
  }
  async close() {
    await this.pool.end();
  }
}

function vectorLiteral(vector: number[], profile: EmbeddingProfile) {
  ensure(
    vector.length === profile.dimensions && vector.every(Number.isFinite),
    'INVALID_EMBEDDING',
    'Embedding dimensions or values are invalid.',
  );
  ensure(
    vector.some((value) => value !== 0),
    'INVALID_EMBEDDING',
    'An embedding cannot be a zero vector.',
  );
  return `[${vector.join(',')}]`;
}
export class PostgresSearch implements SearchAdapter {
  readonly capabilities = Object.freeze({ semantic: true, pagination: true as const });
  private coverageCache = new Map<
    string,
    { expires: number; value: Promise<{ documents: number; embedded: number; observed_at: string }> }
  >();
  private invalidateCoverage(projectId: string) {
    for (const key of this.coverageCache.keys())
      if (key.startsWith(`${projectId}:`)) this.coverageCache.delete(key);
  }

  constructor(private pool: pg.Pool) {}
  async configure(profile: EmbeddingProfile) {
    ensure(
      /^[a-f0-9]{16,64}$/.test(profile.id) &&
        Number.isInteger(profile.dimensions) &&
        profile.dimensions >= 1 &&
        profile.dimensions <= 2000,
      'INVALID_PROFILE',
      'Profile ID must be a hex digest; dimensions must be 1–2000.',
    );
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL statement_timeout=0');
      await client.query("SET LOCAL maintenance_work_mem='256MB'");
      await client.query(
        'INSERT INTO search_profiles(id,model,dimensions) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING',
        [profile.id, profile.model, profile.dimensions],
      );
      const existing = (await client.query('SELECT * FROM search_profiles WHERE id=$1', [profile.id]))
        .rows[0];
      ensure(
        existing.model === profile.model && existing.dimensions === profile.dimensions,
        'INVALID_PROFILE',
        'An existing embedding profile cannot change.',
      );
      await client.query(
        `CREATE INDEX IF NOT EXISTS "vectors_${profile.id}" ON search_vectors USING hnsw ((embedding::vector(${profile.dimensions})) vector_cosine_ops) WHERE profile_id='${profile.id}'`,
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  async indexText(document: SearchDocument) {
    await this.pool.query(
      `INSERT INTO search_documents(id,project_id,kind,revision,title,text,archived) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(id) DO UPDATE SET revision=EXCLUDED.revision,title=EXCLUDED.title,text=EXCLUDED.text,archived=EXCLUDED.archived WHERE search_documents.revision<=EXCLUDED.revision`,
      [
        document.id,
        document.project_id,
        document.kind,
        document.revision,
        document.title,
        document.text,
        document.archived,
      ],
    );
    this.invalidateCoverage(document.project_id);
  }
  async indexVector(
    document: SearchDocument,
    profile: EmbeddingProfile,
    vector: number[],
    inputHash?: string,
  ) {
    const literal = vectorLiteral(vector, profile);
    await this.pool.query(
      `INSERT INTO search_vectors(document_id,profile_id,revision,embedding,input_hash) SELECT id,$2,$3,$4::vector,$5 FROM search_documents WHERE id=$1 AND revision=$3 AND NOT archived ON CONFLICT(document_id,profile_id) DO UPDATE SET revision=EXCLUDED.revision,embedding=EXCLUDED.embedding,input_hash=EXCLUDED.input_hash WHERE search_vectors.revision<=EXCLUDED.revision`,
      [document.id, profile.id, document.revision, literal, inputHash ?? null],
    );
    this.invalidateCoverage(document.project_id);
  }
  async reuseVector(
    document: SearchDocument,
    profile: EmbeddingProfile,
    inputHash: string,
  ): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE search_vectors v SET revision=$3 FROM search_documents d WHERE d.id=$1 AND d.id=v.document_id AND d.revision=$3 AND NOT d.archived AND v.profile_id=$2 AND v.input_hash=$4 AND v.revision<=$3`,
      [document.id, profile.id, document.revision, inputHash],
    );
    this.invalidateCoverage(document.project_id);
    return result.rowCount === 1;
  }
  async search(
    projectId: string,
    query: string,
    limit: number,
    semantic?: { profile: EmbeddingProfile; vector: number[] },
    offset = 0,
  ): Promise<SearchHit[]> {
    ensure(
      Number.isSafeInteger(limit) && limit >= 1 && Number.isSafeInteger(offset) && offset >= 0,
      'INVALID_QUERY',
      'Search limit must be positive and offset must be nonnegative.',
    );
    const ranking = this.ranking(projectId, query, semantic);
    const count = ranking.values.length;
    const result = await this.pool.query(ranking.sql + ` LIMIT $${count + 1} OFFSET $${count + 2}`, [
      ...ranking.values,
      limit,
      offset,
    ]);
    return result.rows.map((row, i) => ({ ...row, score: row.score ?? 1 / (61 + offset + i) }));
  }
  rankedPages(
    reader: Reader,
    projectId: string,
    query: string,
    semantic?: Parameters<SearchAdapter['search']>[3],
  ) {
    const snapshot = snapshotClients.get(reader);
    if (snapshot?.pool !== this.pool) return undefined;
    return this.cursorPages(snapshot.client, projectId, query, semantic);
  }
  private async *cursorPages(
    client: pg.PoolClient,
    projectId: string,
    query: string,
    semantic?: Parameters<SearchAdapter['search']>[3],
  ) {
    const ranking = this.ranking(projectId, query, semantic);
    const cursor = 'search_' + randomUUID().replaceAll('-', '');
    await client.query(`DECLARE ${cursor} NO SCROLL CURSOR FOR ${ranking.sql}`, ranking.values);
    try {
      for (let offset = 0; ; offset += 100) {
        const { rows } = await client.query(`FETCH FORWARD 100 FROM ${cursor}`);
        if (rows.length) yield rows.map((row, i) => ({ ...row, score: row.score ?? 1 / (61 + offset + i) }));
        if (rows.length < 100) break;
      }
    } finally {
      await client.query(`CLOSE ${cursor}`);
    }
  }
  private ranking(projectId: string, query: string, semantic?: Parameters<SearchAdapter['search']>[3]) {
    const lexical =
      "SELECT id,kind,revision FROM search_documents WHERE project_id=$1 AND NOT archived AND search @@ websearch_to_tsquery('english',$2) ORDER BY ts_rank_cd(search,websearch_to_tsquery('english',$2)) DESC,id";
    if (!semantic) return { sql: lexical, values: [projectId, query] };
    const p = semantic.profile;
    ensure(
      /^[a-f0-9]{16,64}$/.test(p.id) &&
        Number.isInteger(p.dimensions) &&
        p.dimensions >= 1 &&
        p.dimensions <= 2000,
      'INVALID_PROFILE',
      'Invalid vector profile.',
    );
    const vectorQuery = `UNION ALL SELECT d.id,d.kind,d.revision,1.0/(60+row_number() OVER (ORDER BY v.embedding::vector(${p.dimensions}) <=> $3::vector(${p.dimensions}),d.id)) AS score FROM search_vectors v JOIN search_documents d ON d.id=v.document_id AND d.revision=v.revision WHERE d.project_id=$1 AND NOT d.archived AND v.profile_id='${p.id}'`;
    return {
      sql: `WITH ranked AS (SELECT id,kind,revision,1.0/(60+row_number() OVER (ORDER BY ts_rank_cd(search,websearch_to_tsquery('english',$2)) DESC,id)) AS score FROM search_documents WHERE project_id=$1 AND NOT archived AND search @@ websearch_to_tsquery('english',$2) ${vectorQuery}) SELECT id,kind,revision,sum(score)::float8 AS score FROM ranked GROUP BY id,kind,revision ORDER BY sum(score) DESC,id`,
      values: [projectId, query, vectorLiteral(semantic.vector, p)],
    };
  }
  async coverage(projectId: string, profile?: EmbeddingProfile) {
    // shortcut: coverage is a five-second snapshot; use durable counters if exact live counts become necessary.
    const key = `${projectId}:${profile?.id ?? 'lexical'}`;
    const cached = this.coverageCache.get(key);
    if (cached && cached.expires > Date.now()) return cached.value;
    const value = this.pool
      .query(
        profile
          ? `SELECT count(*)::integer documents,count(v.document_id)::integer embedded FROM search_documents d LEFT JOIN search_vectors v ON v.document_id=d.id AND v.revision=d.revision AND v.profile_id=$2 WHERE d.project_id=$1 AND NOT d.archived`
          : 'SELECT count(*)::integer documents,0::integer embedded FROM search_documents WHERE project_id=$1 AND NOT archived',
        profile ? [projectId, profile.id] : [projectId],
      )
      .then((result) => ({ ...result.rows[0], observed_at: new Date().toISOString() }))
      .catch((error) => {
        if (this.coverageCache.get(key)?.value === value) this.coverageCache.delete(key);
        throw error;
      });
    this.coverageCache.set(key, { expires: Date.now() + 5000, value });
    if (this.coverageCache.size > 1000) this.coverageCache.delete(this.coverageCache.keys().next().value!);
    return value;
  }
  async health() {
    await this.pool.query('SELECT 1 FROM search_documents LIMIT 1');
  }
  async close() {
    /* The storage adapter owns the shared pool. */
  }
}
