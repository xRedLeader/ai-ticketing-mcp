import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { it } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createSqliteAdapters } from '../src/adapters/sqlite.js';
import { createApplication } from '../src/application.js';
import type { Project } from '../src/contracts.js';
import { createMcpServer } from '../src/mcp.js';
import { profileOperations } from '../src/profiles.js';
import { schemas } from '../src/schemas.js';
import { fixture, hasCode } from '../src/testing/contracts.js';
import { explicitReviewRoute, reviewConsent } from './fixtures/review-route.js';

async function withFixture(work: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'ticketing-project-dispatcher-'));
  const adapters = createSqliteAdapters(join(directory, 'tickets.sqlite'));
  try {
    await adapters.storage.migrate();
    const f = await fixture(adapters);
    const call = f.call;
    f.call = async (actorId, operation, input = {}) =>
      call(
        actorId,
        operation,
        input.review_dispatch === 'automatic'
          ? await explicitReviewRoute((name, args) => f.app.execute(actorId, name, args), {
              project_id: f.project.id,
              ...input,
            })
          : input,
      );
    await work(f);
  } finally {
    await adapters.search.close();
    await adapters.storage.close();
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    assert.ok(basename(directory).startsWith('ticketing-project-dispatcher-'));
    await rm(directory, { recursive: true });
  }
}

const automatic = { review_dispatch: 'automatic', dispatch_target: 'local-review', ...reviewConsent };
async function selectAgent(f: Awaited<ReturnType<typeof fixture>>) {
  await f.call(f.admin.id, 'member_set', { actor_id: f.other.id, role: 'verifier' });
  return f.call(f.admin.id, 'project_update', {
    expected_revision: f.project.revision,
    reviewer_actor_id: f.other.id,
  }) as Promise<Project>;
}

it('exposes dispatcher enrollment only in full profile and accepts aliases rather than commands', () => {
  for (const [profile, operations] of Object.entries(profileOperations)) {
    assert.equal(operations.includes('project_dispatcher_register'), profile === 'full');
    assert.equal(operations.includes('review_retry'), profile === 'full');
  }
  const input = { project_id: randomUUID(), idempotency_key: randomUUID(), ...automatic };
  assert.equal(schemas.project_dispatcher_register.safeParse(input).success, true);
  for (const dispatch_target of ['', 'Local', '../review', 'review --unsafe', 'x'.repeat(65)])
    assert.equal(schemas.project_dispatcher_register.safeParse({ ...input, dispatch_target }).success, false);
  assert.equal(
    schemas.project_dispatcher_register.safeParse({ ...input, dispatch_target: undefined }).success,
    false,
  );
  assert.equal(
    schemas.project_dispatcher_register.safeParse({ ...input, review_dispatch: 'manual' }).success,
    false,
  );
  const create = { key: 'NEW', name: 'New project', idempotency_key: randomUUID() };
  assert.equal(schemas.project_create.safeParse({ ...create, review_dispatch: 'automatic' }).success, false);
  assert.equal(
    schemas.project_create.safeParse({ ...create, dispatch_target: 'local-review' }).success,
    false,
  );
});

it('publishes object schemas and enforces write scope through the MCP client', async () =>
  withFixture(async (f) => {
    await selectAgent(f);
    const scopes = new Set(['ticketing:read']);
    const server = createMcpServer(f.app, { actorId: f.admin.id, scopes }, 'full');
    const client = new Client({ name: 'dispatcher-enrollment-test', version: '1' });
    const [front, back] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(back);
      await client.connect(front);
      const catalog = await client.listTools();
      for (const name of ['project_create', 'project_dispatcher_register', 'review_retry']) {
        const tool = catalog.tools.find((tool) => tool.name === name)!;
        assert.equal(tool.inputSchema.type, 'object');
        assert.equal(tool.outputSchema?.type, 'object');
        assert.equal(tool.annotations?.readOnlyHint, false);
      }
      const request = {
        name: 'project_dispatcher_register',
        arguments: await explicitReviewRoute((name, args) => f.app.execute(f.admin.id, name, args), {
          project_id: f.project.id,
          idempotency_key: randomUUID(),
          ...automatic,
        }),
      };
      const denied = await client.callTool(request);
      assert.equal((denied.structuredContent as any).error.code, 'INSUFFICIENT_SCOPE');
      const deniedRetry = await client.callTool({
        name: 'review_retry',
        arguments: {
          project_id: f.project.id,
          ticket_id: randomUUID(),
          submission_id: randomUUID(),
          expected_revision: 1,
          retry_fingerprint: 'f'.repeat(64),
          idempotency_key: randomUUID(),
        },
      });
      assert.equal((deniedRetry.structuredContent as any).error.code, 'INSUFFICIENT_SCOPE');
      assert.equal(await f.storage.reviewDispatch!(f.project.id), null);
      scopes.add('ticketing:write');
      const enrolled = await client.callTool(request);
      assert.equal((enrolled.structuredContent as any).data.review_dispatch.mode, 'automatic');
      const read = await client.callTool({ name: 'project_get', arguments: { project_id: f.project.id } });
      assert.equal((read.structuredContent as any).data.review_dispatch.target, 'local-review');
    } finally {
      await client.close();
      await server.close();
    }
  }));

