import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { it } from 'node:test';
import { createSqliteAdapters } from '../src/adapters/sqlite.js';
import { createApplication } from '../src/application.js';
import { fixture, hasCode } from '../src/testing/contracts.js';
// @ts-expect-error The standalone dispatcher runs directly on Node.
import {
  checkReviewDatabase,
  modelReview,
  openLedger,
  ReviewLaunchError,
  scanReviews,
} from '../examples/review-dispatch.mjs';

it('invalidates only unrecorded synthetic binding rejections on ledger upgrade', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ticketing-review-migrate-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'ledger.sqlite');
  let db = openLedger(path);
  try {
    db.exec('PRAGMA user_version=0');
    const add = db.prepare(
      'INSERT INTO review_dispatch(submission_id,state,binding_revision,decision) VALUES(?,?,?,?)',
    );
    const synthetic = JSON.stringify({
      decision: 'request_changes',
      feedback:
        'Supply a readable evidence receipt for each listed criterion. No cited receipt was available for: c1.',
    });
    add.run('pending', 'decision', 4, synthetic);
    add.run('recorded', 'finished', 4, synthetic);
    add.run('advisory', 'decision', null, synthetic);
    add.run(
      'model',
      'decision',
      4,
      JSON.stringify({ decision: 'request_changes', feedback: 'Wrong result.' }),
    );
    db.close();
    db = openLedger(path);
    assert.deepEqual(
      db
        .prepare('SELECT submission_id FROM review_dispatch ORDER BY submission_id')
        .all()
        .map((row) => row.submission_id),
      ['advisory', 'model', 'recorded'],
    );
  } finally {
    db.close();
  }
});

it('leaves an enrolled project to its supervisor without launching the legacy reviewer', async () => {
  const db = openLedger(':memory:');
  let reads = 0;
  try {
    await scanReviews({
      app: {
        async execute(_actor: string, name: string) {
          assert.equal(name, 'project_get');
          reads++;
          return { review_dispatch: { mode: 'automatic' } };
        },
      },
      db,
      projectId: 'enrolled',
      reviewerId: 'verifier',
      bindingReviews: true,
      review: assert.fail,
    });
    assert.equal(reads, 1);
  } finally {
    db.close();
  }
});

