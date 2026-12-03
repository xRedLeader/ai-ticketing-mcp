import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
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
  let terminalFailures = 0;
  let observationWrites = 0;
  const dependencies = {
    createRuntime: (...args: Parameters<typeof createRuntime>) => {
      const app = createRuntime(...args);
      const observe = app.storage.observeReviewWatcher!.bind(app.storage);
      app.storage.observeReviewWatcher = async (observation) => {
        observationWrites++;
        if (terminalFailures && observation.active === false && observation.operation_id) {
          terminalFailures--;
          throw new Error('One-shot terminal observation failure.');
        }
        await observe(observation);
      };
      return app;
    },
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
    dependencies,
    readRoute,
    launches: () => launches,
    failNextTerminal: () => {
      terminalFailures++;
    },
    observationWrites: () => observationWrites,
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
    run: (overrides = {}) => main(['--config', configPath, '--once'], { ...dependencies, ...overrides }),
    runContinuous: (wait: () => Promise<void>) =>
      main(['--config', configPath], { ...dependencies, delay: wait }),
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

for (const revoke of [false, true]) {
  it(`retains one admission across on-demand requests${revoke ? ' and stops after reviewer revocation' : ''}`, async (t) => {
    const s = await setup(t, false);
    const previousKey = process.env.REVIEW_OPENAI_API_KEY;
    process.env.REVIEW_OPENAI_API_KEY = 'offline-only';
    t.after(() => {
      if (previousKey === undefined) delete process.env.REVIEW_OPENAI_API_KEY;
      else process.env.REVIEW_OPENAI_API_KEY = previousKey;
    });
    const body = 'ab'.repeat(180);
    await writeFile(join(s.config.evidenceRoot, 'receipt.txt'), body);
    await s.writeConfig({ reviewTransport: 'openai-responses', reviewPacketFormat: 'on_demand' });
    let requests = 0;
    const operations: string[] = [];
    await s.run({
      fetch: async () => {
        requests++;
        const watcher = (await s.adapters.storage.reviewWatchers!(s.f.project.id))[0]!;
        assert.equal(watcher.active, true);
        operations.push(watcher.operation_id!);
        if (requests === 1) {
          if (revoke) await s.f.call(s.f.admin.id, 'member_set', { actor_id: s.f.other.id, role: 'viewer' });
          return Response.json({
            status: 'completed',
            output: [
              {
                type: 'function_call',
                name: 'read_evidence',
                call_id: 'read-1',
                arguments: JSON.stringify({ sha256: createHash('sha256').update(body).digest('hex') }),
              },
            ],
          });
        }
        return Response.json({
          status: 'completed',
          output: [
            {
              type: 'message',
              content: [
                {
                  type: 'output_text',
                  text: JSON.stringify({ decision: 'approve', feedback: 'Independent evidence checked.' }),
                },
              ],
            },
          ],
        });
      },
    });
    assert.equal(requests, revoke ? 1 : 2);
    assert.equal(new Set(operations).size, 1);
    assert.equal((await s.adapters.storage.reviewWatchers!(s.f.project.id))[0]!.active, false);
    assert.equal((await s.f.read(s.ticket.id)).ticket.status, 'in_review');
    assert.equal(
      s.events.some((event) => event.event === 'approval_required'),
      !revoke,
    );
  });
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
      const progress = (await s.f.read(s.ticket.id)).review_progress;
      assert.equal(progress.state, 'reviewing');
      assert.equal(progress.submission_id, s.pending.submission.id);
      assert.ok(!JSON.stringify(route).includes(s.configPath));
    });
    await s.run();
    assert.equal(s.launches(), 1);
    assert.equal((await s.readRoute()).health, 'offline');
    assert.equal((await s.f.read(s.ticket.id)).ticket.status, status);
    const progress = (await s.f.read(s.ticket.id)).review_progress;
    assert.equal(progress.state, status === 'in_review' ? 'awaiting_human_action' : 'recorded');
    assert.equal(progress.decision, decision);
    assert.equal(
      (await s.adapters.storage.find('reviews', { where: { submission_id: s.pending.submission.id } }))
        .length,
      binding || decision === 'request_changes' ? 1 : 0,
    );
  });
}

it('standalone progress persistence failure permits an authorized send and reports a safe dispatch issue', async (t) => {
  const s = await setup(t);
  s.dependencies.createRuntime = (env) => {
    const app = createRuntime(env);
    app.storage.observeReviewProgress = async () => {
      throw new Error('private-metadata-failure');
    };
    return app;
  };
  await s.run();
  assert.equal(s.launches(), 1);
  assert.equal((await s.f.read(s.ticket.id)).ticket.status, 'done');
  assert.equal((await s.adapters.storage.reviewWatchers!(s.f.project.id))[0]!.issue, 'REVIEW_DISPATCH_ERROR');
  assert.doesNotMatch(JSON.stringify(s.events), /private-metadata-failure/);
});

it('standalone refused provider admission prevents a send even when progress persistence succeeds', async (t) => {
  const s = await setup(t);
  s.dependencies.createRuntime = (env) => {
    const app = createRuntime(env);
    app.beginReviewProvider = async () => false;
    return app;
  };
  await s.run();
  assert.equal(s.launches(), 0);
  assert.equal((await s.f.read(s.ticket.id)).ticket.status, 'in_review');
  assert.equal((await s.adapters.storage.reviewWatchers!(s.f.project.id))[0]!.issue, 'REVIEW_WATCHER_BUSY');
});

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

