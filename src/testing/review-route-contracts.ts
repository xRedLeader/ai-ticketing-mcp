import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createApplication } from '../application.js';
import { createMcpServer } from '../mcp.js';
import type { ReviewWatcherObservation } from '../contracts.js';
import { fixture, hasCode, type ContractAdapters } from './contracts.js';

type Fixture = Awaited<ReturnType<typeof fixture>>;
const consent = {
  review_dispatch: 'automatic',
  dispatch_target: 'approved',
  review_authority: 'binding',
  dispatch_trigger: 'submission',
  review_provider: 'openai',
  review_evidence_scope: 'submission_and_project_evidence',
  review_backlog: 'include_pending',
};
async function select(f: Fixture) {
  await f.call(f.admin.id, 'member_set', { actor_id: f.other.id, role: 'verifier' });
  await f.call(f.admin.id, 'project_update', {
    expected_revision: f.project.revision,
    reviewer_actor_id: f.other.id,
  });
}
async function enroll(f: Fixture) {
  const input = { ...consent, project_id: f.project.id };
  const preview = (await f.app.execute(f.admin.id, 'project_dispatcher_preview', input)) as any;
  await f.call(f.admin.id, 'project_dispatcher_register', { ...input, preview_token: preview.preview_token });
  return (await f.storage.reviewDispatch!(f.project.id))!;
}
function observation(f: Fixture, changes: Partial<ReviewWatcherObservation> = {}): ReviewWatcherObservation {
  return {
    project_id: f.project.id,
    source: 'standalone',
    instance_id: randomUUID(),
    operation_id: randomUUID(),
    reviewer_id: f.other.id,
    authority: 'binding',
    state: 'healthy',
    observed_at: f.clock.now.toISOString(),
    generation: null,
    ...changes,
  };
}
const route = async (f: Fixture) =>
  ((await f.app.execute(f.worker.id, 'project_get', { project_id: f.project.id })) as any).review_route;
const advance = (f: Fixture, ms: number) => {
  f.clock.now = new Date(f.clock.now.getTime() + ms);
};

