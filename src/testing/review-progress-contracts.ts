import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createMcpServer } from '../mcp.js';
import type { Policy, ReviewProgressObservation, ReviewWatcherObservation } from '../contracts.js';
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
async function enroll(f: Fixture, changes: Record<string, unknown> = {}) {
  const input = { ...consent, project_id: f.project.id, ...changes };
  const preview = (await f.app.execute(f.admin.id, 'project_dispatcher_preview', input)) as any;
  await f.call(f.admin.id, 'project_dispatcher_register', { ...input, preview_token: preview.preview_token });
  return (await f.storage.reviewDispatch!(f.project.id))!;
}
async function pending(f: Fixture, shared = true) {
  await f.call(f.admin.id, 'member_set', { actor_id: f.other.id, role: 'verifier' });
  await f.call(f.admin.id, 'project_update', {
    expected_revision: f.project.revision,
    reviewer_actor_id: f.other.id,
  });
  const enrollment = shared
    ? await enroll(f, f.project.policy === 'human' ? { review_authority: 'advisory' } : {})
    : null;
  const watcher: ReviewWatcherObservation = {
    project_id: f.project.id,
    source: shared ? 'shared' : 'standalone',
    instance_id: randomUUID(),
    reviewer_id: f.other.id,
    authority: f.project.policy === 'human' ? 'advisory' : 'binding',
    state: 'healthy',
    observed_at: f.clock.now.toISOString(),
    generation: enrollment?.generation ?? null,
  };
  await f.storage.observeReviewWatcher!(watcher);
  const ticket = await f.ticket();
  const claim = await f.claim(ticket.id);
  const { submission } = await f.submit(ticket.id, claim.claim.token);
  const detail = await f.read(ticket.id);
  const observation: ReviewProgressObservation = {
    project_id: f.project.id,
    ticket_id: ticket.id,
    submission_id: submission.id,
    requirements_revision: submission.requirements_revision,
    ticket_revision: detail.ticket.revision,
    source: watcher.source,
    instance_id: watcher.instance_id,
    reviewer_id: f.other.id,
    generation: watcher.generation,
    attempt_id: randomUUID(),
    state: 'reviewing',
    reason: 'review_started',
    observed_at: f.clock.now.toISOString(),
    progress_at: f.clock.now.toISOString(),
    lease_expires_at: new Date(f.clock.now.getTime() + 60_000).toISOString(),
    decision: null,
    review_id: null,
    evidence_offset: null,
  };
  return {
    ticket,
    submission,
    watcher,
    observation,
    read: async () => (await f.read(ticket.id)).review_progress,
    publish: (changes: Partial<ReviewProgressObservation> = {}) =>
      f.storage.observeReviewProgress!({ ...observation, ...changes }),
  };
}
const advance = (f: Fixture, ms: number) => {
  f.clock.now = new Date(f.clock.now.getTime() + ms);
};

