import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { it } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createSqliteAdapters } from '../src/adapters/sqlite.js';
import { createMcpServer } from '../src/mcp.js';
import { createRuntime } from '../src/runtime.js';
import { profileOperations } from '../src/profiles.js';
import { fixture } from '../src/testing/contracts.js';
import { explicitReviewRoute } from './fixtures/review-route.js';
// @ts-expect-error shared supervisor runs directly on Node.
import { createReviewHost } from '../examples/review-dispatch-host.mjs';

it('one provisioned host onboards two fresh MCP projects and leaves a third manual without provider preflight sends', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'readiness-host-'));
  const sqlite = join(directory, 'tickets.sqlite');
  const workspaceRoot = join(directory, 'workspaces');
  await mkdir(workspaceRoot);
  const adapters = createSqliteAdapters(sqlite);
  await adapters.storage.migrate();
  const first = await fixture(adapters),
    second = await fixture(adapters),
    manual = await fixture(adapters);
  const projects = [first, second, manual];
  const clients: Client[] = [];
  const servers: ReturnType<typeof createMcpServer>[] = [];
  let host: any;
  t.after(async () => {
    for (const client of clients) await client.close();
    for (const server of servers) await server.close();
    if (host) await host.close();
    await adapters.search.close();
    await adapters.storage.close();
    assert.equal(dirname(directory), resolve(tmpdir()));
    await rm(directory, { recursive: true, force: true });
  });
  for (const f of projects) {
    await f.call(f.admin.id, 'member_set', { actor_id: f.worker.id, role: 'admin' });
    await f.call(f.admin.id, 'member_set', { actor_id: first.other.id, role: 'verifier' });
    await f.call(f.admin.id, 'project_update', {
      expected_revision: f.project.revision,
      reviewer_actor_id: first.other.id,
    });
    const server = createMcpServer(
      f.app,
      { actorId: f.worker.id, scopes: new Set(['ticketing:read', 'ticketing:write']) },
      'full',
    );
    const client = new Client({ name: 'readiness-coordinator', version: '1' });
    const [front, back] = InMemoryTransport.createLinkedPair();
    await server.connect(back);
    await client.connect(front);
    clients.push(client);
    servers.push(server);
  }
  const call = async (index: number, name: string, args: any = {}) => {
    const result = await clients[index]!.callTool({
      name,
      arguments: { project_id: projects[index]!.project.id, ...args },
    });
    assert.ok(!result.isError, JSON.stringify(result.content));
    return (result.structuredContent as { data: any }).data;
  };
  assert.ok(!profileOperations.worker.includes('project_dispatcher_status'));
  assert.equal((await call(0, 'project_dispatcher_status')).readiness.reason, 'HOST_UNKNOWN');
  let sends = 0;
  let allowReviews = false;
  const packets: string[] = [];
  host = await createReviewHost(
    {
      runtime: fileURLToPath(new URL('../src/runtime.ts', import.meta.url)),
      storageAdapter: 'sqlite',
      sqlite,
      ledger: join(directory, 'reviews.sqlite'),
      codexPath: process.execPath,
      reviewModel: 'test-only',
      targets: { discovered: { workspaceRoot, reviewerId: first.other.id, provisionWorkspaces: true } },
    },
    {
      createRuntime,
      report: () => {},
      invokeCodex: async (_binary: string, args: string[], _cwd: string, input?: string) => {
        if (args.includes('login')) return { stdout: 'Logged in using ChatGPT\n', stderr: '' };
        sends++;
        assert.ok(allowReviews, 'Readiness must not launch a provider.');
        packets.push(input!);
        return {
          stdout: [
            { type: 'turn.started' },
            {
              type: 'item.completed',
              item: {
                type: 'agent_message',
                text: JSON.stringify({
                  name: 'ticket_review',
                  arguments: {
                    decision: 'approve',
                    feedback: 'The project-specific receipt independently supports the criterion.',
                  },
                }),
              },
            },
            { type: 'turn.completed' },
          ]
            .map((event) => JSON.stringify(event))
            .join('\n'),
          stderr: '',
        };
      },
    },
  );
  assert.deepEqual(await adapters.storage.reviewTargets!(), []);
  await host.preflight();
  for (const index of [0, 1]) {
    const discovered = await call(index, 'project_dispatcher_status');
    assert.equal(discovered.targets.length, 1);
    const input = await explicitReviewRoute((name, args) => call(index, name, args), {
      project_id: projects[index]!.project.id,
      review_dispatch: 'automatic',
      dispatch_target: discovered.targets[0].target,
    });
    await call(index, 'project_dispatcher_register', { ...input, idempotency_key: crypto.randomUUID() });
    assert.equal((await call(index, 'project_dispatcher_status')).readiness.reason, 'HOST_ACK_PENDING');
  }
  const pending = [];
  for (const f of [first, second]) {
    const ticket = await f.ticket();
    const claimed = await f.claim(ticket.id);
    const detail = await f.read(ticket.id);
    await f.call(f.worker.id, 'ticket_submit', {
      ticket_id: ticket.id,
      claim_token: claimed.claim.token,
      expected_revision: detail.ticket.revision,
      summary: 'Project-specific receipt supplied.',
      evidence: detail.criteria.map((criterion: { id: string }) => ({
        criterion_id: criterion.id,
        result: 'pass',
        summary: 'Access check works.',
        references: ['.review-evidence/receipt.txt'],
      })),
    });
    pending.push(ticket);
  }
  await host.preflight();
  assert.equal(sends, 0);
  for (const index of [0, 1]) {
    const state = await call(index, 'project_dispatcher_status');
    assert.equal(state.readiness.status, 'ready');
    assert.equal(state.readiness.evidence_destination, '.review-evidence/');
    assert.ok(
      (await stat(join(workspaceRoot, projects[index]!.project.key, '.review-evidence'))).isDirectory(),
    );
    assert.ok(!JSON.stringify(state).includes(workspaceRoot));
  }
  assert.equal((await call(2, 'project_dispatcher_status')).readiness.status, 'manual');
  assert.equal(await adapters.storage.reviewDispatch!(manual.project.id), null);
  await assert.rejects(stat(join(workspaceRoot, manual.project.key)), { code: 'ENOENT' });
  assert.equal((await first.read(pending[0]!.id)).ticket.status, 'in_review');
  for (const f of [first, second])
    await writeFile(
      join(workspaceRoot, f.project.key, '.review-evidence', 'receipt.txt'),
      `Evidence for ${f.project.key}: access check works.`,
    );
  allowReviews = true;
  assert.deepEqual(await host.runOnce(), { projects: 2, issues: 0 });
  assert.equal(sends, 2);
  for (const [index, f] of [first, second].entries()) {
    assert.equal((await f.read(pending[index]!.id)).ticket.status, 'done');
    assert.ok(packets.some((packet) => packet.includes(`Evidence for ${f.project.key}`)));
  }
  const evidence = join(workspaceRoot, first.project.key, '.review-evidence');
  await rm(evidence, { recursive: true });
  await writeFile(evidence, 'Unusable evidence location.');
  await host.preflight();
  assert.equal((await call(0, 'project_dispatcher_status')).readiness.reason, 'EVIDENCE_UNAVAILABLE');
  assert.equal((await call(0, 'project_dispatcher_status')).readiness.action, 'contact_operator');
  assert.equal(sends, 2);
  assert.equal(await readFile(evidence, 'utf8'), 'Unusable evidence location.');
  await host.close();
  host = undefined;
  assert.equal((await call(1, 'project_dispatcher_status')).readiness.reason, 'HOST_OFFLINE');
});
