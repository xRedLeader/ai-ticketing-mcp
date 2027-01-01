import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildReviewScorecard, ledgerObservations } from '../scripts/review-scorecard.js';
import { createSqliteAdapters } from '../src/adapters/sqlite.js';
import { createRuntime } from '../src/runtime.js';
import { fixture } from '../src/testing/contracts.js';
import { explicitReviewRoute } from './fixtures/review-route.js';
// @ts-expect-error The standalone provider adapter runs directly on Node.
import { ReviewLaunchError } from '../examples/codex-review.mjs';
// @ts-expect-error The installed supervisor runs directly on Node.
import { createReviewHost, main } from '../examples/review-dispatch-host.mjs';

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function setup(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'review-host-'));
  const sqlite = join(directory, 'tickets.sqlite');
  const workspaceRoot = join(directory, 'workspaces');
  await mkdir(workspaceRoot);
  const adapters = createSqliteAdapters(sqlite);
  await adapters.storage.migrate();
  const f = await fixture(adapters);
  const events: { event: string; code?: string }[] = [];
  const hosts: { close(): Promise<void> }[] = [];
  t.after(async () => {
    for (const host of hosts) await host.close();
    await Promise.all([adapters.storage.close(), adapters.search.close()]);
    assert.equal(dirname(directory), resolve(tmpdir()));
    await rm(directory, { recursive: true, force: true });
  });
  const enroll = async (project: Fixture, target = 'local') => {
    await project.call(project.admin.id, 'member_set', { actor_id: f.other.id, role: 'verifier' });
    const current = await adapters.storage.get('projects', project.project.id);
    await project.call(project.admin.id, 'project_update', {
      expected_revision: current!.revision,
      reviewer_actor_id: f.other.id,
    });
    await project.call(
      project.admin.id,
      'project_dispatcher_register',
      await explicitReviewRoute((name, args) => project.app.execute(project.admin.id, name, args), {
        project_id: project.project.id,
        review_dispatch: 'automatic',
        dispatch_target: target,
      }),
    );
    const evidenceRoot = join(workspaceRoot, project.project.key, '.review-evidence');
    await mkdir(evidenceRoot, { recursive: true });
    await writeFile(join(evidenceRoot, 'receipt.txt'), 'The access check passed.');
    return evidenceRoot;
  };
  const submit = async (project: Fixture, references = ['.review-evidence/receipt.txt']) => {
    const ticket = await project.ticket();
    const claim = await project.claim(ticket.id);
    const detail = await project.read(ticket.id);
    const result = await project.call(project.worker.id, 'ticket_submit', {
      ticket_id: ticket.id,
      claim_token: claim.claim.token,
      expected_revision: detail.ticket.revision,
      summary: 'Independent local receipt supplied.',
      evidence: detail.criteria.map((criterion: { id: string }) => ({
        criterion_id: criterion.id,
        result: 'pass',
        summary: 'Check passed.',
        references,
      })),
    });
    return { ticket, submission: result.submission };
  };
  const config = {
    runtime: fileURLToPath(new URL('../src/runtime.ts', import.meta.url)),
    storageAdapter: 'sqlite',
    sqlite,
    ledger: join(directory, 'dispatch.sqlite'),
    codexPath: process.execPath,
    reviewModel: 'test-only',
    targets: { local: { workspaceRoot, reviewerId: f.other.id } },
  };
  let launches = 0;
  let onReview: (input: string) => Promise<void | { decision: string; feedback: string }> = async () => {};
  const invokeCodex = async (_binary: string, args: string[], _cwd: string, input?: string) => {
    if (args.includes('login')) return { stdout: 'Logged in using ChatGPT\n', stderr: '' };
    launches++;
    const verdict = await onReview(input!);
    return {
      stdout: [
        { type: 'turn.started' },
        {
          type: 'item.completed',
          item: {
            type: 'agent_message',
            text: JSON.stringify(
              args[args.indexOf('--output-schema') + 1].endsWith('ticket-review.schema.json')
                ? {
                    name: 'ticket_review',
                    arguments: verdict ?? {
                      decision: 'approve',
                      feedback: 'The receipt independently supports the criterion.',
                    },
                  }
                : (verdict ?? {
                    decision: 'approve',
                    feedback: 'The receipt independently supports the criterion.',
                  }),
            ),
          },
        },
        { type: 'turn.completed' },
      ]
        .map((event) => JSON.stringify(event))
        .join('\n'),
      stderr: '',
    };
  };
  const dependencies = {
    createRuntime,
    invokeCodex,
    report: (event: string, data: { code?: string }) => events.push({ event, ...data }),
  };
  const host = async () => {
    const instance = await createReviewHost(config, dependencies);
    hosts.push(instance);
    return instance;
  };
  return {
    adapters,
    f,
    directory,
    config,
    dependencies,
    workspaceRoot,
    enroll,
    submit,
    host,
    events,
    launches: () => launches,
    onReview: (callback: typeof onReview) => {
      onReview = callback;
    },
  };
}

it('discovers existing and future enrollments with one config and deduplicates after restart', async (t) => {
  const s = await setup(t);
  await s.enroll(s.f);
  const pending = await s.submit(s.f);
  let host = await s.host();
  assert.deepEqual(await host.runOnce(), { projects: 1, issues: 0 });
  assert.equal((await s.f.read(pending.ticket.id)).ticket.status, 'done');
  assert.equal(s.launches(), 1);
  await host.close();
  host = await s.host();
  await host.runOnce();
  assert.equal(s.launches(), 1);
  assert.equal(
    (await s.adapters.storage.find('reviews', { where: { submission_id: pending.submission.id } })).length,
    1,
  );
  const future = await fixture(s.adapters);
  await s.enroll(future);
  const queued = await s.submit(future);
  assert.deepEqual(await host.runOnce(), { projects: 2, issues: 0 });
  assert.equal((await future.read(queued.ticket.id)).ticket.status, 'done');
  assert.equal(s.launches(), 2);
  const health = await s.adapters.storage.reviewDispatch!(future.project.id);
  assert.ok(health!.heartbeat_at);
  assert.equal(health!.issue, null);
});