it('recovers an abruptly interrupted review and discards superseded feedback', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ticketing-review-restart-'));
  const ledgerPath = join(directory, 'review.sqlite');
  const sqlitePath = join(directory, 'tickets.sqlite');
  const adapters = createSqliteAdapters(sqlitePath);
  try {
    await adapters.storage.migrate();
    const f = await fixture(adapters);
    assert.throws(() => checkReviewDatabase(sqlitePath, f.project.id, f.reviewer.id), /registered agent/);
    assert.throws(() => checkReviewDatabase(sqlitePath, f.project.id, f.other.id), /project_update/);
    await f.call(f.admin.id, 'member_set', { actor_id: f.other.id, role: 'verifier' });
    await f.call(f.admin.id, 'project_update', {
      expected_revision: f.project.revision,
      reviewer_actor_id: f.other.id,
    });
    checkReviewDatabase(sqlitePath, f.project.id, f.other.id);
    const submit = async () => {
      const ticket = await f.ticket();
      const claim = await f.claim(ticket.id);
      return f.submit(ticket.id, claim.claim.token);
    };
    const interrupted = await submit();
    const child = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `
        import { openLedger, scanReviews } from ${JSON.stringify(new URL('../examples/review-dispatch.mjs', import.meta.url).href)};
        import { createRuntime } from ${JSON.stringify(new URL('../src/runtime.ts', import.meta.url).href)};
        const [sqlite, ledger, projectId, reviewerId] = process.argv.slice(1);
        const app = createRuntime({ STORAGE_ADAPTER: 'sqlite', SQLITE_PATH: sqlite });
        await scanReviews({ app, db: openLedger(ledger), projectId, reviewerId, now: () => 100_000,
          review() { throw new Error('review must not run before the crash'); },
          report(event) { if (event === 'started') process.exit(86); }
        });`,
        sqlitePath,
        ledgerPath,
        f.project.id,
        f.other.id,
      ],
      { timeout: 15_000, encoding: 'utf8', windowsHide: true },
    );
    assert.ifError(child.error);
    assert.equal(child.status, 86, child.stderr);

    const db = openLedger(ledgerPath);
    try {
      const ledgerState = (id: string) =>
        db.prepare('SELECT state, decision, attempts FROM review_dispatch WHERE submission_id=?').get(id);
      assert.deepEqual(
        { ...ledgerState(interrupted.submission.id) },
        {
          state: 'started',
          decision: null,
          attempts: 1,
        },
      );
      t.diagnostic('Dispatcher exited after persisting started with no decision');
      const fresh = await submit();
      let clock = 100_000;
      let supersededTicketId: string | undefined;
      const options = { app: f.app, db, projectId: f.project.id, reviewerId: f.other.id, now: () => clock };
      const scan = () =>
        scanReviews({
          ...options,
          async review({ detail }: { detail: Awaited<ReturnType<typeof f.read>> }) {
            if (detail.ticket.id === supersededTicketId) {
              await f.call(f.worker.id, 'ticket_update', {
                ticket_id: detail.ticket.id,
                expected_revision: detail.ticket.revision,
                criteria: ['New criterion after the reviewer started.'],
              });
            }
            return { decision: 'request_changes', feedback: 'Supply the current verification receipt.' };
          },
        });
      const status = async (id: string) => (await f.read(id)).ticket.status;
      for (let n = 0; n < 4; n++) {
        clock += 5_000;
        await scan();
        assert.equal(await status(interrupted.ticket.id), 'in_review');
      }
      assert.equal(await status(fresh.ticket.id), 'ready');
      t.diagnostic('Four scans left the held attempt alone while returning the new submission for changes');

      const superseded = await submit();
      supersededTicketId = superseded.ticket.id;
      clock += 10_000;
      await scan();
      assert.equal(await status(superseded.ticket.id), 'ready');
      const reviews = (await f.app.execute(f.worker.id, 'ticket_history', {
        project_id: f.project.id,
        ticket_id: superseded.ticket.id,
        kind: 'reviews',
      })) as { items: unknown[] };
      assert.deepEqual(reviews.items, []);
      t.diagnostic('Changing criteria mid-review returned the ticket to ready with no recorded review');

      assert.equal(await status(interrupted.ticket.id), 'ready');
      assert.deepEqual(
        { ...ledgerState(interrupted.submission.id) },
        {
          state: 'finished',
          decision: null,
          attempts: 2,
        },
      );
      t.diagnostic('Restarted dispatcher recovered the interrupted submission on attempt 2');
      const observations = db
        .prepare('SELECT observation FROM review_observations WHERE submission_id=?')
        .all(interrupted.submission.id)
        .map((row: any) => JSON.parse(row.observation));
      assert.equal(observations.filter((row: any) => row.type === 'attempt_started').length, 2);
      assert.equal(observations.filter((row: any) => row.type === 'attempt_interrupted').length, 1);
      assert.equal(
        observations.find((row: any) => row.type === 'attempt_interrupted').attempt_id,
        observations.find((row: any) => row.type === 'attempt_started').attempt_id,
      );

      t.mock.timers.enable({ apis: ['setInterval'] });
      const contested = await submit();
      const competingLedger = openLedger(ledgerPath);
      const launched = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const events: string[] = [];
      const running = scanReviews({
        ...options,
        db: competingLedger,
        report: (event: string) => events.push(event),
        async review() {
          launched.resolve();
          await release.promise;
          return { decision: 'request_changes', feedback: 'This old attempt lost the lease.' };
        },
      });
      try {
        await Promise.race([launched.promise, running]);
        for (let n = 0; n < 6; n++) {
          clock += 5_000;
          t.mock.timers.tick(5_000);
        }
        await scan();
        assert.equal(ledgerState(contested.submission.id)?.attempts, 1);
        assert.equal(await status(contested.ticket.id), 'in_review');
        clock += 30_000;
        await scan();
        assert.equal(await status(contested.ticket.id), 'ready');
      } finally {
        release.resolve();
        try {
          await running;
        } finally {
          competingLedger.close();
        }
      }
      assert.deepEqual(events, ['started', 'lease_lost']);
      assert.equal(ledgerState(contested.submission.id)?.attempts, 2);
      t.diagnostic(
        'Renewals protected the live attempt and the former owner lost write access after takeover',
      );
    } finally {
      db.close();
    }
  } finally {
    await adapters.search.close();
    await adapters.storage.close();
    const target = resolve(directory);
    assert.equal(dirname(target), resolve(tmpdir()));
    assert.ok(basename(target).startsWith('ticketing-review-restart-'));
    await rm(target, { recursive: true, force: true });
  }
});