it('defaults to manual and atomically creates automatic enrollment only for selected agent reviewers', async () =>
  withFixture(async (f) => {
    const read = (await f.app.execute(f.admin.id, 'project_get', { project_id: f.project.id })) as any;
    assert.deepEqual(read.review_dispatch, { mode: 'manual' });
    const create = await explicitReviewRoute((name, args) => f.app.execute(f.admin.id, name, args), {
      key: 'AUTO',
      name: 'Enrolled project',
      reviewer_actor_id: f.other.id,
      idempotency_key: randomUUID(),
      ...automatic,
    });
    await assert.rejects(f.app.execute(f.worker.id, 'project_create', create), hasCode('FORBIDDEN'));
    await assert.rejects(
      f.app.execute(f.admin.id, 'project_create', { ...create, reviewer_actor_id: f.reviewer.id }),
      hasCode('INVALID_REVIEWER'),
    );
    assert.deepEqual(await f.storage.find('projects', { where: { key: create.key } }), []);
    const created = (await f.app.execute(f.admin.id, 'project_create', create)) as any;
    assert.deepEqual(created.review_dispatch, {
      mode: 'automatic',
      target: 'local-review',
      authority: 'binding',
      trigger: 'submission',
      provider: 'openai',
      evidence_scope: 'submission_and_project_evidence',
      backlog: 'include_pending',
      after_event_seq: 0,
      heartbeat_at: null,
      issue: null,
      stale: true,
    });
    assert.deepEqual(await f.app.execute(f.admin.id, 'project_create', create), created);
    const registration = (await f.storage.reviewDispatch!(created.id))!;
    assert.equal(registration.reviewer_id, f.other.id);
    assert.equal((await f.storage.get('members', `${created.id}:${f.other.id}`))?.role, 'verifier');
    const events = await f.storage.find('events', { where: { project_id: created.id } });
    assert.deepEqual(
      events.map((event) => event.type),
      ['project.created', 'project.dispatcher_registered'],
    );
    assert.equal(events[1]!.actor_id, f.admin.id);
    assert.equal(events[1]!.data.reviewer_actor_id, f.other.id);
    assert.equal(events[1]!.data.dispatch_target, 'local-review');
  }));

it('requires project admin, an independent policy, and the selected agent verifier for enrollment', async () =>
  withFixture(async (f) => {
    for (const actor of [f.worker, f.other, f.reviewer, f.outsider])
      await assert.rejects(f.call(actor.id, 'project_dispatcher_register', automatic), hasCode('FORBIDDEN'));
    await assert.rejects(
      f.call(f.admin.id, 'project_dispatcher_register', automatic),
      hasCode('INVALID_REVIEWER'),
    );
    const self = (await f.call(f.admin.id, 'project_update', {
      expected_revision: f.project.revision,
      policy: 'self',
    })) as Project;
    await assert.rejects(
      f.call(f.admin.id, 'project_dispatcher_register', automatic),
      hasCode('REVIEWER_REQUIRED'),
    );
    assert.equal(await f.storage.reviewDispatch!(self.id), null);
  }));

