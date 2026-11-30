import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createSqliteAdapters } from '../src/adapters/sqlite.js';
import { createRuntime } from '../src/runtime.js';
import { fixture, hasCode } from '../src/testing/contracts.js';
import { explicitReviewRoute } from './fixtures/review-route.js';
// @ts-expect-error standalone watcher runs directly on Node.
import { main } from '../examples/review-dispatch.mjs';
// @ts-expect-error shared supervisor runs directly on Node.
import { createReviewHost } from '../examples/review-dispatch-host.mjs';

async function setup(t: TestContext, bindingReviews = true) {
  const directory = await mkdtemp(join(tmpdir(), 'review-route-callers-'));
  const sqlite = join(directory, 'tickets.sqlite');
  const adapters = createSqliteAdapters(sqlite);
  await adapters.storage.migrate();
  const f = await fixture(adapters);
  await f.call(f.admin.id, 'member_set', { actor_id: f.other.id, role: 'verifier' });
  await f.call(f.admin.id, 'project_update', {
    expected_revision: f.project.revision,
    reviewer_actor_id: f.other.id,
  });
  const workspaceRoot = join(directory, 'workspaces');
  const workspace = join(workspaceRoot, f.project.key);
  const evidenceRoot = join(workspace, '.review-evidence');
  await mkdir(evidenceRoot, { recursive: true });
  await writeFile(join(evidenceRoot, 'receipt.txt'), 'Independent access check passed.');
  const config = {
    runtime: fileURLToPath(new URL('../src/runtime.ts', import.meta.url)),
    sqlite,
    workspace,
    evidenceRoot,
    ledger: join(directory, 'standalone.sqlite'),
    projectId: f.project.id,
    reviewerId: f.other.id,
    bindingReviews,
    reviewTransport: 'codex-cli',
    codexPath: process.execPath,
    reviewModel: 'test-only',
  };
  const configPath = join(directory, 'private-config.json');
  const writeConfig = (changes = {}) => writeFile(configPath, JSON.stringify({ ...config, ...changes }));
  await writeConfig();
  const hosts: { close(): Promise<void> }[] = [];
  t.after(async () => {
    for (const host of hosts) await host.close();
    await adapters.search.close();
    await adapters.storage.close();
    assert.equal(dirname(directory), resolve(tmpdir()));
    await rm(directory, { recursive: true, force: true });
  });
  const ticket = await f.ticket();
  const claim = await f.claim(ticket.id);
  const detail = await f.read(ticket.id);
  const pending = (await f.call(f.worker.id, 'ticket_submit', {
    ticket_id: ticket.id,
    claim_token: claim.claim.token,
    expected_revision: detail.ticket.revision,
    summary: 'Independent receipt provided.',
    evidence: detail.criteria.map((criterion: { id: string }) => ({
      criterion_id: criterion.id,
      result: 'pass',
      summary: 'Access check passed.',
      references: ['.review-evidence/receipt.txt'],
    })),
  })) as any;
  let launches = 0,
    logins = 0;
  let duringReview: () => Promise<void> = async () => {};
  let decision = 'approve';
  const invokeCodex = async (_binary: string, args: string[]) => {
    if (args.includes('login')) {
      logins++;
      return { stdout: 'Logged in using ChatGPT\n', stderr: '' };
    }
    launches++;
    await duringReview();
    const verdict = { decision, feedback: 'The independent receipt supports this decision.' };
    const structured = args[args.indexOf('--output-schema') + 1]!.endsWith('ticket-review.schema.json')
      ? { name: 'ticket_review', arguments: verdict }
      : verdict;
    return {
      stdout: [
        { type: 'turn.started' },
        { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(structured) } },
        { type: 'turn.completed' },
      ]
        .map((event) => JSON.stringify(event))
        .join('\n'),
      stderr: '',
    };
  };
  const events: { event: string; code?: string }[] = [];
  let observerClockOffset = 0;
  const dependencies = {
    createRuntime,
    invokeCodex,
    now: () => Date.now() + observerClockOffset,
    report: (event: string, data: { code?: string }) => events.push({ event, ...data }),
  };
  const readRoute = async () =>
    ((await f.app.execute(f.worker.id, 'project_get', { project_id: f.project.id })) as any).review_route;
  return {
    f,
    adapters,
    config,
    configPath,
    writeConfig,
    pending,
    ticket,
    events,
    readRoute,
    launches: () => launches,
    shiftClock: (milliseconds: number) => {
      observerClockOffset += milliseconds;
    },
    logins: () => logins,
    onReview(callback: typeof duringReview) {
      duringReview = callback;
    },
    decision(value: string) {
      decision = value;
    },
    run: () => main(['--config', configPath, '--once'], dependencies),
    host: async () => {
      const host = await createReviewHost(
        {
          runtime: config.runtime,
          storageAdapter: 'sqlite',
          sqlite,
          ledger: join(directory, 'shared.sqlite'),
          codexPath: config.codexPath,
          reviewModel: config.reviewModel,
          targets: { local: { workspaceRoot, reviewerId: f.other.id } },
        },
        dependencies,
      );
      hosts.push(host);
      return host;
    },
    enroll: async () =>
      f.call(
        f.admin.id,
        'project_dispatcher_register',
        await explicitReviewRoute((name, input) => f.app.execute(f.admin.id, name, input), {
          project_id: f.project.id,
          review_dispatch: 'automatic',
          dispatch_target: 'local',
        }),
      ),
  };
}

