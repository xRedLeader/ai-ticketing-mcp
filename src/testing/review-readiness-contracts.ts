import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import type { ReviewHostTarget, ReviewTargetCheck } from '../contracts.js';
import { fixture, hasCode, type ContractAdapters } from './contracts.js';

const consent = {
  review_dispatch: 'automatic',
  dispatch_target: 'available',
  review_authority: 'binding',
  dispatch_trigger: 'submission',
  review_provider: 'openai',
  review_evidence_scope: 'submission_and_project_evidence',
  review_backlog: 'include_pending',
};
export function registerReviewReadinessContractTests(name: string, factory: () => Promise<ContractAdapters>) {
  it(`${name}: inactive, unrelated and failed project checks cannot crowd eligible targets out of bounded reads`, async () => {
    const a = await factory();
    try {
      await a.storage.migrate();
      const f = await fixture(a);
      await f.call(f.admin.id, 'member_set', { actor_id: f.other.id, role: 'verifier' });
      await f.call(f.admin.id, 'project_update', {
        expected_revision: f.project.revision,
        reviewer_actor_id: f.other.id,
      });
      const current: ReviewHostTarget = {
        target: 'z-live',
        reviewer_id: f.other.id,
        instance_id: randomUUID(),
        scope: 'a'.repeat(64),
        provision_workspaces: false,
        state: 'online',
        observed_at: f.clock.now.toISOString(),
      };
      for (let i = 0; i < 102; i++) {
        const old = {
          ...current,
          target: `a${String(i).padStart(3, '0')}`,
          reviewer_id: i % 2 ? f.worker.id : f.other.id,
        };
        await a.storage.publishReviewTarget!(old);
        await a.storage.recordReviewTargetCheck!({
          project_id: f.project.id,
          target: old.target,
          generation: null,
          instance_id: old.instance_id,
          scope: old.scope,
          checked_at: old.observed_at,
          issue: 'EVIDENCE_UNAVAILABLE',
        });
        if (i % 2 === 0) await a.storage.publishReviewTarget!({ ...old, state: 'offline' });
      }
      await a.storage.publishReviewTarget!(current);
      await a.storage.recordReviewTargetCheck!({
        project_id: f.project.id,
        target: current.target,
        generation: null,
        instance_id: current.instance_id,
        scope: current.scope,
        checked_at: current.observed_at,
        issue: null,
      });
      const result = (await f.app.execute(f.admin.id, 'project_dispatcher_status', {
        project_id: f.project.id,
      })) as any;
      assert.equal(result.targets.length, 1);
      assert.equal(result.targets[0].target, current.target);
      const targets = await a.storage.reviewTargets!(f.other.id, null, f.clock.now.getTime());
      assert.equal(targets.length, 101);
      assert.equal(targets[0]!.target, current.target);
      assert.equal((await a.storage.reviewTargetChecks!(f.project.id, [current.target])).length, 1);
      for (let i = 0; i < 101; i++) {
        const blocked = { ...current, target: `a${String(i).padStart(3, '0')}` };
        await a.storage.publishReviewTarget!(blocked);
        await a.storage.recordReviewTargetCheck!({
          project_id: f.project.id,
          target: blocked.target,
          generation: null,
          instance_id: blocked.instance_id,
          scope: blocked.scope,
          checked_at: blocked.observed_at,
          issue: 'EVIDENCE_UNAVAILABLE',
        });
      }
      const filtered = (await f.app.execute(f.admin.id, 'project_dispatcher_status', {
        project_id: f.project.id,
      })) as any;
      assert.deepEqual(
        filtered.targets.map((row: any) => row.target),
        [current.target],
      );
      const status = async () =>
        (await f.app.execute(f.admin.id, 'project_dispatcher_status', {
          project_id: f.project.id,
        })) as any;
      const input = { ...consent, project_id: f.project.id, dispatch_target: 'a000' };
      const preview = (await f.app.execute(f.admin.id, 'project_dispatcher_preview', input)) as any;
      await f.call(f.admin.id, 'project_dispatcher_register', {
        ...input,
        preview_token: preview.preview_token,
      });
      const enrollment = (await a.storage.reviewDispatch!(f.project.id))!;
      const enrolledCheck: ReviewTargetCheck = {
        project_id: f.project.id,
        target: input.dispatch_target,
        generation: enrollment.generation,
        instance_id: current.instance_id,
        scope: current.scope,
        checked_at: current.observed_at,
        issue: 'EVIDENCE_UNAVAILABLE',
      };
      await a.storage.recordReviewTargetCheck!(enrolledCheck);
      assert.equal((await status()).readiness.reason, 'EVIDENCE_UNAVAILABLE');
      assert.deepEqual(
        (await status()).targets.map((row: any) => row.target),
        [current.target],
      );
      assert.equal(
        (
          await a.storage.reviewTargets!(
            f.other.id,
            input.dispatch_target,
            f.clock.now.getTime(),
            f.project.id,
          )
        )[0]!.target,
        input.dispatch_target,
      );
      await a.storage.recordReviewTargetCheck!({ ...enrolledCheck, issue: null });
      await f.call(f.admin.id, 'project_dispatcher_register', { review_dispatch: 'manual' });
      assert.deepEqual(
        (await status()).targets.map((row: any) => row.target),
        [current.target],
        'a revoked-generation check cannot make an alias eligible',
      );
      let candidate = current;
      for (const replacement of [{ instance_id: randomUUID() }, { scope: 'b'.repeat(64) }]) {
        candidate = { ...candidate, ...replacement };
        await a.storage.publishReviewTarget!(candidate);
        assert.deepEqual((await status()).targets, [], 'a replaced owner or scope needs a matching check');
        await a.storage.recordReviewTargetCheck!({
          project_id: f.project.id,
          target: candidate.target,
          generation: null,
          instance_id: candidate.instance_id,
          scope: candidate.scope,
          checked_at: candidate.observed_at,
          issue: null,
        });
        assert.deepEqual(
          (await status()).targets.map((row: any) => row.target),
          [current.target],
        );
      }
    } finally {
      await a.dispose?.();
    }
  });
  it(`${name}: readiness requires current host scope and generation, with safe role-specific recovery`, async () => {
    const a = await factory();
    try {
      await a.storage.migrate();
      const f = await fixture(a);
      await f.call(f.admin.id, 'member_set', { actor_id: f.other.id, role: 'verifier' });
      await f.call(f.admin.id, 'project_update', {
        expected_revision: f.project.revision,
        reviewer_actor_id: f.other.id,
      });
      const status = async (actor = f.admin.id) =>
        (await f.app.execute(actor, 'project_dispatcher_status', { project_id: f.project.id })) as any;
      assert.equal((await status()).readiness.reason, 'HOST_UNKNOWN');
      assert.equal((await status()).readiness.action, 'contact_operator');
      const target: ReviewHostTarget = {
        target: 'available',
        reviewer_id: f.other.id,
        instance_id: randomUUID(),
        scope: 'a'.repeat(64),
        provision_workspaces: true,
        state: 'online',
        observed_at: f.clock.now.toISOString(),
      };
      await a.storage.publishReviewTarget!(target);
      assert.equal((await status()).targets[0].target, 'available');
      assert.deepEqual((await status(f.worker.id)).targets, []);
      assert.equal((await status(f.worker.id)).readiness.action, 'contact_project_admin');
      await assert.rejects(status(f.outsider.id), hasCode('FORBIDDEN'));
      const manualCheck: ReviewTargetCheck = {
        project_id: f.project.id,
        target: target.target,
        generation: null,
        instance_id: target.instance_id,
        scope: target.scope,
        checked_at: f.clock.now.toISOString(),
        issue: 'EVIDENCE_UNAVAILABLE',
      };
      await a.storage.recordReviewTargetCheck!(manualCheck);
      assert.equal((await status()).readiness.status, 'blocked');
      assert.equal((await status()).readiness.reason, 'EVIDENCE_UNAVAILABLE');
      assert.deepEqual((await status()).targets, []);
      await a.storage.recordReviewTargetCheck!({ ...manualCheck, issue: null });
      const input = { ...consent, project_id: f.project.id };
      const enroll = async () => {
        const preview = (await f.app.execute(f.admin.id, 'project_dispatcher_preview', input)) as any;
        await f.call(f.admin.id, 'project_dispatcher_register', {
          ...input,
          preview_token: preview.preview_token,
        });
        return (await a.storage.reviewDispatch!(f.project.id))!;
      };
      const enrollment = await enroll();
      await a.storage.heartbeatReviewDispatch!(
        f.project.id,
        enrollment.generation,
        f.clock.now.toISOString(),
        null,
      );
      assert.equal((await status()).readiness.reason, 'HOST_ACK_PENDING');
      const check: ReviewTargetCheck = {
        project_id: f.project.id,
        target: target.target,
        generation: enrollment.generation,
        instance_id: target.instance_id,
        scope: target.scope,
        checked_at: f.clock.now.toISOString(),
        issue: null,
      };
      await a.storage.recordReviewTargetCheck!(check);
      assert.equal((await status()).readiness.status, 'ready');
      await a.storage.recordReviewTargetCheck!(manualCheck);
      assert.equal((await status()).readiness.status, 'ready');
      assert.equal((await status()).readiness.evidence_destination, '.review-evidence/');
      assert.ok(!JSON.stringify(await status()).includes(target.instance_id));
      assert.ok(!JSON.stringify(await status()).includes(target.scope));
      for (const issue of [
        'WORKSPACE_UNAVAILABLE',
        'EVIDENCE_UNAVAILABLE',
        'REVIEWER_NOT_AUTHORIZED',
      ] as const) {
        await a.storage.recordReviewTargetCheck!({ ...check, issue });
        assert.equal((await status()).readiness.status, 'blocked');
        assert.equal((await status()).readiness.reason, issue);
        assert.equal(
          (await status()).readiness.action,
          issue === 'REVIEWER_NOT_AUTHORIZED' ? 'configure_review_route' : 'contact_operator',
        );
        assert.equal((await status(f.worker.id)).readiness.action, 'contact_project_admin');
        assert.deepEqual((await status()).targets, []);
      }
      await a.storage.recordReviewTargetCheck!(check);
      await a.storage.publishReviewTarget!({ ...target, reviewer_id: f.worker.id });
      assert.equal((await status()).readiness.reason, 'REVIEWER_MISMATCH');
      await a.storage.publishReviewTarget!({ ...target, scope: 'b'.repeat(64) });
      assert.equal((await status()).readiness.reason, 'HOST_ACK_PENDING');
      await a.storage.recordReviewTargetCheck!(check);
      assert.equal((await status()).readiness.reason, 'HOST_ACK_PENDING');
      await a.storage.publishReviewTarget!(target);
      const newOwner = { ...target, instance_id: randomUUID() };
      await a.storage.publishReviewTarget!(newOwner);
      await a.storage.publishReviewTarget!({ ...target, state: 'offline' });
      assert.equal((await a.storage.reviewTargets!())[0]!.instance_id, newOwner.instance_id);
      assert.equal((await a.storage.reviewTargets!())[0]!.state, 'online');
      await a.storage.recordReviewTargetCheck!(check);
      assert.equal((await status()).readiness.reason, 'HOST_ACK_PENDING');
      await a.storage.publishReviewTarget!(target);
      await f.call(f.admin.id, 'project_dispatcher_register', { review_dispatch: 'manual' });
      const replacement = await enroll();
      assert.notEqual(replacement.generation, enrollment.generation);
      await a.storage.recordReviewTargetCheck!(check);
      assert.equal((await status()).readiness.reason, 'HOST_ACK_PENDING');
      await a.storage.recordReviewTargetCheck!({ ...check, generation: replacement.generation });
      assert.equal((await status()).readiness.status, 'ready');
      await a.storage.publishReviewTarget!({ ...target, state: 'offline' });
      assert.equal((await status()).readiness.reason, 'HOST_OFFLINE');
      await a.storage.publishReviewTarget!(target);
      f.clock.now = new Date(f.clock.now.getTime() + 60_001);
      await a.storage.publishReviewTarget!({ ...target, observed_at: f.clock.now.toISOString() });
      assert.equal((await status()).readiness.reason, 'READINESS_STALE');
      const unknown = { ...input, dispatch_target: 'unknown' };
      const preview = (await f.app.execute(f.admin.id, 'project_dispatcher_preview', unknown)) as any;
      await f.call(f.admin.id, 'project_dispatcher_register', {
        ...unknown,
        preview_token: preview.preview_token,
      });
      assert.equal((await status()).readiness.status, 'blocked');
      assert.equal((await status()).readiness.reason, 'TARGET_UNKNOWN');
      assert.equal((await status()).readiness.action, 'configure_review_route');
      await assert.rejects(
        a.storage.recordReviewTargetCheck!({ ...check, issue: 'C:/private/evidence' as any }),
        hasCode('INVALID_INPUT'),
      );
    } finally {
      await a.dispose?.();
    }
  });
}