for (const launcher of ['standalone', 'shared'] as const) {
  for (const first of ['ready', 'blocked'] as const) {
    it(`${launcher} shutdown retains the admitted token when ${first} evidence is processed first`, async (t) => {
      const s = await setup(t);
      const originalTime = s.f.clock.now;
      s.f.clock.now = new Date(originalTime.getTime() + (first === 'ready' ? -1_000 : 1_000));
      const blocked = await s.f.ticket();
      const claim = await s.f.claim(blocked.id);
      const detail = await s.f.read(blocked.id);
      await s.f.call(s.f.worker.id, 'ticket_submit', {
        ticket_id: blocked.id,
        claim_token: claim.claim.token,
        expected_revision: detail.ticket.revision,
        summary: 'The cited local receipt could not be read.',
        evidence: detail.criteria.map((criterion: { id: string }) => ({
          criterion_id: criterion.id,
          result: 'pass',
          summary: 'Awaiting local receipt.',
          references: ['https://example.test/evidence', '.review-evidence/unavailable/receipt.txt'],
        })),
      });
      s.f.clock.now = originalTime;
      const pending = (await s.f.app.execute(s.f.worker.id, 'ticket_list', {
        project_id: s.f.project.id,
        status: 'in_review',
      })) as any;
      assert.equal(pending.tickets[0].id, first === 'ready' ? s.ticket.id : blocked.id);
      let admitted: string | null = null;
      s.onReview(async () => {
        admitted = (await s.adapters.storage.reviewWatchers!(s.f.project.id))[0]!.operation_id;
        s.shiftClock(-1_000);
      });
      if (launcher === 'shared') {
        await s.enroll();
        const host = await s.host();
        await host.runOnce();
        await host.close();
      } else await s.run();
      const finished = (await s.adapters.storage.reviewWatchers!(s.f.project.id))[0]!;
      assert.ok(admitted);
      assert.equal(finished.operation_id, admitted);
      assert.equal(finished.active, false);
      assert.equal(finished.state, 'offline');
      assert.equal(s.launches(), 1);
      assert.equal((await s.f.read(s.ticket.id)).ticket.status, 'done');
      assert.equal((await s.f.read(blocked.id)).ticket.status, 'in_review');
    });
  }
}

it('a later host pass retires revoked operation metadata without disturbing disabled state', async (t) => {
  const s = await setup(t);
  await s.enroll();
  const host = await s.host();
  await host.runOnce();
  await s.f.call(s.f.admin.id, 'project_dispatcher_register', { review_dispatch: 'manual' });
  s.shiftClock(-1_000);
  assert.deepEqual(await host.runOnce(), { projects: 0, issues: 0 });
  const retired = (await s.adapters.storage.reviewWatchers!(s.f.project.id))[0]!;
  assert.equal(retired.active, false);
  assert.equal(retired.state, 'disabled');
  const writes = s.observationWrites();
  await host.close();
  assert.equal(s.observationWrites(), writes);
  assert.deepEqual((await s.adapters.storage.reviewWatchers!(s.f.project.id))[0], retired);
});

for (const launcher of ['standalone', 'shared'] as const) {
  it(`${launcher} retries a failed exact terminal write before its next serial scan`, async (t) => {
    const s = await setup(t);
    const originalTime = s.f.clock.now;
    s.f.clock.now = new Date(originalTime.getTime() - 1_000);
    const second = await s.f.ticket();
    const claimed = await s.f.claim(second.id);
    const detail = await s.f.read(second.id);
    await s.f.call(s.f.worker.id, 'ticket_submit', {
      ticket_id: second.id,
      claim_token: claimed.claim.token,
      expected_revision: detail.ticket.revision,
      summary: 'Independent receipt supplied.',
      evidence: detail.criteria.map((criterion: { id: string }) => ({
        criterion_id: criterion.id,
        result: 'pass',
        summary: 'Check passed.',
        references: ['.review-evidence/receipt.txt'],
      })),
    });
    s.f.clock.now = originalTime;
    let firstOperation: string | null = null;
    s.onReview(async () => {
      if (s.launches() === 1) {
        firstOperation = (await s.adapters.storage.reviewWatchers!(s.f.project.id))[0]!.operation_id;
        s.failNextTerminal();
      }
    });
    const firstPass = async () => {
      const active = (await s.adapters.storage.reviewWatchers!(s.f.project.id))[0]!;
      assert.equal(s.launches(), 1);
      assert.equal(active.active, true);
      assert.equal(active.operation_id, firstOperation);
      assert.equal((await s.f.read(s.ticket.id)).ticket.status, 'done');
      assert.equal((await s.f.read(second.id)).ticket.status, 'in_review');
      s.shiftClock(6_000);
    };
    if (launcher === 'shared') {
      await s.enroll();
      const host = await s.host();
      await host.runOnce();
      await firstPass();
      await host.runOnce();
      await host.close();
    } else {
      const stop = new Error('Deterministic scanner boundary.');
      let scans = 0;
      await assert.rejects(
        s.runContinuous(async () => {
          if (++scans === 1) await firstPass();
          else throw stop;
        }),
        (error) => error === stop,
      );
    }
    const finished = (await s.adapters.storage.reviewWatchers!(s.f.project.id))[0]!;
    assert.equal(s.launches(), 2);
    assert.equal(finished.active, false);
    assert.equal(finished.state, 'offline');
    assert.notEqual(finished.operation_id, firstOperation);
    assert.equal((await s.f.read(second.id)).ticket.status, 'done');
  });
}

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
