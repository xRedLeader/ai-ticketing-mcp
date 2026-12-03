import { startTiming, timePhase } from '../server-timing.js';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { mkdirSync, realpathSync, existsSync, openSync, closeSync } from 'node:fs';
import { migrateSqlite, readSqliteMigrations } from '../hot-reload-sqlite.js';
import { resolve, dirname, basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  DomainError,
  ensure,
  type StorageAdapter,
  type SearchAdapter,
  type Reader,
  type Transaction,
  type Table,
  type Tables,
  type Query,
  type Note,
  type Job,
  type OutboundDelivery,
  type SearchDocument,
  type SearchHit,
  type EmbeddingProfile,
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
  actors: ['id', 'issuer', 'subject', 'name', 'kind', 'system_admin'],
  projects: [
    'github_enabled',
    'id',
    'key',
    'name',
    'instructions',
    'policy',
    'revision',
    'ticket_seq',
    'event_seq',
    'created_at',
    'execution_hints',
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
    'execution_hints',
    'github_pull_request',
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
};
const json = new Set([
  'dispatch',
  'exit_criteria',
  'spike_ids',
  'condition',
  'observed',
  'pending',
  'active',
  'process_identity',
  'outcome',
  'artifacts',
  'completion_condition',
  'labels',
  'capabilities',
  'metadata',
  'evidence',
  'requirements_snapshot',
  'execution_hints',
  'execution',
  'github_pull_request',
  'checks',
  'sources',
  'fact',
  'supersedes',
  'verification',
  'data',
  'result',
]);
const booleans = new Set([
  'system_admin',
  'blocking',
  'archived',
  'paused',
  'deadline_fired',
  'github_enabled',
]);
function encode(key: string, value: unknown): SQLInputValue {
  if (value === undefined) return null;
  if (json.has(key))
    return value === null &&
      (key === 'execution_hints' || key === 'requirements_snapshot' || key === 'github_pull_request')
      ? null
      : JSON.stringify(value);
  if (value === null) return null;
  if (booleans.has(key)) return value ? 1 : 0;
  return value as SQLInputValue;
}
function decode(row: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(row).flatMap(([key, value]) =>
      (key === 'work_kind' && value === 'delivery') ||
      (key === 'spike_ids' && value === '[]') ||
      ((key === 'execution_hints' ||
        key === 'execution' ||
        key === 'github_pull_request' ||
        key === 'scheduling_policy' ||
        key === 'reviewer_actor_id') &&
        value === null)
        ? []
        : [
            [
              key,
              json.has(key) && typeof value === 'string'
                ? JSON.parse(value)
                : booleans.has(key)
                  ? value === 1
                  : value,
            ],
          ],
    ),
  );
}
function page(limit: number, offset: number) {
  ensure(
    Number.isSafeInteger(limit) &&
      limit >= 1 &&
      limit <= 10001 &&
      Number.isSafeInteger(offset) &&
      offset >= 0,
    'INVALID_QUERY',
    'Page limit must be 1–10001 and offset must be nonnegative.',
  );
}
function translate(error: unknown): never {
  const code = (error as { errcode?: number }).errcode;
  if (code === 1555 || code === 2067)
    throw new DomainError('CONFLICT', 'A record with this identifier already exists.');
  if (code === 787 || code === 275 || code === 1299)
    throw new DomainError('INVALID_REFERENCE', 'A reference or database invariant is invalid.');
  throw error;
}
function repository(db: DatabaseSync): Transaction {
  const prepare = (sql: string) => ({
    all: (...values: SQLInputValue[]) => timePhase('storage_ms', () => db.prepare(sql).all(...values)),
    get: (...values: SQLInputValue[]) => timePhase('storage_ms', () => db.prepare(sql).get(...values)),
    run: (...values: SQLInputValue[]) => timePhase('storage_ms', () => db.prepare(sql).run(...values)),
  });
  const field = (table: Table, key: string) => {
    ensure(columns[table]?.includes(key), 'INVALID_QUERY', 'Unknown storage field.');
    return `"${key}"`;
  };
  return {
    async reviewProgress(projectId, ticketId) {
      return (
        (db
          .prepare('SELECT * FROM review_progress WHERE project_id=? AND ticket_id=?')
          .get(projectId, ticketId) as unknown as ReviewProgressRecord | undefined) ?? null
      );
    },
    async setReviewProgress(progress) {
      db.prepare(
        `INSERT INTO review_progress(${reviewProgressColumns.join(',')}) VALUES(${reviewProgressColumns.map(() => '?').join(',')})
        ON CONFLICT(project_id,ticket_id) DO UPDATE SET ${reviewProgressColumns
          .filter((name) => !['project_id', 'ticket_id'].includes(name))
          .map((name) => `${name}=excluded.${name}`)
          .join(',')}`,
      ).run(...reviewProgressColumns.map((name) => progress[name]));
    },
    async reviewTargets(reviewerId = null, target = null, now = Date.now(), projectId) {
      return prepare(
        `WITH selection AS (SELECT ? AS project_id, ? AS target, ? AS after_at, ? AS before_at, ? AS reviewer_id)
        SELECT h.* FROM review_host_targets h CROSS JOIN selection s
        LEFT JOIN review_dispatches d ON d.project_id=s.project_id
        LEFT JOIN review_target_checks c ON c.project_id=s.project_id AND c.target=h.target
          AND c.instance_id=h.instance_id AND c.scope=h.scope
          AND c.generation IS (CASE WHEN d.target=h.target THEN d.generation ELSE NULL END)
          AND c.checked_at>s.after_at AND c.checked_at<=s.before_at
        ORDER BY CASE WHEN h.target=s.target THEN 0
          WHEN h.state='online' AND h.observed_at>s.after_at AND h.observed_at<=s.before_at THEN
            CASE WHEN h.reviewer_id=s.reviewer_id THEN
              CASE WHEN c.issue IS NULL AND (c.target IS NOT NULL OR h.provision_workspaces=1) THEN 1 ELSE 2 END
              ELSE 3 END
          WHEN h.reviewer_id=s.reviewer_id THEN 4 ELSE 5 END,h.target LIMIT 101`,
      )
        .all(
          projectId ?? null,
          target,
          new Date(now - 60_000).toISOString(),
          new Date(now + 5_000).toISOString(),
          reviewerId,
        )
        .map((row) => ({
          ...decode(row),
          provision_workspaces: row.provision_workspaces === 1,
        })) as unknown as ReviewHostTarget[];
    },
    async reviewTargetChecks(projectId, targets) {
      const selected = targets ? JSON.stringify(targets) : null;
      return prepare(
        'SELECT * FROM review_target_checks WHERE project_id=? AND (? IS NULL OR target IN (SELECT value FROM json_each(?))) ORDER BY target LIMIT 101',
      )
        .all(projectId, selected, selected)
        .map(decode) as unknown as ReviewTargetCheck[];
    },
    async setReviewTarget(target, heartbeat = false) {
      validateReviewTarget(target);
      if (heartbeat) {
        prepare(
          "UPDATE review_host_targets SET observed_at=? WHERE target=? AND instance_id=? AND scope=? AND state='online'",
        ).run(target.observed_at, target.target, target.instance_id, target.scope);
        return;
      }
      db.prepare(
        "INSERT INTO review_host_targets(target,reviewer_id,instance_id,scope,provision_workspaces,state,observed_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(target) DO UPDATE SET reviewer_id=excluded.reviewer_id,instance_id=excluded.instance_id,scope=excluded.scope,provision_workspaces=excluded.provision_workspaces,state=excluded.state,observed_at=excluded.observed_at WHERE excluded.observed_at>=review_host_targets.observed_at AND (excluded.state='online' OR excluded.instance_id=review_host_targets.instance_id)",
      ).run(
        target.target,
        target.reviewer_id,
        target.instance_id,
        target.scope,
        Number(target.provision_workspaces),
        target.state,
        target.observed_at,
      );
    },
    async setReviewTargetCheck(check) {
      validateReviewTargetCheck(check);
      db.prepare(
        "INSERT INTO review_target_checks(project_id,target,generation,instance_id,scope,checked_at,issue) SELECT ?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM review_host_targets WHERE target=? AND instance_id=? AND scope=? AND state='online') AND ((? IS NULL AND NOT EXISTS(SELECT 1 FROM review_dispatches WHERE project_id=? AND target=?)) OR EXISTS(SELECT 1 FROM review_dispatches WHERE project_id=? AND generation=? AND target=?)) ON CONFLICT(project_id,target) DO UPDATE SET generation=excluded.generation,instance_id=excluded.instance_id,scope=excluded.scope,checked_at=excluded.checked_at,issue=excluded.issue WHERE excluded.checked_at>=review_target_checks.checked_at OR excluded.generation IS NOT review_target_checks.generation OR excluded.instance_id<>review_target_checks.instance_id OR excluded.scope<>review_target_checks.scope",
      ).run(
        check.project_id,
        check.target,
        check.generation,
        check.instance_id,
        check.scope,
        check.checked_at,
        check.issue,
        check.target,
        check.instance_id,
        check.scope,
        check.generation,
        check.project_id,
        check.target,
        check.project_id,
        check.generation,
        check.target,
      );
    },
    async reviewWatchers(projectId) {
      return prepare('SELECT * FROM review_watchers WHERE project_id=? ORDER BY source')
        .all(projectId)
        .map((row) => ({ ...decode(row), active: row.active === 1 })) as unknown as ReviewWatcher[];
    },
    async setReviewWatcher(incoming) {
      if (incoming.source === 'shared' && incoming.state === 'healthy') {
        const registration = prepare('SELECT generation FROM review_dispatches WHERE project_id=?').get(
          incoming.project_id,
        );
        if (registration?.generation !== incoming.generation) return;
      }
      const row = prepare('SELECT * FROM review_watchers WHERE project_id=? AND source=?').get(
        incoming.project_id,
        incoming.source,
      );
      const next = nextReviewWatcher(
        row ? ({ ...decode(row), active: row.active === 1 } as unknown as ReviewWatcher) : null,
        incoming,
      );
      prepare(
        'INSERT INTO review_watchers(project_id,source,instance_id,reviewer_id,authority,state,observed_at,generation,active,conflict_at,issue,operation_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(project_id,source) DO UPDATE SET instance_id=excluded.instance_id,reviewer_id=excluded.reviewer_id,authority=excluded.authority,state=excluded.state,observed_at=excluded.observed_at,generation=excluded.generation,active=excluded.active,conflict_at=excluded.conflict_at,issue=excluded.issue,operation_id=excluded.operation_id',
      ).run(
        next.project_id,
        next.source,
        next.instance_id,
        next.reviewer_id,
        next.authority,
        next.state,
        next.observed_at,
        next.generation,
        Number(next.active),
        next.conflict_at,
        next.issue,
        next.operation_id,
      );
    },
    async pendingReviewCount(projectId) {
      return Number(
        prepare("SELECT count(*) AS count FROM tickets WHERE project_id=? AND status='in_review'").get(
          projectId,
        )!.count,
      );
    },
    async reviewDispatch(projectId) {
      const row = prepare('SELECT * FROM review_dispatches WHERE project_id=?').get(projectId);
      return row ? (decode(row) as unknown as ReviewDispatch) : null;
    },
    async reviewDispatches(limit, afterProjectId) {
      page(limit, 0);
      return prepare(
        `SELECT * FROM review_dispatches${afterProjectId === undefined ? '' : ' WHERE project_id>?'} ORDER BY project_id LIMIT ?`,
      )
        .all(...(afterProjectId === undefined ? [] : [afterProjectId]), limit)
        .map(decode) as unknown as ReviewDispatch[];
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
        prepare('DELETE FROM review_dispatches WHERE project_id=?').run(projectId);
        return;
      }
      ensure(
        typeof target === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(target),
        'INVALID_INPUT',
        'Review target must be a configured alias.',
      );
      prepare(
        'INSERT INTO review_dispatches(project_id,reviewer_id,target,generation,authority,provider,evidence_scope,backlog,after_event_seq) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(project_id) DO UPDATE SET reviewer_id=excluded.reviewer_id,target=excluded.target,generation=excluded.generation,authority=excluded.authority,provider=excluded.provider,evidence_scope=excluded.evidence_scope,backlog=excluded.backlog,after_event_seq=excluded.after_event_seq,heartbeat_at=NULL,issue=NULL WHERE (review_dispatches.reviewer_id,review_dispatches.target,review_dispatches.authority,review_dispatches.provider,review_dispatches.evidence_scope,review_dispatches.backlog,review_dispatches.after_event_seq) IS NOT (excluded.reviewer_id,excluded.target,excluded.authority,excluded.provider,excluded.evidence_scope,excluded.backlog,excluded.after_event_seq)',
      ).run(
        projectId,
        reviewerId,
        target,
        randomUUID(),
        consent.authority,
        consent.provider,
        consent.evidence_scope,
        consent.backlog,
        consent.after_event_seq,
      );
    },
    async executionStatusCounts(projectId, ticketId) {
      return Object.fromEntries(
        prepare(
          'SELECT status,count(*) AS count FROM execution_jobs WHERE project_id=? AND ticket_id=? GROUP BY status',
        )
          .all(projectId, ticketId)
          .map((row) => [String(row.status), Number(row.count)]),
      );
    },
    async lockArtifactReferences() {
      // The caller's BEGIN IMMEDIATE already serializes reference writes and physical reads.
    },
    async artifactPinned(query) {
      const tables = prepare(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('ideas','milestones','research_spikes')",
      )
        .all()
        .map((row) => String(row.name));
      const values: string[] = [];
      const sql = artifactPinSql(
        query,
        (value) => {
          values.push(value);
          return '?';
        },
        tables,
      );
      return (prepare(sql).get(...values) as { pinned: number }).pinned === 1;
    },
    async lockExecutionController() {
      return await this.get('execution_controllers', 'execution');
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
      return (
        prepare(
          `UPDATE execution_jobs SET ${keys.map((key) => `${key}=?`).join(',')} WHERE id=? AND project_id=? AND status=? AND reservation_token IS ? AND locked_until IS ?`,
        ).run(
          ...keys.map((key) => encode(key, next[key])),
          previous.id,
          previous.project_id,
          previous.status,
          previous.reservation_token,
          previous.locked_until,
        ).changes === 1
      );
    },
    async milestoneProgress(projectId, milestoneId) {
      return milestoneProgress(prepare(milestoneProgressSql('?', '?')).get(projectId, milestoneId)!);
    },
    async get<K extends Table>(table: K, id: string) {
      return (await this.find(table, { where: { id } as Query<Tables[K]>['where'], limit: 1 }))[0] ?? null;
    },
    async find<K extends Table>(table: K, query: Query<Tables[K]> = {}) {
      ensure(Object.hasOwn(columns, table), 'INVALID_QUERY', 'Unknown storage table.');
      const values: SQLInputValue[] = [];
      const conditions = Object.entries(query.where ?? {}).map(([key, value]) => {
        const name = field(table, key);
        if (value === null) return `${name} IS NULL`;
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          if ('in' in value) {
            const items = value.in as unknown[];
            if (!items.length) return '0';
            values.push(...items.map((item) => encode(key, item)));
            return `${name} IN (${items.map(() => '?').join(',')})`;
          }
          if ('gt' in value) {
            values.push(encode(key, value.gt));
            return `${name}>?`;
          }
        }
        values.push(encode(key, value));
        return `${name}=?`;
      });
      const order = query.order
        ?.map((item) => `${field(table, String(item.field))} ${item.direction === 'desc' ? 'DESC' : 'ASC'}`)
        .join(',');
      page(query.limit ?? 1000, query.offset ?? 0);
      return prepare(
        `SELECT * FROM "${table}"${conditions.length ? ` WHERE ${conditions.join(' AND ')}` : ''}${order ? ` ORDER BY ${order}` : ''} LIMIT ? OFFSET ?`,
      )
        .all(...values, query.limit ?? 1000, query.offset ?? 0)
        .map(decode) as unknown as Tables[K][];
    },
    async automaticallyAssigned(ticket) {
      const row = prepare(
        `SELECT type,actor_id,json_extract(data,'$.auto_assignee_id') AS assignee
        FROM events WHERE project_id=? AND entity_id=? AND
        (type IN ('work.claimed','ticket.assigned') OR
         (type IN ('ticket.updated','ticket.invalidated') AND json_type(data,'$.assignment_unchanged') IS NOT 'true'))
        ORDER BY seq DESC LIMIT 1`,
      ).get(ticket.project_id, ticket.id);
      return (
        row?.type === 'work.claimed' &&
        row.actor_id === ticket.assignee_id &&
        row.assignee === ticket.assignee_id
      );
    },
    async unansweredQuestions(projectId, ticketId, blocking, limit, offset) {
      page(limit, offset);
      return prepare(
        `SELECT q.* FROM notes q WHERE q.project_id=? AND q.ticket_id=? AND q.kind='question' AND q.blocking=? AND NOT EXISTS(SELECT 1 FROM notes a WHERE a.project_id=q.project_id AND a.ticket_id=q.ticket_id AND a.kind='answer' AND a.answer_to=q.id) ORDER BY q.created_at,q.id LIMIT ? OFFSET ?`,
      )
        .all(projectId, ticketId, Number(blocking), limit, offset)
        .map(decode) as unknown as Note[];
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
      page(limit, offset);
      ensure(['priority_age', 'unblocking'].includes(policy), 'INVALID_QUERY', 'Unknown scheduling policy.');
      const cutoff =
        policy === 'unblocking' ? new Date(Date.parse(now) - 24 * 60 * 60 * 1000).toISOString() : null;
      const order =
        policy === 'unblocking'
          ? `t.priority,CASE WHEN t.created_at<=? THEN 0 ELSE 1 END,CASE WHEN t.created_at<=? THEN 0 ELSE (SELECT count(*) FROM links outgoing JOIN tickets dependent ON dependent.id=outgoing.target_id AND dependent.project_id=t.project_id WHERE outgoing.project_id=t.project_id AND outgoing.source_id=t.id AND outgoing.kind='blocks' AND dependent.status NOT IN ('done','cancelled')) END DESC,t.created_at,t.id`
          : 't.priority,t.created_at,t.id';
      return prepare(
        `SELECT t.* FROM tickets t WHERE t.project_id=? AND t.work_kind='delivery' AND t.status IN ('ready','in_progress') AND (t.assignee_id IS NULL OR t.assignee_id=?) AND NOT EXISTS(SELECT 1 FROM json_each(t.capabilities) c WHERE c.value NOT IN (SELECT value FROM json_each(?))) AND NOT EXISTS(SELECT 1 FROM json_each(?) l WHERE l.value NOT IN (SELECT value FROM json_each(t.labels))) AND NOT EXISTS(SELECT 1 FROM claims c WHERE c.ticket_id=t.id AND c.expires_at>?) AND NOT EXISTS(SELECT 1 FROM links l JOIN tickets p ON p.id=l.source_id WHERE l.project_id=t.project_id AND l.target_id=t.id AND l.kind='blocks' AND p.status<>'done') AND NOT EXISTS(SELECT 1 FROM notes q WHERE q.project_id=t.project_id AND q.ticket_id=t.id AND q.kind='question' AND q.blocking=1 AND NOT EXISTS(SELECT 1 FROM notes a WHERE a.project_id=q.project_id AND a.ticket_id=q.ticket_id AND a.answer_to=q.id AND a.kind='answer')) ORDER BY ${order} LIMIT ? OFFSET ?`,
      )
        .all(
          projectId,
          actorId,
          JSON.stringify(capabilities),
          JSON.stringify(labels),
          now,
          ...(cutoff === null ? [] : [cutoff, cutoff]),
          limit,
          offset,
        )
        .map(decode) as unknown as Tables['tickets'][];
    },
    async put<K extends Table>(table: K, value: Tables[K]) {
      ensure(Object.hasOwn(columns, table), 'INVALID_QUERY', 'Unknown storage table.');
      const record = value as unknown as Record<string, unknown>;
      const keys = columns[table].filter(
        (key) => !['work_kind', 'spike_ids', 'github_enabled'].includes(key) || record[key] !== undefined,
      );
      ensure(
        typeof record.id === 'string' && record.id.length > 0,
        'INVALID_REFERENCE',
        'A record ID is required.',
      );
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
          : ` ON CONFLICT(id) DO UPDATE SET ${keys
              .filter((key) => key !== 'id')
              .map((key) => `${field(table, key)}=excluded.${field(table, key)}`)
              .join(',')}`;
      prepare(
        `INSERT INTO "${table}" (${keys.map((key) => field(table, key)).join(',')}) VALUES (${keys.map(() => '?').join(',')})${conflict}`,
      ).run(...keys.map((key) => encode(key, record[key])));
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
      ensure(table !== 'github_evidence', 'IMMUTABLE_EVIDENCE', 'GitHub evidence records are immutable.');
      ensure(
        table !== 'outbound_deliveries',
        'IMMUTABLE_DELIVERY',
        'Outbound delivery records are immutable.',
      );
      prepare(`DELETE FROM "${table}" WHERE id=?`).run(id);
    },
  };
}