it('routes a pending independent submission once and retries recording the durable decision', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ticketing-review-dispatch-'));
  const ledgerPath = join(directory, 'review.sqlite');
  let db = openLedger(ledgerPath);
  try {
    const projectId = 'project',
      reviewerId = 'astra';
    const ticket = {
      id: 'ticket',
      key: 'GAME-2',
      status: 'in_review',
      requirements_revision: 1,
      revision: 2,
    };
    let project = { policy: 'independent', reviewer_actor_id: 'other' };
    let submission = {
      id: 'submission',
      actor_id: 'worker',
      requirements_revision: 1,
      evidence: [] as { references: string[] }[],
    };
    let launches = 0;
    const recorded: Record<string, unknown>[] = [];
    const app = {
      async execute(actor: string, operation: string, input: Record<string, unknown>) {
        assert.equal(actor, reviewerId);
        assert.equal(input.project_id, projectId);
        switch (operation) {
          case 'project_get': {
            return { project, members: [{ actor_id: reviewerId, kind: 'agent', role: 'verifier' }] };
          }
          case 'ticket_list':
            return { tickets: [ticket] };
          case 'ticket_history':
            return { items: [submission] };
          case 'ticket_get':
            return { ticket };
          case 'ticket_review': {
            assert.equal(input.expected_revision, 2);
            assert.equal(input.submission_id, submission.id);
            recorded.push(input);
            if (recorded.length === 1) throw new Error('lost connection before commit');
            ticket.status = 'ready';
            return {};
          }
          default:
            throw new Error(`Unexpected operation ${operation}`);
        }
      },
    };
    const scan = () =>
      scanReviews({
        app,
        projectId,
        reviewerId,
        db,
        async review() {
          launches++;
          return { decision: 'request_changes', feedback: 'Add a pinned verification receipt.' };
        },
      });
    await scan();
    assert.equal(launches, 0);
    project = { policy: 'independent', reviewer_actor_id: reviewerId };
    const original = submission;
    submission = { ...original, actor_id: reviewerId };
    await scan();
    assert.equal(launches, 0);
    submission = { ...original, evidence: [{ references: ['execution:project:run:result'] }] };
    await scan();
    assert.equal(launches, 0);
    submission = original;
    await scan();
    db.close();
    db = openLedger(ledgerPath);
    await scan();
    await scan();
    assert.equal(launches, 1);
    assert.equal(recorded.length, 2);
    assert.deepEqual(recorded[0], recorded[1]);
    assert.equal(ticket.status, 'ready');
  } finally {
    db.close();
    await rm(ledgerPath);
    await rmdir(directory);
  }
});