export function registerReviewRouteContractTests(name: string, factory: () => Promise<ContractAdapters>) {
  async function check(work: (f: Fixture, a: ContractAdapters) => Promise<void>) {
    const a = await factory();
    try {
      await a.storage.migrate();
      await work(await fixture(a), a);
    } finally {
      await a.dispose?.();
    }
  }
  it(`${name}: exact provider completion survives clock rollback without releasing replacement work`, () =>
    check(async (f, a) => {
      await select(f);
      const app = createApplication({ ...a, bindingReviewProjectId: f.project.id, now: () => f.clock.now });
      const first = observation(f);
      assert.equal(await app.beginReviewProvider(f.other.id, first), true);
      advance(f, 10_000);
      await f.storage.observeReviewWatcher!({
        ...first,
        operation_id: undefined,
        observed_at: f.clock.now.toISOString(),
      });
      const active = (await f.storage.reviewWatchers!(f.project.id))[0]!;
      advance(f, -20_000);
      const terminal = {
        ...first,
        state: 'offline' as const,
        active: false,
        observed_at: f.clock.now.toISOString(),
      };
      for (const invalid of [
        { ...terminal, operation_id: undefined },
        { ...terminal, instance_id: randomUUID() },
        { ...terminal, generation: randomUUID() },
        {
          ...first,
          operation_id: undefined,
          observed_at: f.clock.now.toISOString(),
          issue: 'REVIEW_FAILED' as const,
        },
      ]) {
        await f.storage.observeReviewWatcher!(invalid);
        assert.deepEqual((await f.storage.reviewWatchers!(f.project.id))[0], active);
      }
      await f.storage.observeReviewWatcher!({ ...terminal, state: 'healthy' });
      assert.equal((await f.storage.reviewWatchers!(f.project.id))[0]!.active, false);
      assert.equal((await f.storage.reviewWatchers!(f.project.id))[0]!.observed_at, active.observed_at);
      assert.equal(await app.beginReviewProvider(f.other.id, first), false);
      const second = { ...first, operation_id: randomUUID(), observed_at: f.clock.now.toISOString() };
      assert.equal(await app.beginReviewProvider(f.other.id, second), true);
      const replacement = (await f.storage.reviewWatchers!(f.project.id))[0]!;
      advance(f, 60_000);
      await f.storage.observeReviewWatcher!({ ...terminal, observed_at: f.clock.now.toISOString() });
      await f.storage.observeReviewWatcher!({
        ...first,
        active: true,
        observed_at: f.clock.now.toISOString(),
      });
      assert.deepEqual((await f.storage.reviewWatchers!(f.project.id))[0], replacement);
      advance(f, -70_000);
      await f.storage.observeReviewWatcher!({
        ...second,
        state: 'offline',
        active: false,
        observed_at: f.clock.now.toISOString(),
      });
      const finished = (await f.storage.reviewWatchers!(f.project.id))[0]!;
      assert.equal(finished.active, false);
      assert.equal(finished.state, 'offline');
      assert.equal(finished.observed_at, active.observed_at);
      const restarted = observation(f);
      assert.equal(await app.beginReviewProvider(f.other.id, restarted), true);
      assert.equal((await f.storage.reviewWatchers!(f.project.id))[0]!.operation_id, restarted.operation_id);
      assert.ok(!JSON.stringify(await route(f)).includes(restarted.operation_id!));
    }));
  it(`${name}: rollback release after revocation preserves disabled state and the exact old generation`, () =>
    check(async (f, a) => {
      await select(f);
      const enrollment = await enroll(f);
      const bound = (generation: string) =>
        createApplication({
          ...a,
          bindingReviewProjectId: f.project.id,
          bindingReviewGeneration: generation,
          now: () => f.clock.now,
        });
      const first = observation(f, { source: 'shared', generation: enrollment.generation });
      assert.equal(await bound(enrollment.generation).beginReviewProvider(f.other.id, first), true);
      advance(f, 10_000);
      await f.call(f.admin.id, 'project_dispatcher_register', { review_dispatch: 'manual' });
      const disabled = (await f.storage.reviewWatchers!(f.project.id))[0]!;
      assert.equal(disabled.active, true);
      assert.equal(disabled.state, 'disabled');
      const replacement = await enroll(f);
      advance(f, -20_000);
      await f.storage.observeReviewWatcher!({
        ...first,
        generation: replacement.generation,
        state: 'yielded',
        active: false,
        observed_at: f.clock.now.toISOString(),
      });
      assert.deepEqual((await f.storage.reviewWatchers!(f.project.id))[0], disabled);
      await f.storage.observeReviewWatcher!({
        ...first,
        state: 'yielded',
        active: false,
        observed_at: f.clock.now.toISOString(),
      });
      const released = (await f.storage.reviewWatchers!(f.project.id))[0]!;
      assert.equal(released.active, false);
      assert.equal(released.state, 'disabled');
      assert.equal(released.authority, 'none');
      assert.equal(released.generation, enrollment.generation);
      assert.equal(released.observed_at, disabled.observed_at);
      const second = {
        ...first,
        generation: replacement.generation,
        operation_id: randomUUID(),
        observed_at: f.clock.now.toISOString(),
      };
      assert.equal(await bound(replacement.generation).beginReviewProvider(f.other.id, second), true);
      await f.call(f.admin.id, 'project_dispatcher_register', { review_dispatch: 'manual' });
      advance(f, -1_000);
      await f.storage.observeReviewWatcher!({
        ...second,
        state: 'offline',
        active: false,
        observed_at: f.clock.now.toISOString(),
      });
      const shutdown = (await f.storage.reviewWatchers!(f.project.id))[0]!;
      assert.equal(shutdown.active, false);
      assert.equal(shutdown.state, 'disabled');
      assert.equal(shutdown.authority, 'none');
      assert.equal(shutdown.observed_at, disabled.observed_at);
      const next = await enroll(f);
      const third = observation(f, { source: 'shared', generation: next.generation });
      assert.equal(await bound(next.generation).beginReviewProvider(f.other.id, third), true);
      const current = (await f.storage.reviewWatchers!(f.project.id))[0]!;
      advance(f, 90_000);
      await f.storage.observeReviewWatcher!({
        ...second,
        state: 'offline',
        active: false,
        observed_at: f.clock.now.toISOString(),
      });
      assert.deepEqual((await f.storage.reviewWatchers!(f.project.id))[0], current);
      await f.storage.observeReviewWatcher!({
        ...third,
        state: 'healthy',
        active: false,
        observed_at: f.clock.now.toISOString(),
      });
      advance(f, -100_000);
      await f.call(f.admin.id, 'project_dispatcher_register', { review_dispatch: 'manual' });
      const idleDisabled = (await f.storage.reviewWatchers!(f.project.id))[0]!;
      assert.equal(idleDisabled.state, 'disabled');
      assert.equal(idleDisabled.active, false);
      assert.equal(idleDisabled.authority, 'none');
      assert.equal((await route(f)).health, 'disabled');
    }));
  it(`${name}: member MCP reads unknown, GAME binding and WCRAFT advisory without exposing watcher identity`, () =>
    check(async (f) => {
      await select(f);
      const server = createMcpServer(
        f.app,
        { actorId: f.worker.id, scopes: new Set(['ticketing:read']) },
        'full',
      );
      const client = new Client({ name: 'review-route', version: '1' });
      const [front, back] = InMemoryTransport.createLinkedPair();
      await server.connect(back);
      await client.connect(front);
      try {
        const read = async () => {
          const result = await client.callTool({
            name: 'project_get',
            arguments: { project_id: f.project.id },
          });
          assert.ok(!result.isError, JSON.stringify(result.content));
          return (result.structuredContent as { data: any }).data;
        };
        assert.deepEqual((await read()).review_route, {
          source: 'unknown',
          authority: 'unknown',
          health: 'unknown',
          observed_at: null,
        });
        assert.deepEqual(await f.storage.reviewWatchers!(f.project.id), []);
        const game = observation(f);
        await f.storage.observeReviewWatcher!(game);
        const binding = await read();
        assert.equal(binding.project.reviewer_actor_id, f.other.id);
        assert.deepEqual(binding.review_route, {
          source: 'standalone',
          authority: 'binding',
          health: 'healthy',
          observed_at: game.observed_at,
        });
        assert.deepEqual(binding.review_dispatch, { mode: 'manual' });
        await f.storage.observeReviewWatcher!({ ...game, authority: 'advisory' });
        assert.deepEqual((await read()).review_route, {
          source: 'standalone',
          authority: 'advisory',
          health: 'healthy',
          observed_at: game.observed_at,
          request_changes: 'binding',
        });
        assert.equal(await f.storage.reviewDispatch!(f.project.id), null);
        assert.ok(!JSON.stringify(binding.review_route).includes(game.instance_id));
        assert.deepEqual(Object.keys(binding.review_route).sort(), [
          'authority',
          'health',
          'observed_at',
          'source',
        ]);
        await assert.rejects(
          f.app.execute(f.outsider.id, 'project_get', { project_id: f.project.id }),
          hasCode('FORBIDDEN'),
        );
      } finally {
        await client.close();
        await server.close();
      }
    }));
  it(`${name}: standalone observations distinguish stale, offline, disabled, restarted and conflicting reviewers`, () =>
    check(async (f) => {
      await select(f);
      const watcher = observation(f);
      await f.storage.observeReviewWatcher!(watcher);
      advance(f, 60_001);
      assert.equal((await route(f)).health, 'stale');
      await f.storage.observeReviewWatcher!({
        ...watcher,
        state: 'offline',
        observed_at: f.clock.now.toISOString(),
      });
      assert.equal((await route(f)).health, 'offline');
      await f.storage.observeReviewWatcher!({
        ...watcher,
        state: 'disabled',
        observed_at: f.clock.now.toISOString(),
      });
      assert.equal((await route(f)).authority, 'none');
      assert.equal((await route(f)).health, 'disabled');
      await f.storage.observeReviewWatcher!({
        ...watcher,
        observed_at: f.clock.now.toISOString(),
        issue: 'PROVIDER_UNAVAILABLE',
      });
      assert.equal((await route(f)).health, 'blocked');
      assert.equal((await route(f)).reason, 'PROVIDER_UNAVAILABLE');
      await f.storage.observeReviewWatcher!({
        ...watcher,
        observed_at: f.clock.now.toISOString(),
        reviewer_id: f.worker.id,
      });
      assert.equal((await route(f)).health, 'conflicting');
      assert.equal((await route(f)).authority, 'unknown');
      await assert.rejects(
        f.storage.observeReviewWatcher!({ ...watcher, issue: 'C:/private/config.json' as any }),
        hasCode('INVALID_INPUT'),
      );
      assert.equal((await f.storage.reviewWatchers!(f.project.id)).length, 1);
    }));
  it(`${name}: shared consent distinguishes enrolled, healthy, blocked, offline and explicit disabled`, () =>
    check(async (f, a) => {
      await select(f);
      const enrollment = await enroll(f);
      assert.deepEqual(await route(f), {
        source: 'shared',
        authority: 'binding',
        health: 'enrolled',
        observed_at: null,
      });
      await f.storage.heartbeatReviewDispatch!(
        f.project.id,
        enrollment.generation,
        f.clock.now.toISOString(),
        null,
      );
      assert.equal((await route(f)).health, 'healthy');
      for (const issue of [
        'TARGET_NOT_AUTHORIZED',
        'REVIEWER_MISMATCH',
        'PROVIDER_UNAVAILABLE',
        'C:/private/diagnostic.log',
      ]) {
        await f.storage.heartbeatReviewDispatch!(
          f.project.id,
          enrollment.generation,
          f.clock.now.toISOString(),
          issue,
        );
        assert.equal((await route(f)).health, 'blocked');
        assert.equal((await route(f)).reason, issue.startsWith('C:') ? 'REVIEW_ROUTE_UNAVAILABLE' : issue);
      }
      advance(f, 60_001);
      assert.equal((await route(f)).health, 'stale');
      const shared = observation(f, {
        source: 'shared',
        generation: enrollment.generation,
        observed_at: f.clock.now.toISOString(),
      });
      await f.storage.observeReviewWatcher!({ ...shared, state: 'offline' });
      assert.equal((await route(f)).health, 'offline');
      await f.storage.observeReviewWatcher!({ ...shared, state: 'disabled', authority: 'none' });
      assert.ok(await f.storage.reviewDispatch!(f.project.id));
      assert.equal((await route(f)).health, 'disabled');
      assert.equal((await route(f)).authority, 'none');
      const bound = createApplication({
        ...a,
        bindingReviewProjectId: f.project.id,
        bindingReviewGeneration: enrollment.generation,
        now: () => f.clock.now,
      });
      assert.equal(await bound.beginReviewProvider(f.other.id, shared), false);
      assert.equal((await f.storage.reviewWatchers!(f.project.id))[0]!.active, false);
      await f.storage.observeReviewWatcher!(shared);
      assert.equal((await route(f)).health, 'disabled');
      await f.call(f.admin.id, 'project_dispatcher_register', { review_dispatch: 'manual' });
      assert.deepEqual(await route(f), {
        source: 'shared',
        authority: 'none',
        health: 'disabled',
        observed_at: f.clock.now.toISOString(),
      });
      advance(f, 1);
      await f.storage.observeReviewWatcher!({ ...shared, observed_at: f.clock.now.toISOString() });
      await f.storage.heartbeatReviewDispatch!(
        f.project.id,
        enrollment.generation,
        f.clock.now.toISOString(),
        null,
      );
      assert.equal((await route(f)).health, 'disabled');
      assert.equal(await f.storage.reviewDispatch!(f.project.id), null);
      const replacement = await enroll(f);
      assert.notEqual(replacement.generation, enrollment.generation);
      const current = createApplication({
        ...a,
        bindingReviewProjectId: f.project.id,
        bindingReviewGeneration: replacement.generation,
        now: () => f.clock.now,
      });
      assert.equal(
        await current.beginReviewProvider(f.other.id, {
          ...shared,
          generation: replacement.generation,
          observed_at: f.clock.now.toISOString(),
        }),
        true,
      );
    }));
  it(`${name}: watcher ownership preserves active calls across heartbeats, restarts and old observations`, () =>
    check(async (f, a) => {
      await select(f);
      const app = createApplication({ ...a, bindingReviewProjectId: f.project.id, now: () => f.clock.now });
      const owner = observation(f);
      const contender = observation(f);
      const starts = await Promise.all([
        app.beginReviewProvider(f.other.id, owner),
        app.beginReviewProvider(f.other.id, contender),
      ]);
      assert.equal(starts.filter(Boolean).length, 1);
      const active = (await f.storage.reviewWatchers!(f.project.id))[0]!;
      const current = { ...owner, instance_id: active.instance_id, operation_id: active.operation_id };
      advance(f, 1);
      await f.storage.observeReviewWatcher!({ ...current, observed_at: f.clock.now.toISOString() });
      assert.equal((await f.storage.reviewWatchers!(f.project.id))[0]!.active, true);
      await f.storage.observeReviewWatcher!({
        ...current,
        state: 'offline',
        active: false,
        operation_id: undefined,
      });
      assert.equal((await f.storage.reviewWatchers!(f.project.id))[0]!.active, true);
      await f.storage.observeReviewWatcher!({
        ...contender,
        instance_id: randomUUID(),
        state: 'offline',
        active: false,
        observed_at: f.clock.now.toISOString(),
      });
      assert.equal((await f.storage.reviewWatchers!(f.project.id))[0]!.active, true);
      await f.storage.observeReviewWatcher!({
        ...contender,
        instance_id: randomUUID(),
        observed_at: f.clock.now.toISOString(),
      });
      assert.equal((await route(f)).health, 'conflicting');
      advance(f, 60_001);
      assert.equal(await app.beginReviewProvider(f.other.id, contender), false);
      await f.storage.observeReviewWatcher!({
        ...current,
        state: 'offline',
        active: false,
        observed_at: f.clock.now.toISOString(),
      });
      assert.equal(
        await app.beginReviewProvider(f.other.id, { ...contender, observed_at: f.clock.now.toISOString() }),
        true,
      );
    }));
  it(`${name}: shared cutover waits for the exact standalone call and revoked generations never dispatch`, () =>
    check(async (f, a) => {
      await select(f);
      const standaloneApp = createApplication({
        ...a,
        bindingReviewProjectId: f.project.id,
        now: () => f.clock.now,
      });
      const standalone = observation(f);
      assert.equal(await standaloneApp.beginReviewProvider(f.other.id, standalone), true);
      const enrollment = await enroll(f);
      const sharedApp = createApplication({
        ...a,
        bindingReviewProjectId: f.project.id,
        bindingReviewGeneration: enrollment.generation,
        now: () => f.clock.now,
      });
      const shared = observation(f, { source: 'shared', generation: enrollment.generation });
      assert.equal((await route(f)).health, 'conflicting');
      advance(f, 120_000);
      assert.equal(await sharedApp.beginReviewProvider(f.other.id, shared), false);
      assert.equal(await standaloneApp.beginReviewProvider(f.other.id, standalone), false);
      await f.storage.observeReviewWatcher!({
        ...standalone,
        state: 'yielded',
        active: false,
        observed_at: f.clock.now.toISOString(),
      });
      assert.equal(await sharedApp.beginReviewProvider(f.other.id, shared), true);
      await f.call(f.admin.id, 'project_dispatcher_register', { review_dispatch: 'manual' });
      assert.equal(
        (await f.storage.reviewWatchers!(f.project.id)).find((row) => row.source === 'shared')!.active,
        true,
      );
      assert.equal(await sharedApp.beginReviewProvider(f.other.id, shared), false);
      assert.equal(
        (await f.storage.reviewWatchers!(f.project.id)).find((row) => row.source === 'shared')!.active,
        true,
      );
      assert.equal((await route(f)).health, 'disabled');
      advance(f, 1);
      await f.storage.observeReviewWatcher!({
        ...shared,
        state: 'yielded',
        active: false,
        observed_at: f.clock.now.toISOString(),
      });
      assert.equal(
        (await f.storage.reviewWatchers!(f.project.id)).find((row) => row.source === 'shared')!.active,
        false,
      );
      assert.equal((await route(f)).health, 'disabled');
      assert.equal(await sharedApp.beginReviewProvider(f.other.id, shared), false);
      assert.equal(await sharedApp.beginReviewProvider(f.other.id, standalone), false);
      assert.equal((await f.storage.reviewWatchers!(f.project.id)).length, 2);
    }));
}