type Shared = { path: string; key: string; writer: DatabaseSync; tail: Promise<void>; users: number };
const snapshotConnections = new WeakMap<Reader, { shared: Shared; db: DatabaseSync }>();
const sharedFiles = new Map<string, Shared>();
const activeWriter = new AsyncLocalStorage<{ shared: Shared; active: boolean }>();
function acquire(filename: string): Shared {
  ensure(
    filename.trim().length > 0 && filename !== ':memory:',
    'INVALID_CONFIG',
    'SQLite requires a nonempty persistent file path for isolated readers.',
  );
  const absolute = resolve(filename);
  mkdirSync(dirname(absolute), { recursive: true, mode: 0o700 });
  const path = existsSync(absolute)
    ? realpathSync(absolute)
    : join(realpathSync(dirname(absolute)), basename(absolute));
  const key = process.platform === 'win32' ? path.toLowerCase() : path;
  const existing = sharedFiles.get(key);
  if (existing) return existing;
  try {
    closeSync(openSync(path, 'wx', 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const writer = new DatabaseSync(path);
  try {
    writer.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=0;');
  } catch (error) {
    writer.close();
    throw error;
  }
  const shared = { path, key, writer, tail: Promise.resolve(), users: 0 };
  sharedFiles.set(key, shared);
  return shared;
}
function write<T>(shared: Shared, work: (db: DatabaseSync) => Promise<T>): Promise<T> {
  const current = activeWriter.getStore();
  ensure(
    current?.shared !== shared || !current.active,
    'NESTED_TRANSACTION',
    'Use the supplied transaction for writes; index documents after the transaction commits.',
  );
  const context = { shared, active: true };
  const endLock = startTiming('lock_ms');
  const task = shared.tail
    .then(() =>
      activeWriter.run(context, async () => {
        const deadline = Date.now() + 5000;
        try {
          for (;;) {
            try {
              shared.writer.exec('BEGIN IMMEDIATE');
              break;
            } catch (error) {
              if ((error as { errcode?: number }).errcode !== 5 || Date.now() >= deadline) throw error;
              await delay(10);
            }
          }
        } finally {
          endLock?.();
        }
        try {
          const result = await work(shared.writer);
          shared.writer.exec('COMMIT');
          return result;
        } catch (error) {
          shared.writer.exec('ROLLBACK');
          return translate(error);
        }
      }),
    )
    .finally(() => {
      context.active = false;
    });
  shared.tail = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}
class Handle {
  readonly db: DatabaseSync;
  private closed = false;
  private closing?: Promise<void>;
  readonly snapshots = new Set<Promise<unknown>>();
  constructor(readonly shared: Shared) {
    shared.users++;
    this.db = new DatabaseSync(shared.path, { readOnly: true });
  }
  open() {
    ensure(!this.closed, 'STORAGE_CLOSED', 'SQLite adapter is closed.');
  }
  close(): Promise<void> {
    return (this.closing ??= (async () => {
      this.closed = true;
      await Promise.allSettled([...this.snapshots]);
      await this.shared.tail;
      this.db.close();
      if (--this.shared.users === 0) {
        this.shared.writer.close();
        sharedFiles.delete(this.shared.key);
      }
    })());
  }
}
class SqliteStorage extends Handle implements StorageAdapter {
  reviewProgress(projectId: string, ticketId: string) {
    this.open();
    return repository(this.db).reviewProgress!(projectId, ticketId);
  }
  observeReviewProgress(observation: ReviewProgressObservation) {
    return this.transaction(observation.project_id, (tx) => persistReviewProgress(tx, observation));
  }
  reviewTargets(reviewerId?: string | null, target?: string | null, now?: number, projectId?: string) {
    this.open();
    return repository(this.db).reviewTargets!(reviewerId, target, now, projectId);
  }
  reviewTargetChecks(projectId: string, targets?: string[]) {
    this.open();
    return repository(this.db).reviewTargetChecks!(projectId, targets);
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
    this.open();
    return repository(this.db).reviewWatchers!(projectId);
  }
  observeReviewWatcher(observation: ReviewWatcherObservation) {
    return this.transaction(observation.project_id, async (tx) => tx.setReviewWatcher!(observation));
  }
  pendingReviewCount(projectId: string) {
    this.open();
    return repository(this.db).pendingReviewCount!(projectId);
  }
  reviewDispatch(projectId: string) {
    this.open();
    return repository(this.db).reviewDispatch!(projectId);
  }
  reviewDispatches(limit: number, afterProjectId?: string) {
    this.open();
    return repository(this.db).reviewDispatches!(limit, afterProjectId);
  }
  async heartbeatReviewDispatch(
    projectId: string,
    generation: string,
    heartbeatAt: string,
    issue: string | null,
  ) {
    this.open();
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
    return write(
      this.shared,
      async (db) =>
        db
          .prepare('UPDATE review_dispatches SET heartbeat_at=?,issue=? WHERE project_id=? AND generation=?')
          .run(heartbeatAt, issue, projectId, generation).changes === 1,
    );
  }
  executionStatusCounts(projectId: string, ticketId: string) {
    this.open();
    return repository(this.db).executionStatusCounts!(projectId, ticketId);
  }
  readonly researchSpikes = true as const;
  readonly ideaIntake = true as const;
  readonly milestones = true as const;
  milestoneProgress(projectId: string, milestoneId: string) {
    this.open();
    return repository(this.db).milestoneProgress!(projectId, milestoneId);
  }
  readonly artifactRetention = true as const;
  readonly wakeDecisions = true;
  readonly executionRuns = true as const;
  readonly branchDispatches = true as const;
  get executionLaunchStorage() {
    return Object.freeze({ adapter: 'sqlite' as const, filename: this.shared.path });
  }
  readonly schedulingPolicies = Object.freeze(['priority_age', 'unblocking'] as const);
  get<K extends Table>(table: K, id: string) {
    this.open();
    return repository(this.db).get(table, id);
  }
  find<K extends Table>(table: K, query?: Query<Tables[K]>) {
    this.open();
    return repository(this.db).find(table, query);
  }
  unansweredQuestions(projectId: string, ticketId: string, blocking: boolean, limit: number, offset: number) {
    this.open();
    return repository(this.db).unansweredQuestions(projectId, ticketId, blocking, limit, offset);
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
    this.open();
    return repository(this.db).workCandidates(
      projectId,
      actorId,
      capabilities,
      labels,
      now,
      limit,
      offset,
      policy,
    );
  }
  transaction<T>(_scope: string, work: (tx: Transaction) => Promise<T>): Promise<T> {
    this.open();
    return write(this.shared, (db) => work(repository(db)));
  }
  readSnapshot<T>(work: (reader: Reader) => Promise<T>): Promise<T> {
    this.open();
    const reading = (async () => {
      const db = new DatabaseSync(this.shared.path, { readOnly: true });
      try {
        db.exec('BEGIN');
        db.prepare('SELECT name FROM sqlite_schema LIMIT 1').get();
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
        } = repository(db);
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
        snapshotConnections.set(reader, { shared: this.shared, db });
        let result: T;
        try {
          result = await work(reader);
        } finally {
          snapshotConnections.delete(reader);
        }
        db.exec('COMMIT');
        return result;
      } finally {
        db.close();
      }
    })();
    this.snapshots.add(reading);
    void reading.then(
      () => this.snapshots.delete(reading),
      () => this.snapshots.delete(reading),
    );
    return reading;
  }
  async migrate(mode: 'controlled' | 'startup' = 'controlled') {
    this.open();
    const migrations = await readSqliteMigrations(fileURLToPath(new URL('../cli.js', import.meta.url)));
    await write(this.shared, async (db) => {
      migrateSqlite(db, migrations, mode);
    });
  }
  async leaseJobs(limit: number, leaseMs: number): Promise<Job[]> {
    this.open();
    page(limit, 0);
    ensure(
      Number.isSafeInteger(leaseMs) && leaseMs > 0,
      'INVALID_QUERY',
      'Job lease duration must be positive.',
    );
    return write(this.shared, async (db) => {
      const now = new Date().toISOString();
      const until = new Date(Date.now() + leaseMs).toISOString();
      const token = randomUUID();
      const jobs = db
        .prepare(
          'SELECT * FROM jobs WHERE available_at<=? AND attempts<? AND (locked_until IS NULL OR locked_until<?) ORDER BY available_at,id LIMIT ?',
        )
        .all(now, MAX_INDEX_JOB_ATTEMPTS, now, limit)
        .map(decode) as unknown as Job[];
      const update = db.prepare('UPDATE jobs SET locked_until=?,lock_token=? WHERE id=?');
      for (const job of jobs) {
        update.run(until, token, job.id);
        job.locked_until = until;
        job.lock_token = token;
      }
      return jobs;
    });
  }
  async finishJob(job: Job, error?: string) {
    this.open();
    await write(this.shared, async (db) => {
      if (error === undefined)
        db.prepare('DELETE FROM jobs WHERE id=? AND lock_token=? AND revision=?').run(
          job.id,
          job.lock_token,
          job.revision,
        );
      else
        db.prepare(
          'UPDATE jobs SET attempts=attempts+1,available_at=?,locked_until=NULL,lock_token=NULL,last_error=? WHERE id=? AND lock_token=? AND revision=?',
        ).run(
          new Date(Date.now() + Math.min(3600, 2 ** Math.min(job.attempts + 1, 12)) * 1000).toISOString(),
          error.slice(0, 500),
          job.id,
          job.lock_token,
          job.revision,
        );
    });
  }
  async leaseDeliveries(
    targetFingerprint: string,
    limit: number,
    leaseMs: number,
  ): Promise<OutboundDelivery[]> {
    this.open();
    ensure(
      Number.isSafeInteger(limit) &&
        limit >= 1 &&
        limit <= 100 &&
        Number.isSafeInteger(leaseMs) &&
        leaseMs >= 1 &&
        leaseMs <= 3_600_000,
      'INVALID_INPUT',
      'Delivery leases require a limit of 1–100 and duration of 1–3600000 milliseconds.',
    );
    return write(this.shared, async (db) => {
      const now = new Date().toISOString();
      const until = new Date(Date.now() + leaseMs).toISOString();
      const deliveries = db
        .prepare(
          'SELECT * FROM outbound_deliveries WHERE target_fingerprint=? AND sent_at IS NULL AND next_attempt_at<=? AND (locked_until IS NULL OR locked_until<=?) ORDER BY next_attempt_at,id LIMIT ?',
        )
        .all(targetFingerprint, now, now, limit)
        .map(decode) as unknown as OutboundDelivery[];
      const update = db.prepare(
        'UPDATE outbound_deliveries SET locked_until=?,lock_token=?,attempt_count=MIN(attempt_count+1,2147483647) WHERE id=?',
      );
      for (const delivery of deliveries) {
        delivery.locked_until = until;
        delivery.lock_token = randomUUID();
        update.run(until, delivery.lock_token, delivery.id);
        delivery.attempt_count = Math.min(delivery.attempt_count + 1, 2147483647);
      }
      return deliveries;
    });
  }
  async pruneReceipts(before: string) {
    this.open();
    return write(this.shared, async (db) =>
      Number(db.prepare('DELETE FROM receipts WHERE created_at<?').run(before).changes),
    );
  }
  async finishDelivery(
    delivery: OutboundDelivery,
    outcome: { sent_at: string } | { next_attempt_at: string; error_code: string },
  ) {
    this.open();
    if (!delivery.lock_token) return;
    if ('error_code' in outcome)
      ensure(
        /^[A-Z][A-Z0-9_]{0,79}$/.test(outcome.error_code),
        'INVALID_QUERY',
        'Delivery failures require a code without response content.',
      );
    await write(this.shared, async (db) => {
      if ('sent_at' in outcome)
        db.prepare(
          'UPDATE outbound_deliveries SET sent_at=?,locked_until=NULL,lock_token=NULL,last_error=NULL WHERE id=? AND lock_token=? AND sent_at IS NULL',
        ).run(outcome.sent_at, delivery.id, delivery.lock_token);
      else
        db.prepare(
          'UPDATE outbound_deliveries SET next_attempt_at=?,last_error=?,locked_until=NULL,lock_token=NULL WHERE id=? AND lock_token=? AND sent_at IS NULL',
        ).run(outcome.next_attempt_at, outcome.error_code, delivery.id, delivery.lock_token);
    });
  }
  async deliveryMetrics() {
    this.open();
    const row = this.db
      .prepare(
        'SELECT count(*) FILTER(WHERE sent_at IS NULL) webhook_pending,count(*) FILTER(WHERE sent_at IS NULL AND last_error IS NOT NULL) webhook_failed,total(attempt_count) webhook_attempts FROM outbound_deliveries',
      )
      .get()!;
    return {
      webhook_pending: Number(row.webhook_pending),
      webhook_failed: Number(row.webhook_failed),
      webhook_attempts: Math.min(Number.MAX_SAFE_INTEGER, Number(row.webhook_attempts)),
    };
  }
  async metrics() {
    this.open();
    const now = new Date().toISOString();
    const row = this.db
      .prepare(
        `SELECT (SELECT count(*) FROM claims WHERE expires_at>?) active_claims,(SELECT count(*) FROM claims WHERE expires_at<=?) expired_claims,(SELECT count(*) FROM tickets WHERE status='in_review') review_backlog,(SELECT count(*) FROM jobs WHERE attempts<?) indexing_pending,(SELECT coalesce(max(0,(julianday(?) - julianday(min(available_at)))*86400),0) FROM jobs WHERE attempts<?) indexing_lag_seconds,(SELECT count(*) FROM jobs WHERE attempts>=?) indexing_failed`,
      )
      .get(now, now, MAX_INDEX_JOB_ATTEMPTS, now, MAX_INDEX_JOB_ATTEMPTS, MAX_INDEX_JOB_ATTEMPTS)!;
    return row as unknown as Awaited<ReturnType<StorageAdapter['metrics']>>;
  }
  async health() {
    this.open();
    this.db.prepare('SELECT 1 FROM schema_migrations LIMIT 1').get();
  }
}
const rankedText =
  'SELECT d.id,d.kind,d.revision,-bm25(search_fts,2.0,1.0) score FROM search_fts JOIN search_documents d ON d.rowid=search_fts.rowid WHERE search_fts MATCH ? AND d.project_id=? AND d.archived=0 ORDER BY bm25(search_fts,2.0,1.0),d.id';
const textMatch = (query: string) =>
  (query.match(/[\p{L}\p{N}_]+/gu) ?? []).map((word) => `"${word}"`).join(' AND ');
class SqliteSearch extends Handle implements SearchAdapter {
  readonly capabilities = Object.freeze({ semantic: false, pagination: true as const });
  async configure(_profile: EmbeddingProfile) {
    this.open();
  }
  async indexText(document: SearchDocument) {
    this.open();
    ensure(
      typeof document.id === 'string' && document.id.length > 0,
      'INVALID_REFERENCE',
      'A document ID is required.',
    );
    await write(this.shared, async (db) => {
      db.prepare(
        'INSERT INTO search_documents(id,project_id,kind,revision,title,text,archived) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,title=excluded.title,text=excluded.text,archived=excluded.archived WHERE search_documents.revision<=excluded.revision',
      ).run(
        document.id,
        document.project_id,
        document.kind,
        document.revision,
        document.title,
        document.text,
        Number(document.archived),
      );
    });
  }
  async indexVector(
    _document: SearchDocument,
    _profile: EmbeddingProfile,
    _vector: number[],
    _inputHash?: string,
  ): Promise<void> {
    throw new DomainError('UNSUPPORTED_SEARCH', 'SQLite provides full-text search only.');
  }
  async search(
    projectId: string,
    query: string,
    limit: number,
    _semantic?: Parameters<SearchAdapter['search']>[3],
    offset = 0,
  ): Promise<SearchHit[]> {
    this.open();
    page(limit, offset);
    const match = textMatch(query);
    if (!match) return [];
    return this.db
      .prepare(rankedText + ' LIMIT ? OFFSET ?')
      .all(match, projectId, limit, offset) as unknown as SearchHit[];
  }
  rankedPages(reader: Reader, projectId: string, query: string) {
    this.open();
    const snapshot = snapshotConnections.get(reader);
    if (snapshot?.shared !== this.shared) return undefined;
    return this.cursorPages(snapshot.db, projectId, query);
  }
  private async *cursorPages(db: DatabaseSync, projectId: string, query: string) {
    const match = textMatch(query);
    if (!match) return;
    let hits: SearchHit[] = [];
    for (const row of db.prepare(rankedText).iterate(match, projectId)) {
      hits.push(row as unknown as SearchHit);
      if (hits.length === 100) {
        yield hits;
        hits = [];
      }
    }
    if (hits.length) yield hits;
  }
  async coverage(projectId: string, _profile?: EmbeddingProfile) {
    this.open();
    const row = this.db
      .prepare('SELECT count(*) documents FROM search_documents WHERE project_id=? AND archived=0')
      .get(projectId)!;
    return { documents: Number(row.documents), embedded: 0, observed_at: new Date().toISOString() };
  }
  async health() {
    this.open();
    this.db.prepare('SELECT 1 FROM search_documents LIMIT 1').get();
  }
}

export function createSqliteAdapters(filename = '.local/ticketing.sqlite'): {
  storage: StorageAdapter;
  search: SearchAdapter;
} {
  const shared = acquire(filename);
  return { storage: new SqliteStorage(shared), search: new SqliteSearch(shared) };
}