it('selects the native model and effort by project UUID on a shared target', async (t) => {
  const s = await setup(t);
  const other = await fixture(s.adapters);
  const routes = new Map<string, string[]>();
  const invoke = s.dependencies.invokeCodex;
  s.dependencies.invokeCodex = async (...args) => {
    const [, argv, , input] = args;
    if (input) {
      const key = [s.f, other].find((p) => input.includes(p.project.key + '-'))?.project.key;
      assert.ok(key);
      routes.set(key, [
        argv[argv.indexOf('-m') + 1],
        argv.find((arg) => arg.startsWith('model_reasoning_effort='))!,
      ]);
    }
    return invoke(...args);
  };
  for (const p of [s.f, other]) {
    await s.enroll(p);
    await s.submit(p);
  }
  Object.assign(s.config, {
    projectModels: { [s.f.project.id]: { reviewModel: 'project-only', reviewEffort: 'xhigh' } },
  });
  const host = await s.host();
  assert.deepEqual(await host.runOnce(), { projects: 2, issues: 0 });
  assert.deepEqual(routes.get(s.f.project.key), ['project-only', 'model_reasoning_effort="xhigh"']);
  assert.deepEqual(routes.get(other.project.key), ['test-only', 'model_reasoning_effort="high"']);
});

it('rejects invalid project model settings before login or dispatch', async (t) => {
  const s = await setup(t);
  const model = { reviewModel: 'test', reviewEffort: 'xhigh' };
  for (const projectModels of [
    [],
    { [s.f.project.key]: model },
    { 'aaaaaaaa-1111-4111-8111-111111111111': model, 'AAAAAAAA-1111-4111-8111-111111111111': model },
    { [s.f.project.id]: { reviewModel: 'test' } },
    { [s.f.project.id]: { ...model, reviewModel: '' } },
    { [s.f.project.id]: { ...model, reviewEffort: 'unknown' } },
    { [s.f.project.id]: { ...model, reviewProxy: 'other' } },
  ])
    await assert.rejects(
      createReviewHost({ ...s.config, projectModels }, { ...s.dependencies, invokeCodex: assert.fail }),
      /projectModels|reviewModel|reviewEffort/,
    );
});

it('records one phase-less binding decision and parks conflicting calls across host restarts', async (t) => {
  const s = await setup(t);
  await s.enroll(s.f);
  const stream = await readFile(new URL('./fixtures/codex-review-progress.jsonl', import.meta.url), 'utf8');
  const invoke = s.dependencies.invokeCodex;
  let sends = 0;
  s.dependencies.invokeCodex = async (...args) => {
    if (args[1].includes('login')) return invoke(...args);
    const conflict = JSON.stringify({
      name: 'ticket_review',
      arguments: { decision: 'approve', feedback: 'private-sentinel' },
    });
    return {
      stdout:
        ++sends === 1
          ? stream
          : stream.replace('Checking the receipt.', JSON.stringify(conflict).slice(1, -1)),
      stderr: '',
    };
  };
  const first = await s.submit(s.f);
  const host = await s.host();
  await host.runOnce();
  const second = await s.submit(s.f);
  await host.runOnce();
  await host.close();
  await (await s.host()).runOnce();
  assert.equal(sends, 2);
  const reviews = (submission_id: string) => s.adapters.storage.find('reviews', { where: { submission_id } });
  assert.deepEqual(
    (await reviews(first.submission.id)).map((review) => review.decision),
    ['request_changes'],
  );
  assert.equal((await s.f.read(first.ticket.id)).ticket.status, 'ready');
  assert.deepEqual(await reviews(second.submission.id), []);
  assert.equal((await s.f.read(second.ticket.id)).ticket.status, 'in_review');
  assert.match(JSON.stringify(s.events), /CODEX_MESSAGE_COUNT/);
  const observations = ledgerObservations(s.config.ledger);
  const report = buildReviewScorecard(observations, []);
  assert.equal(report.totals.observed_provider_invocations, 2);
  const diagnostic = (id: string) =>
    report.rows.find((row) => row.submission_id === id)!.attempts[0]!.codex_validation;
  assert.equal(diagnostic(first.submission.id).outcome, 'accepted');
  assert.equal(diagnostic(second.submission.id).outcome, 'ambiguous_progress');
  assert.equal(diagnostic(second.submission.id).phases.missing, 3);
  assert.doesNotMatch(
    JSON.stringify([s.events, observations, report]),
    /private-sentinel|receipt|observations\./i,
  );
});