export function registerReviewProgressContractTests(name: string, factory: () => Promise<ContractAdapters>) {
  async function check(
    work: (f: Fixture, a: ContractAdapters) => Promise<void>,
    policy: Policy = 'independent',
  ) {
    const a = await factory();
    try {
      await a.storage.migrate();
      await work(await fixture(a, policy), a);
    } finally {
      await a.dispose?.();
    }
  }
  it(`${name}: MCP ticket/context show exact queued and reviewing progress without treating heartbeats as progress`, () =>
    check(async (f) => {
      const p = await pending(f);
      const client = new Client({ name: 'review-progress', version: '1' });
      const server = createMcpServer(
        f.app,
        { actorId: f.worker.id, scopes: new Set(['ticketing:read']) },
        'full',
      );
      const [front, back] = InMemoryTransport.createLinkedPair();
      await server.connect(back);
      await client.connect(front);
      try {
        const read = async (operation: string, extra = {}) => {
          const result = await client.callTool({
            name: operation,
            arguments: { project_id: f.project.id, ticket_id: p.ticket.id, ...extra },
          });
          assert.ok(!result.isError, JSON.stringify(result.content));
          return (result.structuredContent as { data: any }).data;
        };
        const queued = (await read('ticket_get')).review_progress;
        assert.deepEqual(queued, {
          submission_id: p.submission.id,
          requirements_revision: p.submission.requirements_revision,
          state: 'queued',
          reason: 'pending',
          last_progress_at: null,
          next: { role: 'dispatcher', actor_id: f.other.id },
        });
        const before = await read('ticket_context');
        assert.deepEqual(before.review_progress, queued);
        assert.equal(await p.publish({ begin_attempt: true }), true);
        const started = await read('ticket_context', { if_none_match: before.fingerprint });
        assert.equal(started.not_modified, false);
        assert.equal(started.review_progress.state, 'reviewing');
        assert.equal(started.review_progress.last_progress_at, p.observation.progress_at);
        const ticketRevision = (await f.read(p.ticket.id)).ticket.revision;
        advance(f, 20_000);
        await f.storage.observeReviewWatcher!({ ...p.watcher, observed_at: f.clock.now.toISOString() });
        assert.equal(
          await p.publish({
            observed_at: f.clock.now.toISOString(),
            lease_expires_at: new Date(f.clock.now.getTime() + 60_000).toISOString(),
          }),
          true,
        );
        assert.equal(
          (await read('ticket_context', { if_none_match: started.fingerprint })).not_modified,
          true,
        );
        assert.equal((await f.read(p.ticket.id)).ticket.revision, ticketRevision);
        advance(f, 60_001);
        const expired = await read('ticket_context', { if_none_match: started.fingerprint });
        assert.equal(expired.not_modified, false);
        assert.equal(expired.review_progress.reason, 'review_interrupted');
        assert.equal(expired.review_progress.last_progress_at, p.observation.progress_at);
        assert.deepEqual(expired.review_progress.next, { role: 'operator', operation: 'project_get' });
      } finally {
        await client.close();
        await server.close();
      }
    }));
  it(`${name}: evidence and reviewer blockers expose safe recovery operations, never diagnostic content`, () =>
    check(async (f) => {
      const p = await pending(f);
      for (const [reason, operation] of [
        ['evidence_paged', 'ticket_history'],
        ['execution_evidence', 'artifact_read'],
        ['evidence_ambiguous', 'ticket_history'],
        ['reviewer_conflict', 'project_update'],
      ] as const) {
        assert.equal(
          await p.publish({
            state: 'awaiting_human_action',
            reason,
            evidence_offset: reason === 'evidence_paged' ? 20 : null,
          }),
          true,
        );
        const progress = await p.read();
        assert.equal(progress.state, 'awaiting_human_action');
        assert.equal(progress.reason, reason);
        assert.equal(progress.next.operation, operation);
        if (reason === 'reviewer_conflict') assert.equal(progress.next.role, 'project_admin');
        if (reason === 'evidence_paged') assert.equal(progress.next.evidence_offset, 20);
        assert.deepEqual(Object.keys(progress).sort(), [
          'last_progress_at',
          'next',
          'reason',
          'requirements_revision',
          'state',
          'submission_id',
        ]);
      }
      await assert.rejects(p.publish({ reason: 'private provider output' as any }));
      await assert.rejects(
        f.storage.observeReviewProgress!({ ...p.observation, feedback: 'private evidence sentinel' } as any),
      );
      await assert.rejects(p.publish({ attempt_id: null }));
      await assert.rejects(p.publish({ begin_attempt: true, state: 'queued' }));
      await p.publish({ state: 'unable_to_dispatch', reason: 'provider_unavailable' });
      assert.equal((await p.read()).reason, 'provider_unavailable');
      const blockedAt = (await p.read()).last_progress_at;
      advance(f, 5_000);
      await p.publish({
        state: 'unable_to_dispatch',
        reason: 'provider_unavailable',
        observed_at: f.clock.now.toISOString(),
        progress_at: f.clock.now.toISOString(),
      });
      assert.equal((await p.read()).last_progress_at, blockedAt, 'polling the same blocker is not progress');
      assert.equal(
        await p.publish({ state: 'queued', reason: 'verdict_saved' }),
        false,
        'an older observation cannot replace the current state',
      );
      assert.doesNotMatch(
        JSON.stringify(await f.read(p.ticket.id)),
        /private evidence sentinel|private provider output/,
      );
    }));
  it(`${name}: only admins can queue one retry of an exact failed attempt without changing its revision`, () =>
    check(async (f) => {
      const p = await pending(f);
      const request = {
        ticket_id: p.ticket.id,
        submission_id: p.submission.id,
        expected_revision: p.observation.ticket_revision,
        retry_fingerprint: 'f'.repeat(64),
      };
      const retry = (changes = {}, actor = f.admin.id) =>
        f.call(actor, 'review_retry', { ...request, ...changes });
      const denied = hasCode('REVIEW_RETRY_UNAVAILABLE');
      await p.publish({ begin_attempt: true });
      await assert.rejects(retry(), denied);
      await p.publish({
        state: 'unable_to_dispatch',
        reason: 'recording_failed',
        decision: 'approve',
        lease_expires_at: null,
      });
      await assert.rejects(retry(), denied);
      await p.publish({ state: 'unable_to_dispatch', reason: 'review_failed', lease_expires_at: null });
      const failed = await p.read();
      assert.equal(
        await p.publish({
          attempt_id: randomUUID(),
          replaces_attempt_id: randomUUID(),
          lease_expires_at: null,
          state: 'unable_to_dispatch',
          reason: 'review_failed',
        }),
        false,
        'a stale repair cannot replace a different attempt',
      );
      assert.ok(!JSON.stringify(failed).includes(p.observation.attempt_id!));
      request.retry_fingerprint = failed.retry_fingerprint;
      for (const actor of [f.worker, f.other])
        await assert.rejects(retry({}, actor.id), hasCode('FORBIDDEN'));
      await assert.rejects(
        retry({ expected_revision: request.expected_revision + 1 }),
        hasCode('VERSION_CONFLICT'),
      );
      await assert.rejects(retry({ submission_id: randomUUID() }), denied);
      await assert.rejects(retry({ retry_fingerprint: '0'.repeat(64) }), denied);
      const keys = [randomUUID(), randomUUID()];
      const results = await Promise.allSettled(keys.map((idempotency_key) => retry({ idempotency_key })));
      const win = results.findIndex((r) => r.status === 'fulfilled');
      assert.ok(win >= 0);
      assert.equal(results[1 - win]?.status, 'rejected');
      const receipt = await retry({ idempotency_key: keys[win] });
      assert.deepEqual(receipt, {
        ticket_id: p.ticket.id,
        submission_id: p.submission.id,
        ticket_revision: request.expected_revision,
        retry_fingerprint: request.retry_fingerprint,
        state: 'queued',
      });
      assert.equal((await p.read()).state, 'queued');
      assert.equal((await f.read(p.ticket.id)).ticket.revision, request.expected_revision);
      assert.equal(
        (
          await f.storage.find('events', {
            where: { project_id: f.project.id, entity_id: p.ticket.id, type: 'review.retry_requested' },
          })
        ).length,
        1,
      );
      const next = randomUUID();
      await p.publish({ attempt_id: next, begin_attempt: true });
      await p.publish({
        attempt_id: next,
        state: 'unable_to_dispatch',
        reason: 'review_failed',
        lease_expires_at: null,
      });
      await assert.rejects(retry(), denied);
      const second = (await p.read()).retry_fingerprint;
      assert.notEqual(second, request.retry_fingerprint);
      await f.call(f.admin.id, 'project_dispatcher_register', { review_dispatch: 'manual' });
      await assert.rejects(retry({ retry_fingerprint: second }), denied);
    }));
  it(`${name}: human advisory decisions require human sign-off and omit provider feedback`, () =>
    check(async (f) => {
      const p = await pending(f);
      assert.equal(
        await p.publish({ state: 'awaiting_human_action', reason: 'advisory_decision', decision: 'approve' }),
        true,
      );
      assert.deepEqual((await p.read()).next, { role: 'human_reviewer', operation: 'ticket_review' });
      assert.equal((await p.read()).decision, 'approve');
      assert.equal((await f.read(p.ticket.id)).ticket.status, 'in_review');
    }, 'human'));
  it(`${name}: persisted reviews win over a saved verdict and a new submission inherits no old decision`, () =>
    check(async (f) => {
      const p = await pending(f);
      assert.equal(
        await p.publish({
          state: 'unable_to_dispatch',
          reason: 'recording_failed',
          decision: 'request_changes',
        }),
        true,
      );
      assert.equal((await p.read()).reason, 'recording_failed');
      const reviewed = (await f.call(f.other.id, 'ticket_review', {
        ticket_id: p.ticket.id,
        submission_id: p.submission.id,
        expected_revision: p.observation.ticket_revision,
        decision: 'request_changes',
        feedback: 'Private previous feedback.',
      })) as any;
      const recorded = await p.read();
      assert.equal(recorded.state, 'recorded');
      assert.equal(recorded.review_id, reviewed.review.id);
      assert.equal(recorded.decision, 'request_changes');
      assert.equal(recorded.next.operation, 'work_claim');
      assert.equal(recorded.last_progress_at, reviewed.review.created_at);
      assert.equal(
        await p.publish({
          state: 'recorded',
          reason: 'review_recorded',
          decision: 'request_changes',
          review_id: randomUUID(),
        }),
        false,
      );
      const claim = await f.claim(p.ticket.id);
      const fresh = await f.submit(p.ticket.id, claim.claim.token);
      const queued = await p.read();
      assert.equal(queued.submission_id, fresh.submission.id);
      assert.equal(queued.state, 'queued');
      assert.equal(queued.last_progress_at, null);
      assert.equal(queued.decision, undefined);
      assert.equal(queued.review_id, undefined);
      assert.doesNotMatch(JSON.stringify(queued), /Private previous feedback/);
      assert.equal(
        await p.publish({ state: 'awaiting_human_action', reason: 'advisory_decision', decision: 'approve' }),
        false,
      );
      const detail = await f.read(p.ticket.id);
      await f.call(f.admin.id, 'ticket_update', {
        ticket_id: p.ticket.id,
        expected_revision: detail.ticket.revision,
        description: 'New requirements need new evidence.',
      });
      assert.equal((await f.read(p.ticket.id)).review_progress, undefined);
    }));
  it(`${name}: current ticket revisions, attempt leases, watcher instances and consent generations fence stale decisions`, () =>
    check(async (f) => {
      const p = await pending(f);
      assert.equal(await p.publish({ begin_attempt: true }), true);
      const replacement = randomUUID();
      assert.equal(await p.publish({ attempt_id: replacement, begin_attempt: true }), false);
      const repair = {
        attempt_id: replacement,
        replaces_attempt_id: p.observation.attempt_id,
        state: 'unable_to_dispatch',
        reason: 'review_failed',
        lease_expires_at: null,
      } as const;
      assert.equal(await p.publish(repair), false, 'reconciliation cannot displace a live lease');
      await p.publish({ state: 'queued', reason: 'verdict_saved', decision: 'approve' });
      assert.equal(await p.publish(repair), false, 'a saved verdict takes precedence');
      assert.equal(await p.publish(), false, 'late reviewing pulse cannot replace a saved verdict');
      await f.call(f.worker.id, 'ticket_note', {
        ticket_id: p.ticket.id,
        body: 'Context changed after review.',
      });
      const changed = await p.read();
      assert.equal(changed.reason, 'revision_changed');
      assert.equal(await p.publish(repair), false, 'the ticket revision still fences reconciliation');
      assert.equal(changed.decision, undefined);
      assert.equal(await p.publish({ state: 'queued', reason: 'verdict_saved', decision: 'approve' }), false);
      const newer = { ...p.watcher, instance_id: randomUUID() };
      await f.storage.observeReviewWatcher!(newer);
      assert.equal((await p.read()).reason, 'route_conflict');
      advance(f, 60_001);
      await f.storage.observeReviewWatcher!({ ...newer, observed_at: f.clock.now.toISOString() });
      assert.equal((await p.read()).state, 'queued');
      assert.equal((await p.read()).last_progress_at, null);
      assert.equal(await p.publish({ ticket_revision: (await f.read(p.ticket.id)).ticket.revision }), false);
      await enroll(f);
      assert.equal(await p.publish({ ticket_revision: (await f.read(p.ticket.id)).ticket.revision }), false);
    }));
  it(`${name}: project/member isolation and future-only admission keep unrelated submissions untouched`, () =>
    check(async (f, a) => {
      const p = await pending(f);
      const second = await fixture(a);
      const q = await pending(second);
      assert.equal(await p.publish({ project_id: second.project.id }), false);
      assert.equal(await p.publish({ reviewer_id: f.worker.id }), false);
      assert.equal(await f.storage.reviewProgress!(second.project.id, p.ticket.id), null);
      assert.equal((await q.read()).state, 'queued');
      await assert.rejects(
        f.app.execute(f.outsider.id, 'ticket_get', { project_id: f.project.id, ticket_id: p.ticket.id }),
        hasCode('FORBIDDEN'),
      );
      await assert.rejects(
        second.app.execute(second.worker.id, 'ticket_context', {
          project_id: f.project.id,
          ticket_id: p.ticket.id,
        }),
        hasCode('FORBIDDEN'),
      );
      const enrollment = await enroll(f, { review_backlog: 'future_only' });
      await f.storage.observeReviewWatcher!({ ...p.watcher, generation: enrollment.generation });
      assert.equal((await p.read()).reason, 'submission_excluded');
      assert.equal(await p.publish({ generation: enrollment.generation }), false);
      assert.equal((await q.read()).last_progress_at, null);
    }));
  it(`${name}: missing watcher observations stay unknown and a standalone route needs no shared enrollment`, () =>
    check(async (f) => {
      const p = await pending(f, false);
      assert.equal(await p.publish({ begin_attempt: true }), true);
      assert.equal((await p.read()).state, 'reviewing');
      await f.storage.observeReviewWatcher!({ ...p.watcher, state: 'offline' });
      assert.equal((await p.read()).reason, 'route_unavailable');
      const a = await factory();
      try {
        await a.storage.migrate();
        const isolated = await fixture(a);
        const ticket = await isolated.ticket();
        const claim = await isolated.claim(ticket.id);
        await isolated.submit(ticket.id, claim.claim.token);
        assert.equal((await isolated.read(ticket.id)).review_progress.state, 'unknown');
        assert.equal((await isolated.read(ticket.id)).review_progress.last_progress_at, null);
      } finally {
        await a.dispose?.();
      }
    }));
}