it('requires a new decision after reassignment and keeps model approval advisory', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ticketing-review-reassignment-'));
  const adapters = createSqliteAdapters(join(directory, 'tickets.sqlite'));
  const db = openLedger(':memory:');
  try {
    await adapters.storage.migrate();
    const f = await fixture(adapters);
    for (const actor of [f.other, f.outsider])
      await f.call(f.admin.id, 'member_set', { actor_id: actor.id, role: 'verifier' });
    const assign = async (actorId: string) =>
      f.call(f.admin.id, 'project_update', {
        expected_revision: (await adapters.storage.get('projects', f.project.id))!.revision,
        reviewer_actor_id: actorId,
      });
    await assign(f.other.id);
    const first = await f.ticket();
    const firstClaim = await f.claim(first.id);
    const submitted = await f.submit(first.id, firstClaim.claim.token);
    const options = { app: f.app, db, projectId: f.project.id };
    await scanReviews({
      ...options,
      reviewerId: f.other.id,
      async review() {
        await assign(f.outsider.id);
        return { decision: 'request_changes', feedback: 'Former reviewer decision.' };
      },
    });
    const input = {
      ticket_id: first.id,
      expected_revision: submitted.ticket.revision,
      submission_id: submitted.submission.id,
      automatic: true,
    };
    await assert.rejects(
      f.call(f.other.id, 'ticket_review', { ...input, decision: 'request_changes', feedback: 'Stale.' }),
      hasCode('FORBIDDEN'),
    );
    await assert.rejects(
      f.call(f.outsider.id, 'ticket_review', { ...input, decision: 'approve', feedback: 'Unsupported.' }),
      hasCode('FORBIDDEN'),
    );
    let checks = 0;
    const scan = () =>
      scanReviews({
        ...options,
        reviewerId: f.outsider.id,
        async review() {
          checks++;
          return { decision: 'approve', feedback: 'Advisory recommendation.' };
        },
      });
    await scan();
    await scan();
    assert.equal(checks, 1);
    assert.equal((await f.read(first.id)).ticket.status, 'in_review');
    const saved = db
      .prepare('SELECT reviewer_id, decision FROM review_dispatch WHERE submission_id=?')
      .get(submitted.submission.id);
    assert.equal(saved?.reviewer_id, f.outsider.id);
    assert.match(String(saved?.decision), /Advisory recommendation/);
    await f.call(f.reviewer.id, 'ticket_review', {
      ticket_id: first.id,
      expected_revision: submitted.ticket.revision,
      submission_id: submitted.submission.id,
      decision: 'approve',
      feedback: 'Independently verified.',
    });
    assert.equal((await f.read(first.id)).ticket.status, 'done');
  } finally {
    db.close();
    await Promise.all([adapters.storage.close(), adapters.search.close()]);
    assert.equal(resolve(dirname(directory)), resolve(tmpdir()));
    assert.ok(basename(directory).startsWith('ticketing-review-reassignment-'));
    await rm(directory, { recursive: true });
  }
});

it('re-reviews old advice, fences changed revisions, and records one binding decision through MCP', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ticketing-review-binding-'));
  const adapters = createSqliteAdapters(join(directory, 'tickets.sqlite'));
  const path = join(directory, 'ledger.sqlite');
  let db = openLedger(path);
  try {
    await adapters.storage.migrate();
    const f = await fixture(adapters);
    await f.call(f.admin.id, 'member_set', { actor_id: f.other.id, role: 'verifier' });
    await f.call(f.admin.id, 'project_update', {
      expected_revision: f.project.revision,
      reviewer_actor_id: f.other.id,
    });
    const app = createApplication({
      storage: adapters.storage,
      search: adapters.search,
      bindingReviewProjectId: f.project.id,
    });
    const make = async () => {
      const t = await f.ticket();
      return f.submit(t.id, (await f.claim(t.id)).claim.token);
    };
    const first = await make(),
      second = await make();
    const automaticApproval = {
      project_id: f.project.id,
      ticket_id: first.ticket.id,
      expected_revision: first.ticket.revision,
      submission_id: first.submission.id,
      decision: 'approve',
      feedback: 'Fixture decision.',
      automatic: true,
      idempotency_key: 'assigned-review-guard',
    };
    await assert.rejects(
      app.execute(f.reviewer.id, 'ticket_review', automaticApproval),
      hasCode('FORBIDDEN'),
    );
    const otherProject = createApplication({
      storage: adapters.storage,
      search: adapters.search,
      bindingReviewProjectId: f.worker.id,
    });
    await assert.rejects(
      otherProject.execute(f.other.id, 'ticket_review', automaticApproval),
      hasCode('FORBIDDEN'),
    );
    let calls = 0;
    const reports: string[] = [];
    const scan = (bindingReviews: boolean, review: (input: { submission: { id: string } }) => unknown) =>
      scanReviews({
        app,
        db,
        projectId: f.project.id,
        reviewerId: f.other.id,
        bindingReviews,
        review: async (request: { submission: { id: string } }) => {
          calls++;
          return review(request);
        },
        report: (e: string) => reports.push(e),
      });
    const approve = () => ({ decision: 'approve', feedback: 'Independently verified fixture.' });
    await scan(false, approve);
    assert.equal(calls, 2);
    assert.equal((await f.read(first.ticket.id)).ticket.status, 'in_review');
    db.close();
    db = openLedger(path);
    await scan(true, async ({ submission }) => {
      if (submission.id === second.submission.id)
        await f.call(f.worker.id, 'ticket_note', {
          ticket_id: second.ticket.id,
          kind: 'comment',
          body: 'New context during review.',
        });
      return approve();
    });
    assert.equal(calls, 4);
    assert.equal((await f.read(first.ticket.id)).ticket.status, 'done');
    assert.equal((await f.read(second.ticket.id)).ticket.status, 'in_review');
    await scan(true, () => ({ decision: 'request_changes', feedback: 'Checked the revised context.' }));
    db.close();
    db = openLedger(path);
    await scan(true, assert.fail);
    assert.equal(calls, 5);
    assert.equal((await f.read(second.ticket.id)).ticket.status, 'ready');
    for (const [s, d] of [
      [first, 'approve'],
      [second, 'request_changes'],
    ] as const) {
      const reviews = await adapters.storage.find('reviews', {
        where: { submission_id: s.submission.id },
        limit: 2,
      });
      assert.equal(reviews.length, 1);
      assert.equal(reviews[0]!.decision, d);
      assert.equal(reviews[0]!.actor_id, f.other.id);
    }
    assert.equal(reports.filter((e) => e === 'recorded').length, 2);
  } finally {
    db.close();
    await Promise.all([adapters.storage.close(), adapters.search.close()]);
    assert.equal(dirname(directory), resolve(tmpdir()));
    await rm(directory, { recursive: true });
  }
});