it('retains heartbeat and audit history on identical enrollment and fences new targets or manual disable', async () =>
  withFixture(async (f) => {
    await selectAgent(f);
    const input = await explicitReviewRoute((name, args) => f.app.execute(f.admin.id, name, args), {
      project_id: f.project.id,
      idempotency_key: randomUUID(),
      ...automatic,
    });
    const first = await f.app.execute(f.admin.id, 'project_dispatcher_register', input);
    const saved = (await f.storage.reviewDispatch!(f.project.id))!;
    const seq = (await f.storage.get('projects', f.project.id))!.event_seq;
    assert.equal(
      await f.storage.heartbeatReviewDispatch!(
        f.project.id,
        saved.generation,
        f.clock.now.toISOString(),
        'target unavailable',
      ),
      true,
    );
    assert.deepEqual(await f.app.execute(f.admin.id, 'project_dispatcher_register', input), first);
    const same = (await f.call(f.admin.id, 'project_dispatcher_register', automatic)) as any;
    assert.equal(same.review_dispatch.stale, false);
    assert.equal(same.review_dispatch.issue, 'target unavailable');
    assert.equal((await f.storage.reviewDispatch!(f.project.id))!.generation, saved.generation);
    assert.equal((await f.storage.get('projects', f.project.id))!.event_seq, seq);
    await assert.rejects(
      f.app.execute(f.admin.id, 'project_dispatcher_register', { ...input, dispatch_target: 'other' }),
      hasCode('IDEMPOTENCY_CONFLICT'),
    );
    f.clock.now = new Date(f.clock.now.getTime() + 60_000);
    const stale = (await f.app.execute(f.worker.id, 'project_get', { project_id: f.project.id })) as any;
    assert.equal(stale.review_dispatch.stale, true);
    assert.equal(
      stale.review_dispatch.heartbeat_at,
      saved.heartbeat_at ?? new Date(f.clock.now.getTime() - 60_000).toISOString(),
    );
    assert.equal(stale.review_dispatch.generation, undefined);
    const changed = (await f.call(f.admin.id, 'project_dispatcher_register', {
      ...automatic,
      dispatch_target: 'other',
    })) as any;
    assert.equal(changed.review_dispatch.target, 'other');
    assert.equal(changed.review_dispatch.heartbeat_at, null);
    assert.equal(changed.review_dispatch.issue, null);
    const replacement = (await f.storage.reviewDispatch!(f.project.id))!;
    assert.notEqual(replacement.generation, saved.generation);
    assert.equal(
      await f.storage.heartbeatReviewDispatch!(
        f.project.id,
        saved.generation,
        f.clock.now.toISOString(),
        null,
      ),
      false,
    );
    const disabled = await f.call(f.admin.id, 'project_dispatcher_register', { review_dispatch: 'manual' });
    assert.deepEqual(disabled, { project_id: f.project.id, review_dispatch: { mode: 'manual' } });
    assert.equal(await f.storage.reviewDispatch!(f.project.id), null);
    const disabledSeq = (await f.storage.get('projects', f.project.id))!.event_seq;
    await f.call(f.admin.id, 'project_dispatcher_register', { review_dispatch: 'manual' });
    assert.equal((await f.storage.get('projects', f.project.id))!.event_seq, disabledSeq);
  }));

it('invalidates enrollment only when reviewer or policy changes and rolls back both on failure', async () =>
  withFixture(async (f) => {
    let project = await selectAgent(f);
    await f.call(f.admin.id, 'project_dispatcher_register', automatic);
    const saved = await f.storage.reviewDispatch!(f.project.id);
    project = (await f.call(f.admin.id, 'project_update', {
      expected_revision: project.revision,
      name: 'Renamed',
      reviewer_actor_id: f.other.id,
    })) as Project;
    assert.deepEqual(await f.storage.reviewDispatch!(project.id), saved);
    const failingApp = createApplication({
      search: f.search,
      now: () => f.clock.now,
      storage: new Proxy(f.storage, {
        get(target, key) {
          if (key === 'transaction')
            return (scope: string, work: Parameters<typeof target.transaction>[1]) =>
              target.transaction(scope, (tx) =>
                work({
                  ...tx,
                  async put(table, value) {
                    if (table === 'events' && 'type' in value && value.type === 'project.updated')
                      throw new Error('injected project audit failure');
                    await tx.put(table, value);
                  },
                }),
              );
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
    });
    await assert.rejects(
      failingApp.execute(f.admin.id, 'project_update', {
        project_id: project.id,
        idempotency_key: randomUUID(),
        expected_revision: project.revision,
        reviewer_actor_id: f.reviewer.id,
      }),
      /injected project audit failure/,
    );
    assert.equal((await f.storage.get('projects', project.id))!.reviewer_actor_id, f.other.id);
    assert.deepEqual(await f.storage.reviewDispatch!(project.id), saved);
    project = (await f.call(f.admin.id, 'project_update', {
      expected_revision: project.revision,
      reviewer_actor_id: f.reviewer.id,
    })) as Project;
    assert.equal(await f.storage.reviewDispatch!(project.id), null);
    project = (await f.call(f.admin.id, 'project_update', {
      expected_revision: project.revision,
      reviewer_actor_id: f.other.id,
    })) as Project;
    await f.call(f.admin.id, 'project_dispatcher_register', automatic);
    await f.call(f.admin.id, 'project_update', { expected_revision: project.revision, policy: 'self' });
    assert.equal(await f.storage.reviewDispatch!(project.id), null);
    const events = await f.storage.find('events', {
      where: { project_id: project.id, type: 'project.dispatcher_disabled' },
    });
    assert.equal(events.length, 2);
  }));
