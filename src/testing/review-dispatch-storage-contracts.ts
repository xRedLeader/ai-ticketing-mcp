import { it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Project } from '../contracts.js';
import { type ContractAdapters, hasCode } from './contracts.js';

export function registerReviewDispatchStorageContractTests(
  name: string,
  factory: () => Promise<ContractAdapters>,
) {
  async function setup() {
    const adapters = await factory();
    const { storage } = adapters;
    await storage.migrate();
    const reviewerId = randomUUID();
    const otherId = randomUUID();
    const projects: Project[] = [];
    await storage.transaction('catalog', async (tx) => {
      for (const id of [reviewerId, otherId])
        await tx.put('actors', {
          id,
          issuer: 'review-dispatch-contract',
          subject: id,
          name: id,
          kind: 'agent',
          system_admin: false,
        });
      for (let i = 0; i < 4; i++) {
        const id = randomUUID();
        const project: Project = {
          id,
          key: `RD${id.replaceAll('-', '')}`,
          name: 'Dispatch storage contract',
          instructions: '',
          policy: 'independent',
          reviewer_actor_id: reviewerId,
          revision: 1,
          ticket_seq: 0,
          event_seq: 0,
          created_at: '2026-01-01T00:00:00.000Z',
        };
        await tx.put('projects', project);
        projects.push(project);
      }
    });
    return {
      storage,
      reviewerId,
      otherId,
      projects,
      async dispose() {
        for (const project of projects)
          await storage.transaction(project.id, async (tx) => {
            await tx.setReviewDispatch!(project.id, null, null);
          });
        await adapters.dispose?.();
      },
    };
  }

  it(`${name}: review dispatch enrollment preserves health only for the same association`, async () => {
    const f = await setup();
    const { storage, reviewerId, otherId } = f;
    const projectId = f.projects[0]!.id;
    const set = (reviewer: string | null, target: string | null) =>
      storage.transaction(projectId, async (tx) => tx.setReviewDispatch!(projectId, reviewer, target));
    try {
      assert.equal(await storage.reviewDispatch!(projectId), null);
      await set(reviewerId, 'main');
      const first = (await storage.reviewDispatch!(projectId))!;
      assert.deepEqual(first, {
        project_id: projectId,
        reviewer_id: reviewerId,
        target: 'main',
        generation: first.generation,
        heartbeat_at: null,
        issue: null,
        authority: 'binding',
        provider: 'openai',
        evidence_scope: 'submission_and_project_evidence',
        backlog: 'include_pending',
        after_event_seq: 0,
      });
      assert.match(first.generation, /^[0-9a-f-]{36}$/);
      const at = '2026-01-02T03:04:05.000Z';
      assert.equal(
        await storage.heartbeatReviewDispatch!(projectId, first.generation, at, 'target_unavailable'),
        true,
      );
      const healthyAssociation = { ...first, heartbeat_at: at, issue: 'target_unavailable' };
      assert.deepEqual(await storage.reviewDispatch!(projectId), healthyAssociation);
      await set(reviewerId, 'main');
      assert.deepEqual(await storage.reviewDispatch!(projectId), healthyAssociation);
      assert.deepEqual(
        await storage.readSnapshot(async (reader) => reader.reviewDispatch!(projectId)),
        healthyAssociation,
      );
      await assert.rejects(
        storage.transaction(projectId, async (tx) => {
          await tx.setReviewDispatch!(projectId, reviewerId, 'rollback');
          throw new Error('rollback');
        }),
        /rollback/,
      );
      assert.deepEqual(await storage.reviewDispatch!(projectId), healthyAssociation);

      await set(reviewerId, 'replacement');
      const replaced = (await storage.reviewDispatch!(projectId))!;
      assert.notEqual(replaced.generation, first.generation);
      assert.equal(replaced.heartbeat_at, null);
      assert.equal(replaced.issue, null);
      assert.equal(await storage.heartbeatReviewDispatch!(projectId, first.generation, at, null), false);
      await set(otherId, 'replacement');
      const reassigned = (await storage.reviewDispatch!(projectId))!;
      assert.notEqual(reassigned.generation, replaced.generation);
      assert.equal(await storage.heartbeatReviewDispatch!(projectId, replaced.generation, at, null), false);
      await set(null, null);
      assert.equal(await storage.reviewDispatch!(projectId), null);
      assert.equal(await storage.heartbeatReviewDispatch!(projectId, reassigned.generation, at, null), false);
      await set(otherId, 'replacement');
      const reenrolled = (await storage.reviewDispatch!(projectId))!;
      assert.notEqual(reenrolled.generation, reassigned.generation);
      assert.equal(await storage.heartbeatReviewDispatch!(projectId, reassigned.generation, at, null), false);
      assert.equal(await storage.heartbeatReviewDispatch!(projectId, reenrolled.generation, at, null), true);
      assert.equal((await storage.reviewDispatch!(projectId))!.issue, null);
    } finally {
      await f.dispose();
    }
  });

  it(`${name}: review dispatch discovery pages only enrolled projects and rejects invalid references`, async () => {
    const f = await setup();
    const { storage, reviewerId, projects } = f;
    const projectId = projects[0]!.id;
    try {
      for (const project of projects.slice(0, 3))
        await storage.transaction(project.id, async (tx) =>
          tx.setReviewDispatch!(project.id, reviewerId, 'main'),
        );
      const all = await storage.reviewDispatches!(10001);
      assert.deepEqual(
        all.map((row) => row.project_id),
        all.map((row) => row.project_id).sort(),
      );
      assert.deepEqual(
        all
          .filter((row) => projects.some((project) => project.id === row.project_id))
          .map((row) => row.project_id),
        projects
          .slice(0, 3)
          .map((project) => project.id)
          .sort(),
      );
      const cursor = all[0]!.project_id;
      assert.deepEqual(await storage.reviewDispatches!(1, cursor), all.slice(1, 2));
      assert.deepEqual(
        await storage.readSnapshot(async (reader) => reader.reviewDispatches!(10001, cursor)),
        all.slice(1),
      );
      assert.deepEqual(await storage.reviewDispatches!(1, all.at(-1)!.project_id), []);
      await assert.rejects(storage.reviewDispatches!(0), hasCode('INVALID_QUERY'));
      await assert.rejects(storage.reviewDispatches!(10002), hasCode('INVALID_QUERY'));
      const set = (id: string, reviewer: string | null, target: string | null) =>
        storage.transaction(id, async (tx) => tx.setReviewDispatch!(id, reviewer, target));
      await assert.rejects(set(projectId, null, 'main'), hasCode('INVALID_INPUT'));
      await assert.rejects(set(projectId, reviewerId, '../workspace'), hasCode('INVALID_INPUT'));
      await assert.rejects(set(projectId, randomUUID(), 'main'), hasCode('INVALID_REFERENCE'));
      await assert.rejects(set(randomUUID(), reviewerId, 'main'), hasCode('INVALID_REFERENCE'));
      const row = (await storage.reviewDispatch!(projectId))!;
      await assert.rejects(
        storage.heartbeatReviewDispatch!(projectId, row.generation, 'invalid', null),
        hasCode('INVALID_INPUT'),
      );
      assert.equal(row.reviewer_id, reviewerId);
      await storage.migrate();
      assert.deepEqual(await storage.reviewDispatch!(projectId), row);
    } finally {
      await f.dispose();
    }
  });
}