it('future-only excludes an older submission despite new comments and admits a genuine later submission', async (t) => {
  const s = await setup(t);
  await s.enroll(s.f);
  const old = await s.submit(s.f);
  const request = await explicitReviewRoute((name, args) => s.f.app.execute(s.f.admin.id, name, args), {
    project_id: s.f.project.id,
    review_dispatch: 'automatic',
    dispatch_target: 'local',
    review_backlog: 'future_only',
  });
  await s.f.call(s.f.admin.id, 'project_dispatcher_register', request);
  await s.f.call(s.f.worker.id, 'ticket_note', {
    ticket_id: old.ticket.id,
    kind: 'comment',
    body: 'Later context does not create a new submission.',
  });
  const fresh = await s.submit(s.f);
  const host = await s.host();
  await host.runOnce();
  assert.equal(s.launches(), 1);
  assert.equal((await s.f.read(old.ticket.id)).ticket.status, 'in_review');
  assert.equal((await s.f.read(fresh.ticket.id)).ticket.status, 'done');
  await s.f.call(s.f.other.id, 'ticket_review', {
    ticket_id: old.ticket.id,
    submission_id: old.submission.id,
    expected_revision: (await s.f.read(old.ticket.id)).ticket.revision,
    decision: 'request_changes',
    feedback: 'Manual reviewer requests a fresh submission.',
  });
  const claim = await s.f.claim(old.ticket.id);
  const detail = await s.f.read(old.ticket.id);
  await s.f.call(s.f.worker.id, 'ticket_submit', {
    ticket_id: old.ticket.id,
    claim_token: claim.claim.token,
    expected_revision: detail.ticket.revision,
    summary: 'Fresh submitted local receipt.',
    evidence: detail.criteria.map((criterion: { id: string }) => ({
      criterion_id: criterion.id,
      result: 'pass',
      summary: 'Checked.',
      references: ['.review-evidence/receipt.txt'],
    })),
  });
  await host.runOnce();
  assert.equal(s.launches(), 2);
  assert.equal((await s.f.read(old.ticket.id)).ticket.status, 'done');
});

it('human-signoff advisory routes send approved evidence but neither verdict changes ticket state', async (t) => {
  const s = await setup(t);
  await s.enroll(s.f);
  const pending = await s.submit(s.f);
  const host = await s.host();
  for (const decision of ['request_changes', 'approve']) {
    const current = (await s.f.read(pending.ticket.id)).ticket;
    const project = (await s.adapters.storage.get('projects', s.f.project.id))!;
    const route = await explicitReviewRoute((name, args) => s.f.app.execute(s.f.admin.id, name, args), {
      project_id: project.id,
      policy: 'human',
      review_dispatch: 'automatic',
      dispatch_target: 'local',
      review_authority: 'advisory',
    });
    await s.f.call(s.f.admin.id, 'project_update', { ...route, expected_revision: project.revision });
    s.onReview(async () => ({ decision, feedback: 'Advisory result only.' }));
    await host.runOnce();
    assert.equal((await s.f.read(pending.ticket.id)).ticket.revision, current.revision);
    assert.equal((await s.f.read(pending.ticket.id)).ticket.status, 'in_review');
    const progress = (await s.f.read(pending.ticket.id)).review_progress;
    assert.equal(progress.state, 'awaiting_human_action');
    assert.equal(progress.reason, 'advisory_decision');
    assert.equal(progress.decision, decision);
    assert.deepEqual(progress.next, { role: 'human_reviewer', operation: 'ticket_review' });
    assert.doesNotMatch(JSON.stringify(progress), /Advisory result only/);
    assert.equal(
      (await s.adapters.storage.find('reviews', { where: { submission_id: pending.submission.id } })).length,
      0,
    );
    await s.f.call(s.f.admin.id, 'project_dispatcher_register', { review_dispatch: 'manual' });
  }
  assert.equal(s.launches(), 2);
  await s.f.call(s.f.reviewer.id, 'ticket_review', {
    ticket_id: pending.ticket.id,
    submission_id: pending.submission.id,
    expected_revision: (await s.f.read(pending.ticket.id)).ticket.revision,
    decision: 'approve',
    feedback: 'Human sign-off after independent inspection.',
  });
  assert.equal((await s.f.read(pending.ticket.id)).ticket.status, 'done');
});

it('re-enrollment after a backward clock jump reaches provider admission despite stale progress', async (t) => {
  const s = await setup(t);
  await s.enroll(s.f);
  const pending = await s.submit(s.f);
  const project = (await s.adapters.storage.get('projects', s.f.project.id))!;
  const advisory = async () =>
    explicitReviewRoute((name, args) => s.f.app.execute(s.f.admin.id, name, args), {
      project_id: project.id,
      policy: 'human',
      review_dispatch: 'automatic',
      dispatch_target: 'local',
      review_authority: 'advisory',
    });
  await s.f.call(s.f.admin.id, 'project_update', {
    ...(await advisory()),
    expected_revision: project.revision,
    policy: 'human',
  });
  let clock = s.f.clock.now.getTime();
  Object.assign(s.dependencies, { now: () => clock });
  const host = await s.host();
  await host.runOnce();
  assert.equal(s.launches(), 1);
  clock += 10_000;
  s.f.clock.now = new Date(clock);
  await s.f.call(s.f.admin.id, 'project_dispatcher_register', { review_dispatch: 'manual' });
  const registration = await advisory();
  delete registration.policy;
  await s.f.call(s.f.admin.id, 'project_dispatcher_register', registration);
  clock -= 120_000;
  s.f.clock.now = new Date(clock);
  for (let scan = 0; scan < 4; scan++) {
    await host.runOnce();
    clock += 5_000;
    s.f.clock.now = new Date(clock);
  }
  assert.equal(s.launches(), 2);
  const ledger = new DatabaseSync(s.config.ledger, { readOnly: true });
  try {
    assert.equal(
      ledger.prepare('SELECT attempts FROM review_dispatch WHERE submission_id=?').get(pending.submission.id)!
        .attempts,
      1,
    );
  } finally {
    ledger.close();
  }
  assert.equal((await s.f.read(pending.ticket.id)).review_progress.reason, 'advisory_decision');
  const status = (await s.f.app.execute(s.f.admin.id, 'project_dispatcher_status', {
    project_id: project.id,
  })) as any;
  assert.equal(status.readiness.status, 'ready');
});

