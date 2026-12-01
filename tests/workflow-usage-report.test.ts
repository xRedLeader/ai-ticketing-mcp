import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { it } from 'node:test';
import { readUsageAccounting, UsageBudget } from '../src/usage-budget.js';
import { attributeWorkflowUsage } from '../src/workflow-usage-report.js';

it('joins exact independent acceptance and counts retries, missing usage, duplicates and superseded revision attempts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-attribution-'));
  const ledgerPath = join(dir, 'usage.sqlite');
  const snapshot = join(dir, 'tickets.sqlite');
  const ledger = new UsageBudget(ledgerPath);
  const db = new DatabaseSync(snapshot);
  try {
    db.exec(`
      CREATE TABLE projects (id TEXT, policy TEXT);
      CREATE TABLE tickets (id TEXT, project_id TEXT, requirements_revision INTEGER, created_at TEXT,
        approved_submission_id TEXT, status TEXT);
      CREATE TABLE submissions (id TEXT, project_id TEXT, ticket_id TEXT, requirements_revision INTEGER, actor_id TEXT,
        created_at TEXT DEFAULT '2026-01-01T00:00:00Z');
      CREATE TABLE reviews (id TEXT, project_id TEXT, ticket_id TEXT, submission_id TEXT, actor_id TEXT,
        decision TEXT, created_at TEXT);
      INSERT INTO projects VALUES ('private-project','independent');
      INSERT INTO tickets VALUES ('private-ticket','private-project',2,'2026-01-01T00:00:00Z','s2','done');
      INSERT INTO submissions (id, project_id, ticket_id, requirements_revision, actor_id)
        VALUES ('s0','private-project','private-ticket',1,'worker'),
        ('s1','private-project','private-ticket',2,'worker'), ('s2','private-project','private-ticket',2,'worker');
    `);
    const revision = (requirements_revision = 2) => ({ ticket_id: 'private-ticket', requirements_revision });
    ledger.createRun({
      run_id: 'run',
      project_id: 'private-project',
      work: [revision(1), revision()],
      limits: { max_provider_tokens: 10_000 },
    });
    const record = (
      attempt_id: string,
      n: number,
      outcome: 'succeeded' | 'failed',
      usage?: number,
      retry_of?: string,
      review_id?: string,
      run_id = 'run',
    ) => {
      const admission = ledger.admit(run_id, {
        ...revision(n),
        attempt_id,
        retry_of,
        actor_id: review_id ? 'reviewer' : 'worker',
        role: review_id ? 'reviewer' : 'worker',
        provider: 'provider',
        model: 'model',
        allowance: { provider_tokens: 2_000, runtime_ms: 60_000, cost_usd_micros: null },
      });
      assert.equal(admission.admitted, true);
      ledger.settle(run_id, attempt_id, {
        outcome,
        runtime_ms: 5,
        review_id,
        ...(usage === undefined
          ? {}
          : { usage_source: 'recorded', usage: { input_tokens: usage, output_tokens: 4 } }),
      });
    };
    record('old', 1, 'succeeded', 1000);
    record('first', 2, 'failed', 12, undefined, 'changes');
    record('retry', 2, 'succeeded', undefined, 'first', 'approval');
    const review = db.prepare(
      "INSERT INTO reviews VALUES (?, 'private-project', 'private-ticket', ?, 'reviewer', ?, ?)",
    );
    const end = new Date(Date.now() + 1000).toISOString();
    review.run('changes', 's1', 'request_changes', end);
    review.run('obsolete', 's0', 'approve', end);
    review.run('approval', 's2', 'approve', end);
    const input = [ledgerPath, ledgerPath].flatMap(readUsageAccounting);
    const result = attributeWorkflowUsage(snapshot, input);
    assert.deepEqual(result, attributeWorkflowUsage(snapshot, input));
    assert.equal(result.coverage.duplicate_records, 3);
    assert.equal(result.coverage.superseded_attempts, 1);
    assert.equal(result.coverage.exact_result_links, 2);
    assert.equal(result.outcomes.length, 1);
    const proof = result.outcomes[0]!;
    assert.equal(proof.requirements_revision, 2);
    assert.equal(proof.failed_attempts, 1);
    assert.equal(proof.retries, 1);
    assert.equal(proof.resubmissions, 1);
    assert.ok(proof.elapsed_ms! >= 1000);
    assert.deepEqual(proof.provider_tokens, {
      input_known: 12,
      output_known: 4,
      input_unknown_attempts: 1,
      output_unknown_attempts: 1,
      total: null,
    });
    assert.doesNotMatch(JSON.stringify(result), /private-project|private-ticket/);
    ledger.createRun({
      run_id: 'other-run',
      project_id: 'private-project',
      work: [revision()],
      limits: { max_provider_tokens: 10_000 },
    });
    record('first', 2, 'succeeded', 20, undefined, undefined, 'other-run');
    const acrossRuns = attributeWorkflowUsage(snapshot, readUsageAccounting(ledgerPath));
    assert.equal(acrossRuns.coverage.ambiguous_attempts, 0);
    assert.equal(acrossRuns.coverage.revision_matches, 3);
    assert.equal(acrossRuns.outcomes[0]?.provider_tokens.input_known, 32);
    db.exec("UPDATE tickets SET approved_submission_id = 's0'");
    assert.equal(attributeWorkflowUsage(snapshot, input).outcomes.length, 0);
  } finally {
    db.close();
    ledger.close();
    await rm(dir, { recursive: true, force: true });
  }
});
