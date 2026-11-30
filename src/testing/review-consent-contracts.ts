import { it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createApplication } from '../application.js';
import { createMcpServer } from '../mcp.js';
import { fixture, hasCode, type ContractAdapters } from './contracts.js';

const consent = {
  review_dispatch: 'automatic',
  dispatch_target: 'approved',
  review_authority: 'binding',
  dispatch_trigger: 'submission',
  review_provider: 'openai',
  review_evidence_scope: 'submission_and_project_evidence',
  review_backlog: 'include_pending',
};

export function registerReviewConsentContractTests(name: string, factory: () => Promise<ContractAdapters>) {
  async function check(work: (f: Awaited<ReturnType<typeof fixture>>, a: ContractAdapters) => Promise<void>) {
    const a = await factory();
    try {
      await a.storage.migrate();
      await work(await fixture(a), a);
    } finally {
      await a.dispose?.();
    }
  }
  it(`${name}: MCP round-trips explicit authority, provider, evidence, trigger and human sign-off`, () =>
    check(async (f) => {
      const server = createMcpServer(
        f.app,
        { actorId: f.admin.id, scopes: new Set(['ticketing:read', 'ticketing:write']) },
        'full',
      );
      const client = new Client({ name: 'review-consent', version: '1' });
      const [front, back] = InMemoryTransport.createLinkedPair();
      await server.connect(back);
      await client.connect(front);
      const call = async (name: string, args: Record<string, unknown>) => {
        const r = await client.callTool({ name, arguments: args });
        assert.ok(!r.isError, JSON.stringify(r.content));
        return (r.structuredContent as { data: any }).data;
      };
      try {
        const route = { ...consent, reviewer_actor_id: f.other.id };
        const preview = await call('project_dispatcher_preview', route);
        assert.equal(preview.pending_count, 0);
        assert.equal(preview.affected_pending_count, 0);
        assert.match(preview.evidence_notice, /cannot recall evidence already sent/);
        const created = await call('project_create', {
          key: 'C' + randomUUID().replaceAll('-', '').slice(0, 8).toUpperCase(),
          name: 'Consented',
          ...route,
          preview_token: preview.preview_token,
          idempotency_key: randomUUID(),
        });
        assert.equal(created.review_dispatch.authority, 'binding');
        const advisory = {
          ...consent,
          project_id: created.id,
          policy: 'human',
          review_authority: 'advisory',
        };
        const changed = await call('project_dispatcher_preview', advisory);
        const updated = await call('project_update', {
          ...advisory,
          expected_revision: created.revision,
          preview_token: changed.preview_token,
          idempotency_key: randomUUID(),
        });
        assert.equal(updated.policy, 'human');
        const read = await call('project_get', { project_id: created.id });
        assert.equal(read.project.reviewer_actor_id, f.other.id);
        assert.equal(read.review_dispatch.authority, 'advisory');
        assert.equal(read.review_dispatch.trigger, 'submission');
        assert.equal(read.review_dispatch.provider, 'openai');
        assert.equal(read.review_dispatch.evidence_scope, 'submission_and_project_evidence');
        assert.equal(read.review_dispatch.backlog, 'include_pending');
        await assert.rejects(
          f.app.execute(f.admin.id, 'project_dispatcher_preview', {
            ...advisory,
            review_authority: 'binding',
          }),
          hasCode('FORBIDDEN'),
        );
        const human = await call('project_create', {
          key: 'H' + randomUUID().replaceAll('-', '').slice(0, 8).toUpperCase(),
          name: 'Human',
          policy: 'human',
          reviewer_actor_id: f.reviewer.id,
          idempotency_key: randomUUID(),
        });
        assert.equal(
          (await call('project_get', { project_id: human.id })).project.reviewer_actor_id,
          f.reviewer.id,
        );
        assert.equal((await call('project_get', { project_id: human.id })).review_dispatch.mode, 'manual');
        await assert.rejects(
          f.app.execute(f.admin.id, 'project_dispatcher_preview', { ...route, policy: 'self' }),
          hasCode('REVIEWER_REQUIRED'),
        );
      } finally {
        await client.close();
        await server.close();
      }
    }));
  it(`${name}: preview binds pending count and future-only cutoff, while exact mutation retry is stable`, () =>
    check(async (f, a) => {
      await f.call(f.admin.id, 'member_set', { actor_id: f.other.id, role: 'verifier' });
      await f.call(f.admin.id, 'project_update', {
        expected_revision: f.project.revision,
        reviewer_actor_id: f.other.id,
      });
      const oldTicket = await f.ticket();
      const old = await f.submit(oldTicket.id, (await f.claim(oldTicket.id)).claim.token);
      const input = { ...consent, project_id: f.project.id, review_backlog: 'future_only' };
      const preview = (await f.app.execute(f.admin.id, 'project_dispatcher_preview', input)) as any;
      assert.equal(preview.pending_count, 1);
      assert.equal(preview.affected_pending_count, 0);
      await f.ticket();
      await assert.rejects(
        f.call(f.admin.id, 'project_dispatcher_register', { ...input, preview_token: preview.preview_token }),
        hasCode('REVIEW_PREVIEW_REQUIRED'),
      );
      assert.equal(await f.storage.reviewDispatch!(f.project.id), null);
      const fresh = (await f.app.execute(f.admin.id, 'project_dispatcher_preview', input)) as any;
      const request = { ...input, preview_token: fresh.preview_token, idempotency_key: randomUUID() };
      const receipt = await f.app.execute(f.admin.id, 'project_dispatcher_register', request);
      const generation = (await f.storage.reviewDispatch!(f.project.id))!.generation;
      const bound = createApplication({
        ...a,
        bindingReviewProjectId: f.project.id,
        bindingReviewGeneration: generation,
        now: () => f.clock.now,
      });
      const review = (item: any, automatic = true) =>
        bound.execute(f.other.id, 'ticket_review', {
          project_id: f.project.id,
          ticket_id: item.ticket.id,
          submission_id: item.submission.id,
          expected_revision: item.ticket.revision,
          decision: 'approve',
          feedback: 'Verified.',
          automatic,
          idempotency_key: randomUUID(),
        });
      await assert.rejects(review(old), hasCode('FORBIDDEN'));
      const next = await f.ticket();
      const submitted = await f.submit(next.id, (await f.claim(next.id)).claim.token);
      await review(submitted);
      assert.deepEqual(await f.app.execute(f.admin.id, 'project_dispatcher_register', request), receipt);
      const backlog = { ...input, review_backlog: 'include_pending' };
      const pending = (await f.app.execute(f.admin.id, 'project_dispatcher_preview', backlog)) as any;
      assert.equal(pending.pending_count, 1);
      assert.equal(pending.affected_pending_count, 1);
      await f.call(f.admin.id, 'project_dispatcher_register', {
        ...backlog,
        preview_token: pending.preview_token,
      });
      await assert.rejects(review(old), hasCode('FORBIDDEN'));
      const current = (await f.storage.reviewDispatch!(f.project.id))!;
      const renewed = createApplication({
        ...a,
        bindingReviewProjectId: f.project.id,
        bindingReviewGeneration: current.generation,
      });
      await renewed.execute(f.other.id, 'ticket_review', {
        project_id: f.project.id,
        ticket_id: old.ticket.id,
        submission_id: old.submission.id,
        expected_revision: old.ticket.revision,
        decision: 'request_changes',
        feedback: 'New consent includes the backlog.',
        automatic: true,
        idempotency_key: randomUUID(),
      });
    }));
  it(`${name}: advisory, missing consent, revoked routes and unauthorized callers cannot change review state`, () =>
    check(async (f, a) => {
      await f.call(f.admin.id, 'member_set', { actor_id: f.other.id, role: 'verifier' });
      await f.call(f.admin.id, 'project_update', {
        expected_revision: f.project.revision,
        reviewer_actor_id: f.other.id,
      });
      const route = { ...consent, project_id: f.project.id, review_authority: 'advisory' };
      for (const actor of [f.worker, f.other, f.outsider])
        await assert.rejects(
          f.app.execute(actor.id, 'project_dispatcher_preview', route),
          hasCode('FORBIDDEN'),
        );
      await assert.rejects(
        f.call(f.admin.id, 'project_dispatcher_register', {
          review_dispatch: 'automatic',
          dispatch_target: 'approved',
        }),
        hasCode('REVIEW_CONSENT_REQUIRED'),
      );
      const preview = (await f.app.execute(f.admin.id, 'project_dispatcher_preview', route)) as any;
      await f.call(f.admin.id, 'project_dispatcher_register', {
        ...route,
        preview_token: preview.preview_token,
      });
      const registration = (await f.storage.reviewDispatch!(f.project.id))!;
      const bound = createApplication({
        ...a,
        bindingReviewProjectId: f.project.id,
        bindingReviewGeneration: registration.generation,
      });
      const ticket = await f.ticket();
      const submitted = await f.submit(ticket.id, (await f.claim(ticket.id)).claim.token);
      for (const decision of ['approve', 'request_changes'])
        await assert.rejects(
          bound.execute(f.other.id, 'ticket_review', {
            project_id: f.project.id,
            ticket_id: ticket.id,
            submission_id: submitted.submission.id,
            expected_revision: submitted.ticket.revision,
            decision,
            feedback: 'Advice only.',
            automatic: true,
            idempotency_key: randomUUID(),
          }),
          hasCode('FORBIDDEN'),
        );
      const standalone = createApplication({ ...a, bindingReviewProjectId: f.project.id });
      await assert.rejects(
        standalone.execute(f.other.id, 'ticket_review', {
          project_id: f.project.id,
          ticket_id: ticket.id,
          submission_id: submitted.submission.id,
          expected_revision: submitted.ticket.revision,
          decision: 'request_changes',
          feedback: 'No consent.',
          automatic: true,
          idempotency_key: randomUUID(),
        }),
        hasCode('FORBIDDEN'),
      );
      await f.call(f.admin.id, 'project_dispatcher_register', { review_dispatch: 'manual' });
      await assert.rejects(
        bound.execute(f.other.id, 'ticket_review', {
          project_id: f.project.id,
          ticket_id: ticket.id,
          submission_id: submitted.submission.id,
          expected_revision: submitted.ticket.revision,
          decision: 'approve',
          feedback: 'Revoked generation.',
          automatic: true,
          idempotency_key: randomUUID(),
        }),
        hasCode('FORBIDDEN'),
      );
      await f.storage.migrate();
      assert.equal(await f.storage.reviewDispatch!(f.project.id), null);
      assert.equal((await f.read(ticket.id)).ticket.status, 'in_review');
      assert.equal((await f.storage.find('reviews', { where: { project_id: f.project.id } })).length, 0);
    }));
}