it('optional progress write failures do not block an authorized provider call', async (t) => {
  const s = await setup(t);
  await s.enroll(s.f);
  const pending = await s.submit(s.f);
  s.dependencies.createRuntime = (env) => {
    const app = createRuntime(env);
    app.storage.observeReviewProgress = async () => {
      throw new Error('private-progress-failure');
    };
    return app;
  };
  const host = await s.host();
  await host.runOnce();
  assert.equal(s.launches(), 1);
  assert.equal((await s.f.read(pending.ticket.id)).ticket.status, 'done');
  assert.ok(s.events.some((row) => row.event === 'review_progress_unavailable'));
  assert.doesNotMatch(JSON.stringify(s.events), /private-progress-failure/);
});

it('renews only owned target liveness during a long call without refreshing path readiness', async (t) => {
  const s = await setup(t);
  await s.enroll(s.f);
  await s.submit(s.f);
  let clock = s.f.clock.now.getTime();
  Object.assign(s.dependencies, { now: () => clock });
  t.mock.timers.enable({ apis: ['setInterval'] });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  s.onReview(async () => {
    entered.resolve();
    await release.promise;
  });
  const host = await s.host();
  const competitorHost = await s.host();
  const running = host.runOnce();
  const status = () =>
    s.f.app.execute(s.f.admin.id, 'project_dispatcher_status', {
      project_id: s.f.project.id,
    }) as Promise<any>;
  try {
    await entered.promise;
    const first = (await s.adapters.storage.reviewTargets!())[0]!;
    const check = (await s.adapters.storage.reviewTargetChecks!(s.f.project.id))[0]!;
    clock += 61_000;
    s.f.clock.now = new Date(clock);
    t.mock.timers.tick(5_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await s.adapters.storage.reviewTargets!())[0]!.observed_at, new Date(clock).toISOString());
    assert.equal((await status()).readiness.reason, 'READINESS_STALE');
    assert.equal(
      (await s.adapters.storage.reviewTargetChecks!(s.f.project.id))[0]!.checked_at,
      check.checked_at,
    );
    await competitorHost.preflight();
    const competitor = (await s.adapters.storage.reviewTargets!())[0]!;
    assert.notEqual(competitor.instance_id, first.instance_id);
    clock += 5_000;
    s.f.clock.now = new Date(clock);
    t.mock.timers.tick(5_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await s.adapters.storage.reviewTargets!())[0]!.instance_id, competitor.instance_id);
    assert.equal((await status()).readiness.status, 'ready');
    clock += 61_000;
    s.f.clock.now = new Date(clock);
    t.mock.timers.tick(5_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await status()).readiness.reason, 'HOST_OFFLINE');
  } finally {
    release.resolve();
    await running;
  }
  await competitorHost.preflight();
  await host.close();
  assert.equal((await status()).readiness.status, 'ready');
});

it('closes runtime handles and watcher ownership even when offline target publication fails', async (t) => {
  const s = await setup(t);
  await s.enroll(s.f);
  await s.submit(s.f);
  let storageClosed = 0,
    searchClosed = 0,
    released = 0;
  s.dependencies.createRuntime = (env) => {
    const app = createRuntime(env);
    if (!env?.BINDING_REVIEW_PROJECT_ID) {
      const publish = app.storage.publishReviewTarget!.bind(app.storage);
      app.storage.publishReviewTarget = (target) =>
        target.state === 'offline' ? Promise.reject(new Error('private-target-failure')) : publish(target);
      const observe = app.storage.observeReviewWatcher!.bind(app.storage);
      app.storage.observeReviewWatcher = (observation) => {
        if (observation.state === 'offline' && observation.active === false && observation.operation_id)
          released++;
        return observe(observation);
      };
      const closeStorage = app.storage.close.bind(app.storage);
      app.storage.close = () => {
        storageClosed++;
        return closeStorage();
      };
      const closeSearch = app.searchAdapter.close.bind(app.searchAdapter);
      app.searchAdapter.close = () => {
        searchClosed++;
        return closeSearch();
      };
    }
    return app;
  };
  const host = await s.host();
  await host.runOnce();
  await host.close();
  assert.equal(released, 1);
  assert.equal(storageClosed, 1);
  assert.equal(searchClosed, 1);
  assert.ok(s.events.some((row) => row.event === 'target_observation_failed'));
  assert.doesNotMatch(JSON.stringify(s.events), /private-target-failure/);
  await host.close();
  assert.equal(storageClosed, 1);
});

it('attributes a missing-evidence rejection to the verifier and fences an unsupported approval', async (t) => {
  const s = await setup(t);
  await s.enroll(s.f);
  const first = await s.submit(s.f, ['.review-evidence/absent.txt']);
  const host = await s.host();
  const feedback = 'I verified the cited receipt is missing.';
  s.onReview(async (input) => {
    assert.match(input, /Evidence preflight: Supply a readable evidence receipt/);
    return { decision: 'request_changes', feedback };
  });
  assert.deepEqual(await host.runOnce(), { projects: 1, issues: 0 });
  assert.equal(s.launches(), 1);
  const reviews = await s.adapters.storage.find('reviews', { where: { submission_id: first.submission.id } });
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0]?.feedback, feedback);
  assert.equal((await s.f.read(first.ticket.id)).ticket.status, 'ready');

  const next = await s.submit(s.f, ['.review-evidence/absent.txt']);
  s.onReview(async () => ({ decision: 'approve', feedback: 'Unsupported approval.' }));
  assert.deepEqual(await host.runOnce(), { projects: 1, issues: 1 });
  assert.equal(s.launches(), 2);
  assert.equal((await s.f.read(next.ticket.id)).ticket.status, 'in_review');
  assert.deepEqual(
    await s.adapters.storage.find('reviews', { where: { submission_id: next.submission.id } }),
    [],
  );
});