it('sends only the bounded evidence packet to the tool-free review model', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ticketing-review-packet-'));
  const evidenceRoot = join(directory, 'evidence');
  const privateFile = join(directory, 'private.txt');
  const evidenceFile = join(evidenceRoot, 'receipt.txt');
  try {
    await mkdir(evidenceRoot);
    await writeFile(privateFile, 'workspace-only-sentinel');
    await writeFile(evidenceFile, 'allowed receipt');
    const result = await modelReview(
      { workspace: directory, evidenceRoot, apiKey: 'credential-header-sentinel' },
      {
        detail: {
          ticket: { title: 'Fixture', description: 'Review the change.' },
          criteria: [],
          blockers: [],
        },
        submission: {
          summary: 'Fixture submission',
          evidence: [{ references: [privateFile, evidenceFile] }],
        },
      },
      async (url: string, init: RequestInit) => {
        assert.equal(url, 'https://api.openai.com/v1/responses');
        assert.equal(new Headers(init.headers).get('authorization'), 'Bearer credential-header-sentinel');
        const body = JSON.parse(String(init.body));
        assert.deepEqual(body.tools, []);
        assert.equal(body.store, false);
        assert.match(body.input, /allowed receipt/);
        assert.doesNotMatch(body.input, /workspace-only-sentinel|credential-header-sentinel/);
        return Response.json({
          status: 'completed',
          output: [
            {
              type: 'message',
              content: [
                { type: 'output_text', text: '{"decision":"approve","feedback":"Fixture recommendation"}' },
              ],
            },
          ],
        });
      },
    );
    assert.deepEqual(result, { decision: 'approve', feedback: 'Fixture recommendation' });
  } finally {
    await rm(evidenceFile, { force: true });
    await rm(privateFile, { force: true });
    await rmdir(evidenceRoot);
    await rmdir(directory);
  }
});

it('revalidates authorization after packet assembly immediately before the provider send', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'review-send-guard-'));
  const evidenceRoot = join(directory, 'evidence');
  await mkdir(evidenceRoot);
  await writeFile(join(evidenceRoot, 'receipt.txt'), 'authorized receipt');
  try {
    let checked = false;
    await assert.rejects(
      modelReview(
        {
          workspace: directory,
          evidenceRoot,
          async beforeReviewSend() {
            checked = true;
            throw Object.assign(new Error('revoked'), { code: 'REVIEW_DISPATCH_REVOKED' });
          },
        },
        {
          detail: { ticket: { title: 'Review', description: 'Check receipt' }, criteria: [], blockers: [] },
          submission: { summary: 'Complete', evidence: [{ references: ['evidence/receipt.txt'] }] },
        },
        assert.fail,
      ),
      { code: 'REVIEW_DISPATCH_REVOKED' },
    );
    assert.equal(checked, true);
  } finally {
    assert.equal(dirname(directory), resolve(tmpdir()));
    await rm(directory, { recursive: true, force: true });
  }
});

