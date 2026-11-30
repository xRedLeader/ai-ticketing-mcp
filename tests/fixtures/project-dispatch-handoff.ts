import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createReviewHost } from '../../examples/review-dispatch-host.mjs';
import { createApplication } from '../../src/application.js';
import { createMcpServer } from '../../src/mcp.js';
import { createRuntime } from '../../src/runtime.js';
import { fixture, type ContractAdapters } from '../../src/testing/contracts.js';
import { explicitReviewRoute } from './review-route.js';

export async function verifyProjectDispatchHandoff(
  t: TestContext,
  setup: (dir: string) => {
    adapters: ContractAdapters;
    hostStorage: { storageAdapter: 'sqlite' | 'postgres'; sqlite?: string };
  },
) {
  const dir = await mkdtemp(join(tmpdir(), 'review-registration-'));
  const { adapters, hostStorage } = setup(dir);
  await adapters.storage.migrate();
  const f = await fixture(adapters);
  const client = new Client({ name: 'coordinator', version: '1' });
  const server = createMcpServer(
    f.app,
    {
      actorId: f.admin.id,
      scopes: new Set(['ticketing:read', 'ticketing:write']),
    },
    'full',
  );
  t.after(async () => {
    await Promise.all([client.close(), server.close()]);
    await Promise.all([adapters.storage.close(), adapters.search.close()]);
    await rm(dir, { recursive: true, force: true });
  });
  const [front, back] = InMemoryTransport.createLinkedPair();
  await server.connect(back);
  await client.connect(front);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, JSON.stringify(result.content));
    return result.structuredContent!.data as Record<string, any>;
  };
  const mutation = (name: string, args: Record<string, unknown>) =>
    call(name, { ...args, idempotency_key: randomUUID() });
  const catalog = await client.listTools();
  assert.ok(catalog.tools.some((tool) => tool.name === 'project_dispatcher_register'));
  const { id: project_id } = await mutation(
    'project_create',
    await explicitReviewRoute(call, {
      key: 'PILOT',
      name: 'Review pilot',
      reviewer_actor_id: f.other.id,
      review_dispatch: 'automatic',
      dispatch_target: 'astra',
    }),
  );
  const enrolled = await call('project_get', { project_id });
  assert.equal(enrolled.review_dispatch.mode, 'automatic');
  assert.equal(enrolled.review_dispatch.heartbeat_at, null);
  const {
    tickets: [ticket],
  } = await mutation('tickets_create', {
    project_id,
    tickets: [
      {
        title: 'Verify delivery',
        description: 'Check the recorded result.',
        criteria: ['Recorded count is seven.'],
        status: 'ready',
      },
    ],
  });
  const claim = await mutation('work_claim', { project_id, ticket_id: ticket.id, include_context: false });
  const detail = await call('ticket_get', { project_id, ticket_id: ticket.id });
  const { submission, ticket: submitted } = await mutation('ticket_submit', {
    project_id,
    ticket_id: ticket.id,
    expected_revision: detail.ticket.revision,
    claim_token: claim.claim.token,
    summary: 'Count verified.',
    evidence: [
      {
        criterion_id: detail.criteria[0].id,
        result: 'pass',
        summary: 'Seven deliveries.',
        references: ['.review-evidence/count.txt'],
      },
    ],
  });
  for (const generation of [undefined, randomUUID()]) {
    const stale = createApplication({
      ...adapters,
      bindingReviewProjectId: project_id,
      bindingReviewGeneration: generation,
    });
    for (const decision of ['approve', 'request_changes'])
      await assert.rejects(
        stale.execute(f.other.id, 'ticket_review', {
          project_id,
          ticket_id: ticket.id,
          expected_revision: submitted.revision,
          submission_id: submission.id,
          automatic: true,
          decision,
          feedback: 'Stale dispatcher',
          idempotency_key: randomUUID(),
        }),
        { code: 'FORBIDDEN' },
      );
  }
  const workspaceRoot = join(dir, 'projects');
  const evidence = join(workspaceRoot, 'PILOT', '.review-evidence');
  await mkdir(evidence, { recursive: true });
  await writeFile(join(evidence, 'count.txt'), 'Verified deliveries: 7');
  const config = {
    ...hostStorage,
    ledger: join(dir, 'ledger.sqlite'),
    runtime: fileURLToPath(new URL('../../src/runtime.ts', import.meta.url)),
    targets: { astra: { workspaceRoot, reviewerId: f.other.id } },
    codexPath: process.execPath,
    reviewModel: 'fixture-model',
  };
  let launches = 0;
  const dependencies = {
    createRuntime,
    report: () => {},
    async invokeCodex(_bin: string, args: string[], _cwd: string, input?: string) {
      if (args.includes('login')) return { stdout: 'Logged in using ChatGPT', stderr: '' };
      launches++;
      assert.match(input!, /Verified deliveries: 7/);
      assert.ok(input!.includes(submission.id));
      const response = {
        name: 'ticket_review',
        arguments: { decision: 'approve', feedback: 'The receipt records seven deliveries.' },
      };
      return {
        stdout: [
          { type: 'turn.started' },
          { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(response) } },
          { type: 'turn.completed' },
        ]
          .map((event) => JSON.stringify(event))
          .join('\n'),
        stderr: '',
      };
    },
  };
  for (let start = 0; start < 2; start++) {
    const host = await createReviewHost(config, dependencies);
    try {
      assert.deepEqual(await host.runOnce(), { projects: 1, issues: 0 });
    } finally {
      await host.close();
    }
  }
  const reviewed = await call('ticket_get', { project_id, ticket_id: ticket.id });
  assert.equal(reviewed.ticket.status, 'done');
  const { items } = await call('ticket_history', { project_id, ticket_id: ticket.id, kind: 'reviews' });
  assert.equal(items.length, 1);
  assert.equal(items[0].actor_id, f.other.id);
  assert.equal(items[0].submission_id, submission.id);
  assert.equal(items[0].decision, 'approve');
  assert.equal(launches, 1);
  const { review_dispatch } = await call('project_get', { project_id });
  assert.equal(review_dispatch.issue, null);
  assert.ok(review_dispatch.heartbeat_at);
  assert.equal(review_dispatch.stale, false);
}