it('isolates unauthorized targets and preserves a blocked ticket issue beside a successful review', async (t) => {
  const s = await setup(t);
  await s.enroll(s.f, 'unapproved');
  const unauthorized = await s.submit(s.f);
  const allowed = await fixture(s.adapters);
  await s.enroll(allowed);
  const manual = await s.submit(allowed, ['https://example.test/private-evidence', '.review-evidence']);
  const ready = await s.submit(allowed);
  const host = await s.host();
  assert.deepEqual(await host.runOnce(), { projects: 2, issues: 2 });
  assert.equal((await s.f.read(unauthorized.ticket.id)).ticket.status, 'in_review');
  assert.equal((await allowed.read(manual.ticket.id)).ticket.status, 'in_review');
  assert.equal((await allowed.read(ready.ticket.id)).ticket.status, 'done');
  assert.equal(s.launches(), 1);
  assert.equal((await s.adapters.storage.reviewDispatch!(s.f.project.id))!.issue, 'TARGET_NOT_AUTHORIZED');
  assert.equal(
    (await s.adapters.storage.reviewDispatch!(allowed.project.id))!.issue,
    'REVIEW_EVIDENCE_INCOMPLETE',
  );
  await host.close();
  const restarted = await s.host();
  await restarted.runOnce();
  assert.equal(s.launches(), 1);
  assert.equal(
    (await s.adapters.storage.reviewDispatch!(allowed.project.id))!.issue,
    'REVIEW_EVIDENCE_INCOMPLETE',
  );
  assert.ok(s.events.every(({ code }) => code === undefined || /^[A-Z_]+$/.test(code)));
});

it('rejects evidence directory redirects before provider send and validates --check without reviewing', async (t) => {
  const s = await setup(t);
  const evidenceRoot = await s.enroll(s.f);
  await s.submit(s.f);
  await rm(evidenceRoot, { recursive: true });
  const outside = join(s.directory, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'receipt.txt'), 'private cross-project sentinel');
  await symlink(outside, evidenceRoot, process.platform === 'win32' ? 'junction' : 'dir').catch((error) => {
    if (error.code !== 'EPERM') throw error;
    t.diagnostic(
      'Directory links are unavailable in this sandbox; verified the missing evidence-root rejection.',
    );
  });
  const host = await s.host();
  assert.deepEqual(await host.runOnce(), { projects: 1, issues: 1 });
  assert.equal(s.launches(), 0);
  assert.equal((await s.adapters.storage.reviewDispatch!(s.f.project.id))!.issue, 'EVIDENCE_UNAVAILABLE');
  await host.close();
  const configFile = join(s.directory, 'host.json');
  await writeFile(configFile, JSON.stringify(s.config));
  const output: string[] = [];
  const log = t.mock.method(console, 'log', (line: string) => output.push(line));
  await main(['--config', configFile, '--check'], s.dependencies);
  log.mock.restore();
  assert.equal(JSON.parse(output.at(-1)!).authority, 'per_project_consent');
  assert.equal(JSON.parse(output.at(-1)!).bindingReviews, undefined);
  assert.equal(s.launches(), 0);
  const prior = process.exitCode;
  try {
    await main(['--config', configFile, '--once'], s.dependencies);
    assert.equal(process.exitCode, 1);
  } finally {
    process.exitCode = prior;
  }
});

it('consumes an operator retry once after restart and keeps the original submission and reviewer', async (t) => {
  const s = await setup(t);
  await s.enroll(s.f);
  const p = await s.submit(s.f);
  const initial = await s.f.read(p.ticket.id);
  s.onReview(async () => ({ decision: 'invalid', feedback: 'private-sentinel' }));
  const first = await s.host();
  await first.runOnce();
  await first.runOnce();
  assert.equal(s.launches(), 1);
  assert.match(JSON.stringify(s.events), /CODEX_DECISION_SCHEMA/);
  assert.doesNotMatch(JSON.stringify(s.events), /private-sentinel/);
  const progress = (await s.f.read(p.ticket.id)).review_progress;
  const request = {
    ticket_id: p.ticket.id,
    submission_id: p.submission.id,
    retry_fingerprint: progress.retry_fingerprint,
    expected_revision: initial.ticket.revision,
    idempotency_key: randomUUID(),
  };
  const retry = () => s.f.call(s.f.admin.id, 'review_retry', request);
  const queued = await retry();
  await first.close();
  s.onReview(async () => {});
  const next = await s.host();
  await next.runOnce();
  assert.deepEqual(await retry(), queued);
  await next.runOnce();
  assert.equal(s.launches(), 2);
  const reviews = await s.adapters.storage.find('reviews', { where: { submission_id: p.submission.id } });
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].actor_id, s.f.other.id);
  assert.equal((await s.f.read(p.ticket.id)).ticket.status, 'done');
});

it('reconciles a settled retry after its start and first failure observations were lost', async (t) => {
  const s = await setup(t);
  await s.enroll(s.f);
  const p = await s.submit(s.f);
  let drop = 0;
  s.dependencies.createRuntime = (env) => {
    const app = createRuntime(env);
    const write = app.storage.observeReviewProgress!.bind(app.storage);
    app.storage.observeReviewProgress = async (observation) => {
      if (drop > 0) {
        drop--;
        throw new Error('simulated progress outage');
      }
      return write(observation);
    };
    return app;
  };
  s.onReview(async () => ({ decision: 'invalid', feedback: 'Rejected schema' }));
  const host = await s.host();
  await host.runOnce();
  const initial = await s.f.read(p.ticket.id);
  const retry = (retry_fingerprint: string) =>
    s.f.call(s.f.admin.id, 'review_retry', {
      ticket_id: p.ticket.id,
      submission_id: p.submission.id,
      expected_revision: initial.ticket.revision,
      retry_fingerprint,
    });
  const original = initial.review_progress.retry_fingerprint;
  await retry(original);
  for (const losses of [2, 1]) {
    drop = losses;
    await host.runOnce();
    if (losses === 2) await host.runOnce();
    const failed = (await s.f.read(p.ticket.id)).review_progress;
    assert.equal(failed.state, 'unable_to_dispatch');
    assert.equal(failed.reason, 'review_failed');
    assert.ok(failed.retry_fingerprint);
    assert.notEqual(failed.retry_fingerprint, original);
    await assert.rejects(retry(original), { code: 'REVIEW_RETRY_UNAVAILABLE' });
    await retry(failed.retry_fingerprint);
  }
  assert.equal(s.launches(), 3);
  s.onReview(async () => {});
  await host.runOnce();
  assert.equal(s.launches(), 4);
  assert.equal((await s.f.read(p.ticket.id)).ticket.status, 'done');
});