it('retries launch failures within budget and recovers a current legacy failure', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ticketing-review-retry-'));
  const ledgerPath = join(directory, 'review.sqlite');
  const legacy = new DatabaseSync(ledgerPath);
  legacy.exec(`CREATE TABLE review_dispatch (submission_id TEXT PRIMARY KEY, state TEXT, decision TEXT);
    INSERT INTO review_dispatch VALUES ('legacy-failed', 'failed', NULL), ('already-approved', 'finished', NULL),
      ('legacy-started', 'started', NULL);`);
  legacy.close();
  let db = openLedger(ledgerPath);
  try {
    const reviewerId = 'astra';
    const ticket = {
      id: 'ticket',
      key: 'GAME-5',
      status: 'in_review',
      requirements_revision: 1,
      revision: 2,
    };
    const submission = { id: 'submission', actor_id: 'worker', requirements_revision: 1, evidence: [] };
    let clock = 100_000;
    let launches = 0;
    let recorded = 0;
    let failure: Error | null = new ReviewLaunchError(
      Object.assign(new Error('missing executable'), { code: 'ENOENT' }),
    );
    const log: Record<string, unknown>[] = [];
    const scan = () =>
      scanReviews({
        app: {
          async execute(_actor: string, operation: string) {
            if (operation === 'project_get')
              return {
                project: { policy: 'independent', reviewer_actor_id: reviewerId },
                members: [{ actor_id: reviewerId, kind: 'agent', role: 'verifier' }],
              };
            if (operation === 'ticket_list') return { tickets: [ticket] };
            if (operation === 'ticket_history') return { items: [submission] };
            if (operation === 'ticket_get') return { ticket };
            if (operation === 'ticket_review') {
              recorded++;
              ticket.status = 'ready';
              return {};
            }
            throw new Error(`Unexpected operation ${operation}`);
          },
        },
        db,
        projectId: 'project',
        reviewerId,
        now: () => clock,
        async review() {
          launches++;
          if (failure) throw failure;
          return { decision: 'request_changes', feedback: 'Add a complete receipt for both criteria.' };
        },
        report(_event: string, fields: Record<string, unknown>) {
          log.push(fields);
        },
      });
    await scan();
    assert.equal(log.at(-1)?.retryAt, new Date(clock + 5_000).toISOString());
    db.close();
    db = openLedger(ledgerPath);
    await scan();
    assert.equal(launches, 1);
    clock += 5_000;
    await scan();
    clock += 10_000;
    await scan();
    clock += 60_000;
    await scan();
    assert.equal(launches, 3);
    assert.equal(recorded, 0);
    assert.equal(log.at(-1)?.code, 'ENOENT');
    assert.equal(log.at(-1)?.retryAt, null);

    submission.id = 'model-failed';
    failure = new Error('Reviewer started but exited unsuccessfully');
    await scan();
    clock += 60_000;
    await scan();
    assert.equal(launches, 4);

    failure = null;
    submission.id = 'already-approved';
    await scan();
    assert.equal(launches, 4);
    submission.id = 'legacy-failed';
    await scan();
    await scan();
    assert.equal(launches, 5);
    assert.equal(recorded, 1);

    ticket.status = 'in_review';
    submission.id = 'legacy-started';
    await scan();
    assert.equal(launches, 6);
    assert.equal(recorded, 2);

    ticket.status = 'in_review';
    submission.id = 'interrupted-final-attempt';
    db.prepare(
      "INSERT INTO review_dispatch (submission_id, state, attempts, lease_expires_at_ms) VALUES (?, 'started', 3, ?)",
    ).run(submission.id, clock);
    const receipts = log.length;
    await scan();
    await scan();
    assert.equal(launches, 6);
    assert.equal(log.length, receipts + 1);
    assert.equal(log.at(-1)?.code, 'REVIEW_INTERRUPTED');
    assert.equal(log.at(-1)?.retryAt, null);
  } finally {
    db.close();
    await rm(ledgerPath);
    await rmdir(directory);
  }
});