for (const [name, binding, decision, status] of [
  ['GAME binding approval', true, 'approve', 'done'],
  ['WCRAFT advisory approval', false, 'approve', 'in_review'],
  ['WCRAFT legacy binding rejection', false, 'request_changes', 'ready'],
] as const) {
  it(`real standalone main reports ${name} during the provider call and offline afterward`, async (t) => {
    const s = await setup(t, binding);
    s.decision(decision);
    assert.equal((await s.readRoute()).health, 'unknown');
    s.onReview(async () => {
      const route = await s.readRoute();
      assert.equal(route.source, 'standalone');
      assert.equal(route.health, 'healthy');
      assert.equal(route.authority, binding ? 'binding' : 'advisory');
      assert.equal(route.request_changes, binding ? undefined : 'binding');
      assert.equal((await s.adapters.storage.reviewWatchers!(s.f.project.id))[0]!.active, true);
      assert.ok(!JSON.stringify(route).includes(s.configPath));
    });
    await s.run();
    assert.equal(s.launches(), 1);
    assert.equal((await s.readRoute()).health, 'offline');
    assert.equal((await s.f.read(s.ticket.id)).ticket.status, status);
    assert.equal(
      (await s.adapters.storage.find('reviews', { where: { submission_id: s.pending.submission.id } }))
        .length,
      binding || decision === 'request_changes' ? 1 : 0,
    );
  });
}

it('explicit standalone disabled is observable without sign-in or provider calls', async (t) => {
  const s = await setup(t);
  await s.writeConfig({ enabled: false });
  await s.run();
  assert.equal(s.logins(), 0);
  assert.equal(s.launches(), 0);
  assert.equal((await s.readRoute()).health, 'disabled');
  assert.equal((await s.readRoute()).authority, 'none');
  assert.equal((await s.f.read(s.ticket.id)).ticket.status, 'in_review');
});

it('standalone completion and shutdown release the exact operation after a clock rollback', async (t) => {
  const s = await setup(t);
  let operationId: string | null = null;
  s.onReview(async () => {
    const active = (await s.adapters.storage.reviewWatchers!(s.f.project.id))[0]!;
    assert.equal(active.active, true);
    assert.ok(active.operation_id);
    operationId = active.operation_id;
    s.shiftClock(-1_000);
  });
  await s.run();
  const finished = (await s.adapters.storage.reviewWatchers!(s.f.project.id))[0]!;
  assert.equal(finished.operation_id, operationId);
  assert.equal(finished.active, false);
  assert.equal(finished.state, 'offline');
  assert.equal((await s.f.read(s.ticket.id)).ticket.status, 'done');
});

it('shared host completion and shutdown release the exact operation after a clock rollback', async (t) => {
  const s = await setup(t);
  await s.enroll();
  const host = await s.host();
  let operationId: string | null = null;
  s.onReview(async () => {
    const active = (await s.adapters.storage.reviewWatchers!(s.f.project.id))[0]!;
    assert.equal(active.active, true);
    assert.ok(active.operation_id);
    operationId = active.operation_id;
    s.shiftClock(-1_000);
  });
  await host.runOnce();
  await host.close();
  const finished = (await s.adapters.storage.reviewWatchers!(s.f.project.id))[0]!;
  assert.equal(finished.operation_id, operationId);
  assert.equal(finished.active, false);
  assert.equal(finished.state, 'offline');
  assert.equal((await s.f.read(s.ticket.id)).ticket.status, 'done');
});

it('human policy rejects a legacy standalone advisory launcher and automatic rejection', async (t) => {
  const s = await setup(t, false);
  const project = (await s.adapters.storage.get('projects', s.f.project.id))!;
  await s.f.call(s.f.admin.id, 'project_update', { expected_revision: project.revision, policy: 'human' });
  await assert.rejects(s.run(), /Independent review or human sign-off/);
  assert.equal(s.launches(), 0);
  assert.equal((await s.readRoute()).health, 'unknown');
  await assert.rejects(
    s.f.call(s.f.other.id, 'ticket_review', {
      ticket_id: s.ticket.id,
      submission_id: s.pending.submission.id,
      expected_revision: s.pending.ticket.revision,
      decision: 'request_changes',
      feedback: 'Legacy automatic rejection must not bypass human sign-off.',
      automatic: true,
    }),
    hasCode('FORBIDDEN'),
  );
  assert.equal((await s.f.read(s.ticket.id)).ticket.status, 'in_review');
});

it('real shared host waits for a standalone provider call during enrollment cutover', async (t) => {
  const s = await setup(t);
  let host: Awaited<ReturnType<typeof s.host>>;
  s.onReview(async () => {
    await s.enroll();
    host = await s.host();
    const result = await host.runOnce();
    assert.equal(result.issues, 1);
    assert.equal(s.launches(), 1);
    assert.equal((await s.readRoute()).health, 'conflicting');
  });
  await s.run();
  assert.equal((await s.f.read(s.ticket.id)).ticket.status, 'in_review');
  s.onReview(async () => {
    assert.equal((await s.readRoute()).source, 'shared');
    assert.equal((await s.readRoute()).authority, 'binding');
  });
  await host!.runOnce();
  assert.equal(s.launches(), 2);
  assert.equal((await s.f.read(s.ticket.id)).ticket.status, 'done');
  assert.equal(
    (await s.adapters.storage.find('reviews', { where: { submission_id: s.pending.submission.id } })).length,
    1,
  );
});