it('caps automatic provider retries and lets one operator request recover an exhausted attempt', async (t) => {
  const s = await setup(t);
  await s.enroll(s.f);
  const p = await s.submit(s.f);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  s.onReview(async () => {
    throw new ReviewLaunchError({ code: 'RATE_LIMITED', message: 'private-sentinel' });
  });
  const host = await s.host();
  await host.runOnce();
  const before = await s.f.read(p.ticket.id);
  assert.equal(before.review_progress.state, 'queued');
  const retry = (attempt: string) =>
    s.f.call(s.f.admin.id, 'review_retry', {
      ticket_id: p.ticket.id,
      submission_id: p.submission.id,
      retry_fingerprint: attempt,
      expected_revision: before.ticket.revision,
    });
  await assert.rejects(retry('f'.repeat(64)), { code: 'REVIEW_RETRY_UNAVAILABLE' });
  for (const delay of [5000, 10000]) {
    const count = s.launches();
    t.mock.timers.tick(delay - 1);
    await host.runOnce();
    assert.equal(s.launches(), count);
    t.mock.timers.tick(1);
    await host.runOnce();
    assert.equal(s.launches(), count + 1);
  }
  t.mock.timers.tick(30000);
  await host.runOnce();
  assert.equal(s.launches(), 3);
  s.f.clock.now = new Date();
  const failed = (await s.f.read(p.ticket.id)).review_progress;
  assert.equal(failed.reason, 'provider_unavailable');
  await retry(failed.retry_fingerprint);
  await host.runOnce();
  t.mock.timers.tick(30000);
  await host.runOnce();
  assert.equal(s.launches(), 4);
  assert.doesNotMatch(JSON.stringify(s.events), /private-sentinel/);
  s.f.clock.now = new Date();
  await assert.rejects(retry(failed.retry_fingerprint), { code: 'REVIEW_RETRY_UNAVAILABLE' });
});

it('isolates provider access loss and keeps private diagnostics out of project and ticket progress', async (t) => {
  const s = await setup(t);
  await s.enroll(s.f);
  const failed = await s.submit(s.f);
  const next = await fixture(s.adapters);
  await s.enroll(next);
  const successful = await s.submit(next);
  s.onReview(async (input) => {
    if (input.includes(failed.ticket.key))
      throw new ReviewLaunchError({ code: 'EACCES', message: 'private-provider-sentinel' });
  });
  const host = await s.host();
  assert.deepEqual(await host.runOnce(), { projects: 2, issues: 1 });
  assert.equal((await s.f.read(failed.ticket.id)).ticket.status, 'in_review');
  assert.equal((await next.read(successful.ticket.id)).ticket.status, 'done');
  assert.equal((await s.adapters.storage.reviewDispatch!(s.f.project.id))!.issue, 'PROVIDER_UNAVAILABLE');
  const progress = (await s.f.read(failed.ticket.id)).review_progress;
  assert.equal(progress.state, 'queued');
  assert.equal(progress.reason, 'pending');
  assert.equal(progress.retry_fingerprint, undefined);
  assert.doesNotMatch(JSON.stringify(progress), /private-provider-sentinel/);
  assert.doesNotMatch(JSON.stringify(s.events), /private-provider-sentinel/);
});

it('retries repeated pre-send watcher contention without consuming provider attempts or duplicating sends', async (t) => {
  const s = await setup(t);
  await s.enroll(s.f);
  const pending = await s.submit(s.f);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let blocked = true;
  let watcherReads = 0;
  s.dependencies.createRuntime = (env) => {
    const app = createRuntime(env);
    if (!env?.BINDING_REVIEW_PROJECT_ID) {
      const read = app.storage.reviewWatchers!.bind(app.storage);
      app.storage.reviewWatchers = async (projectId) => {
        const watchers = await read(projectId);
        // The fourth authorization check is immediately before the provider send.
        if (++watcherReads === 4 && blocked)
          return [...watchers, { ...watchers[0]!, instance_id: randomUUID(), active: true }];
        return watchers;
      };
    }
    return app;
  };
  const host = await s.host();
  for (let waits = 0; waits < 5; waits++) {
    watcherReads = 0;
    assert.deepEqual(await host.runOnce(), { projects: 1, issues: 1 });
    assert.equal(s.events.at(-1)?.code, 'REVIEW_WATCHER_BUSY');
    assert.equal(s.launches(), 0);
    assert.equal((await s.f.read(pending.ticket.id)).ticket.status, 'in_review');
    const ledger = new DatabaseSync(s.config.ledger, { readOnly: true });
    try {
      const row = ledger
        .prepare('SELECT attempts,retry_at_ms FROM review_dispatch WHERE submission_id=?')
        .get(pending.submission.id);
      assert.equal(row!.attempts, 0);
      assert.ok(Number(row!.retry_at_ms) > Date.now());
    } finally {
      ledger.close();
    }
    t.mock.timers.tick(61_000);
    s.f.clock.now = new Date();
  }
  blocked = false;
  watcherReads = 0;
  assert.deepEqual(await host.runOnce(), { projects: 1, issues: 0 });
  assert.equal(s.launches(), 1);
  assert.equal((await s.f.read(pending.ticket.id)).ticket.status, 'done');
  await host.close();
  const restarted = await s.host();
  await restarted.runOnce();
  assert.equal(s.launches(), 1);
  assert.equal(
    (await s.adapters.storage.find('reviews', { where: { submission_id: pending.submission.id } })).length,
    1,
  );
});

