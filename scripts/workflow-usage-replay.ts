import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { parseArgs } from 'node:util';
import { revalidateAttempt } from './real-client-revalidation.js';
import { parseCodexInvocation } from './real-client-observation.js';
import { attributeWorkflowUsage, type WorkflowAttempt } from '../src/workflow-usage-report.js';

const { values } = parseArgs({
  options: { input: { type: 'string' }, output: { type: 'string' }, rollup: { type: 'string' } },
});
assert.ok(
  values.input && values.output,
  'Use --input REAL_CLIENT_REPORT --output NEW_FILE [--rollup PROFILE_ROLLUP].',
);
const report = JSON.parse(await readFile(values.input, 'utf8'));
const contract = JSON.parse(
  await readFile(new URL('./fixtures/protocol-workflows.json', import.meta.url), 'utf8'),
);
const refs = values.rollup ? JSON.parse(await readFile(values.rollup, 'utf8')).revisions : undefined;
const results = [];
for (const workflow of report.workflows) {
  const frozen = contract.workflows.find((item: { id: string }) => item.id === workflow.id);
  assert.ok(frozen, 'Unknown benchmark workflow.');
  for (const attempt of workflow.attempts) {
    const proof = await revalidateAttempt(attempt, frozen, contract);
    const target = proof.target;
    if (!target) {
      results.push({ matched: false, independently_accepted: false, artifact_error: true });
      continue;
    }
    const db = resolve(attempt.artifact_directory, 'fixture.sqlite');
    const observations: WorkflowAttempt[] = [];
    let unknown_invocations = 0;
    for (const invocation of attempt.invocations) {
      assert.ok(invocation.role === 'worker' || invocation.role === 'reviewer', 'Unexpected model role.');
      const actor_id = invocation.role === 'worker' ? target.worker_id : target.reviewer_id;
      const attempt_id = invocation.role;
      const admitted_at = Date.parse(attempt.started_at);
      const base = {
        project_id: target.project_id,
        ticket_id: target.ticket_id,
        requirements_revision: target.requirements_revision,
        run_id: attempt.id,
        actor_id,
        attempt_id,
        admitted_at,
      };
      // The archive does not attribute individual model invocations across a requirement change.
      if (frozen.change || frozen.blocking) {
        unknown_invocations++;
        continue;
      }
      try {
        const raw = await readFile(join(attempt.artifact_directory, invocation.role + '.jsonl'), 'utf8');
        const fixture = JSON.parse(
          await readFile(join(attempt.artifact_directory, invocation.role + '-fixture.json'), 'utf8'),
        );
        assert.equal(fixture.projectId, target.project_id);
        assert.equal(fixture.ticketId, target.ticket_id);
        assert.equal(fixture.actorId, actor_id);
        assert.equal(resolve(fixture.database), db);
        const parsed = parseCodexInvocation(raw, invocation.exit_code ?? null);
        assert.deepEqual(parsed.usage, invocation.usage);
        const receipt = parsed.calls.findLast(
          (call) =>
            call.envelope?.ok &&
            call.tool === (invocation.role === 'worker' ? 'ticket_submit' : 'ticket_review'),
        );
        observations.push({
          ...base,
          settlement: {
            outcome: invocation.success ? 'succeeded' : 'failed',
            usage: parsed.usage,
            ...(invocation.role === 'worker' && receipt?.envelope?.data?.submission?.id
              ? { submission_id: receipt.envelope.data.submission.id }
              : {}),
            ...(invocation.role === 'reviewer' && receipt?.envelope?.data?.review?.id
              ? { review_id: receipt.envelope.data.review.id }
              : {}),
          },
        });
      } catch {
        unknown_invocations++;
        observations.push({ ...base, settlement: null });
      }
    }
    const usage = attributeWorkflowUsage(db, observations, refs);
    results.push({
      matched: true,
      independently_accepted:
        proof.effective_status === 'completed' && !!proof.proofs.authoritative_state?.independent_review,
      unknown_invocations,
      maintenance: proof.proofs.maintenance?.rpc_round_trips ?? null,
      usage,
    });
  }
}
await writeFile(
  values.output,
  JSON.stringify({ v: 1, provider_invocations_added: 0, results }, null, 2) + '\n',
  { flag: 'wx', mode: 0o600 },
);