it('keeps actual provider launch failures bounded after pre-send admission succeeds', async (t) => {
  const s = await setup(t);
  await s.enroll(s.f);
  const pending = await s.submit(s.f);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  s.onReview(async () => {
    throw new ReviewLaunchError({ code: 'EACCES', message: 'fake provider unavailable' });
  });
  const host = await s.host();
  for (let scans = 0; scans < 5; scans++) {
    await host.runOnce();
    t.mock.timers.tick(61_000);
    s.f.clock.now = new Date();
  }
  assert.equal(s.launches(), 3);
  assert.equal((await s.f.read(pending.ticket.id)).ticket.status, 'in_review');
  assert.equal(
    (await s.adapters.storage.find('reviews', { where: { submission_id: pending.submission.id } })).length,
    0,
  );
});

it('keeps two project heartbeats current without advancing a queued submission while another review is delayed', async (t) => {
  const s = await setup(t);
  await s.enroll(s.f);
  const idle = await fixture(s.adapters);
  await s.enroll(idle);
  const [delayed, waiting] = [s.f, idle].sort((a, b) => a.project.id.localeCompare(b.project.id));
  const active = await s.submit(delayed!);
  const queued = await s.submit(waiting!);
  const launched = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  s.onReview(async (input) => {
    if (input.includes(active.ticket.key)) {
      launched.resolve();
      await release.promise;
    }
  });
  let clock = Date.now();
  const prior = await s.adapters.storage.reviewDispatch!(delayed!.project.id);
  await s.adapters.storage.heartbeatReviewDispatch!(
    delayed!.project.id,
    prior!.generation,
    new Date(clock).toISOString(),
    'PROVIDER_UNAVAILABLE',
  );
  Object.assign(s.dependencies, { now: () => clock });
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: clock });
  const host = await s.host();
  const running = host.runOnce();
  try {
    await launched.promise;
    const started = (await delayed!.read(active.ticket.id)).review_progress;
    assert.equal(started.state, 'reviewing');
    const before = (await waiting!.read(queued.ticket.id)).review_progress;
    assert.equal(before.state, 'queued');
    assert.equal(before.last_progress_at, null);
    for (let tick = 0; tick < 13; tick++) {
      clock += 5_000;
      delayed!.clock.now = waiting!.clock.now = new Date(clock);
      t.mock.timers.tick(5_000);
      await new Promise((resolve) => setImmediate(resolve));
    }
    for (const project of [s.f.project, idle.project]) {
      const health = await s.adapters.storage.reviewDispatch!(project.id);
      assert.equal(health!.heartbeat_at, new Date(clock).toISOString());
      if (project.id === delayed!.project.id) assert.equal(health!.issue, 'PROVIDER_UNAVAILABLE');
    }
    const during = (await delayed!.read(active.ticket.id)).review_progress;
    assert.equal(during.state, 'reviewing');
    assert.equal(during.last_progress_at, started.last_progress_at);
    assert.deepEqual((await waiting!.read(queued.ticket.id)).review_progress, before);
  } finally {
    release.resolve();
    await running;
  }
  for (const [project, submitted] of [
    [delayed!, active],
    [waiting!, queued],
  ] as const) {
    const recorded = (await project.read(submitted.ticket.id)).review_progress;
    assert.equal(recorded.state, 'recorded', JSON.stringify({ recorded, events: s.events }));
    assert.equal(recorded.submission_id, submitted.submission.id);
  }
});

it('reports paginated, native and unavailable evidence without sending it to a provider', async (t) => {
  const s = await setup(t);
  await s.enroll(s.f);
  const native = await s.submit(s.f, [`execution:${s.f.project.id}:${s.f.project.id}:result`]);
  const ambiguous = await s.submit(s.f, ['.review-evidence']);
  const unavailable = await s.submit(s.f, ['.review-evidence/absent-parent/receipt.txt']);
  const large = await s.f.ticket({ criteria: Array.from({ length: 50 }, (_, i) => `Check ${i}.`) });
  const claim = (await s.f.call(s.f.worker.id, 'work_claim', {
    ticket_id: large.id,
    include_context: false,
  })) as any;
  const detail = await s.f.read(large.id);
  await s.f.call(s.f.worker.id, 'ticket_submit', {
    ticket_id: large.id,
    claim_token: claim.claim.token,
    expected_revision: detail.ticket.revision,
    summary: 'Large evidence requires explicit pagination.',
    evidence: detail.criteria.map((criterion: { id: string }) => ({
      criterion_id: criterion.id,
      result: 'pass',
      summary: 'Check passed.',
      references: Array.from({ length: 20 }, () => 'https://evidence.example/' + 'x'.repeat(1850)),
    })),
  });
  const host = await s.host();
  await host.runOnce();
  assert.equal(s.launches(), 0);
  for (const submitted of [ambiguous, unavailable]) {
    const progress = (await s.f.read(submitted.ticket.id)).review_progress;
    assert.equal(progress.state, 'awaiting_human_action');
    assert.equal(progress.reason, 'evidence_ambiguous');
    assert.equal(progress.next.operation, 'ticket_history');
    assert.doesNotMatch(JSON.stringify(progress), /absent-parent|receipt.txt|https:\/\/evidence/);
  }
  const execution = (await s.f.read(native.ticket.id)).review_progress;
  assert.equal(execution.reason, 'execution_evidence');
  assert.equal(execution.next.operation, 'artifact_read');
  const paged = (await s.f.read(large.id)).review_progress;
  assert.equal(paged.reason, 'evidence_paged');
  assert.equal(paged.next.operation, 'ticket_history');
  assert.ok(paged.next.evidence_offset > 0 && paged.next.evidence_offset < 50);
});

it('retries a saved verdict after restart without a second provider and resolves a lost recording acknowledgement from storage', async (t) => {
  for (const lostAcknowledgement of [false, true]) {
    const s = await setup(t);
    await s.enroll(s.f);
    const pending = await s.submit(s.f);
    let interrupted = false;
    Object.assign(s.dependencies, {
      createRuntime(env: NodeJS.ProcessEnv) {
        const app = createRuntime(env);
        const execute = app.execute.bind(app);
        app.execute = async (actor, operation, input) => {
          if (operation === 'ticket_review' && !interrupted) {
            interrupted = true;
            if (lostAcknowledgement) await execute(actor, operation, input);
            throw Object.assign(new Error('private-recording-failure'), { code: 'RECORDING_TEST_FAILURE' });
          }
          return execute(actor, operation, input);
        };
        return app;
      },
    });
    let host = await s.host();
    await host.runOnce();
    const progress = (await s.f.read(pending.ticket.id)).review_progress;
    assert.equal(progress.state, lostAcknowledgement ? 'recorded' : 'unable_to_dispatch');
    assert.equal(progress.reason, lostAcknowledgement ? 'review_recorded' : 'recording_failed');
    assert.equal(progress.decision, 'approve');
    assert.ok(progress.last_progress_at);
    assert.doesNotMatch(JSON.stringify(progress), /private-recording-failure/);
    assert.equal(s.launches(), 1);
    await host.close();
    host = await s.host();
    await host.runOnce();
    assert.equal(s.launches(), 1);
    const recorded = (await s.f.read(pending.ticket.id)).review_progress;
    assert.equal(recorded.state, 'recorded');
    assert.equal(recorded.submission_id, pending.submission.id);
    assert.equal(
      (await s.adapters.storage.find('reviews', { where: { submission_id: pending.submission.id } })).length,
      1,
    );
  }
});

it('revokes an in-flight result and reviews afresh after re-enrollment instead of replaying its decision', async (t) => {
  const s = await setup(t);
  await s.enroll(s.f);
  const pending = await s.submit(s.f);
  const before = await s.adapters.storage.reviewDispatch!(s.f.project.id);
  s.onReview(async () => {
    await s.f.call(s.f.admin.id, 'project_dispatcher_register', { review_dispatch: 'manual' });
    await s.f.call(
      s.f.admin.id,
      'project_dispatcher_register',
      await explicitReviewRoute((name, args) => s.f.app.execute(s.f.admin.id, name, args), {
        project_id: s.f.project.id,
        review_dispatch: 'automatic',
        dispatch_target: 'local',
      }),
    );
  });
  const host = await s.host();
  await host.runOnce();
  assert.equal((await s.f.read(pending.ticket.id)).ticket.status, 'in_review');
  const after = await s.adapters.storage.reviewDispatch!(s.f.project.id);
  assert.notEqual(after!.generation, before!.generation);
  assert.equal(after!.heartbeat_at, null);
  await host.close();
  s.onReview(async () => {});
  const restarted = await s.host();
  await restarted.runOnce();
  assert.equal(s.launches(), 2);
  assert.equal((await s.f.read(pending.ticket.id)).ticket.status, 'done');
  assert.equal(
    (await s.adapters.storage.find('reviews', { where: { submission_id: pending.submission.id } })).length,
    1,
  );
});

it('captures the operator PostgreSQL database once for discovery and scoped runtimes', async (t) => {
  const s = await setup(t);
  await s.enroll(s.f);
  const pending = await s.submit(s.f);
  const previous = process.env.DATABASE_URL;
  const selected = 'postgres://operator-selected.invalid/tickets';
  process.env.DATABASE_URL = selected;
  t.after(() => {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  });
  const environments: NodeJS.ProcessEnv[] = [];
  const host = await createReviewHost(
    { ...s.config, storageAdapter: 'postgres' },
    {
      ...s.dependencies,
      createRuntime(environment: NodeJS.ProcessEnv) {
        environments.push({ ...environment });
        return createRuntime({ ...environment, STORAGE_ADAPTER: 'sqlite', SQLITE_PATH: s.config.sqlite });
      },
    },
  );
  try {
    process.env.DATABASE_URL = 'postgres://different.invalid/tickets';
    await host.runOnce();
    assert.equal((await s.f.read(pending.ticket.id)).ticket.status, 'done');
    assert.equal(environments.length, 2);
    assert.ok(
      environments.every(
        (environment) => environment.STORAGE_ADAPTER === 'postgres' && environment.DATABASE_URL === selected,
      ),
    );
    assert.ok(environments[1]!.BINDING_REVIEW_GENERATION);
  } finally {
    await host.close();
  }
});

it('rejects project-owned host configuration, executables, database and ledger paths', async (t) => {
  const s = await setup(t);
  const controlled = join(s.workspaceRoot, 'controlled.bin');
  await writeFile(controlled, 'project-controlled');
  for (const key of ['runtime', 'codexPath', 'sqlite', 'ledger']) {
    await assert.rejects(
      createReviewHost({ ...s.config, [key]: controlled }, s.dependencies),
      /outside target workspaces/,
    );
  }
  const configFile = join(s.workspaceRoot, 'host.json');
  await writeFile(configFile, JSON.stringify(s.config));
  await assert.rejects(
    main(['--config', configFile, '--check'], s.dependencies),
    /outside target workspaces/,
  );
  assert.equal(s.launches(), 0);
});
