import { describe, it } from 'node:test';
export { registerReviewDispatchStorageContractTests } from './review-dispatch-storage-contracts.js';
export { registerReviewConsentContractTests } from './review-consent-contracts.js';
export { registerReviewRouteContractTests } from './review-route-contracts.js';
export { registerReviewProgressContractTests } from './review-progress-contracts.js';
export { registerReviewReadinessContractTests } from './review-readiness-contracts.js';
export { registerWakeContractTests } from './wake-contracts.js';
export { registerHandoffContractTests } from './handoff-contracts.js';
export { registerIdeaContractTests } from './idea-contracts.js';
export { registerResearchContractTests } from './research-contracts.js';
export { registerMilestoneContractTests } from './milestone-contracts.js';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { createApplication } from '../application.js';
import {
  DomainError,
  type StorageAdapter,
  type SearchAdapter,
  type EmbeddingProvider,
  type Actor,
  type Project,
  type Ticket,
  type Policy,
  type GitHubEvidence,
} from '../contracts.js';

export const testEmbeddings: EmbeddingProvider = {
  profile: {
    id: createHash('sha256').update('contract-test-only').digest('hex').slice(0, 24),
    model: 'test-only',
    dimensions: 3,
  },
  async embed(text) {
    return [1, text.includes('database') ? 1 : 0.2, text.includes('security') ? 1 : 0.2];
  },
};
export interface ContractAdapters {
  storage: StorageAdapter;
  search: SearchAdapter;
  initialTime?: () => Promise<Date>;
  dispose?: () => Promise<void>;
}
export async function fixture(adapters: ContractAdapters, policy: Policy = 'independent') {
  const { storage, search } = adapters;
  const clock = { now: adapters.initialTime ? await adapters.initialTime() : new Date() };
  const app = createApplication({ storage, search, embeddings: testEmbeddings, now: () => clock.now });
  const actor = (name: string, kind: Actor['kind'] = 'agent', system_admin = false): Actor => ({
    id: randomUUID(),
    issuer: 'contract-test',
    subject: randomUUID(),
    name,
    kind,
    system_admin,
  });
  const admin = actor('administrator', 'human', true),
    worker = actor('worker'),
    other = actor('other worker'),
    reviewer = actor('reviewer', 'human'),
    outsider = actor('outsider');
  await storage.transaction('catalog', async (tx) => {
    for (const person of [admin, worker, other, reviewer, outsider]) await tx.put('actors', person);
  });
  const createdProject = (await app.execute(admin.id, 'project_create', {
    key: 'T' + randomUUID().replaceAll('-', '').slice(0, 8).toUpperCase(),
    name: 'Contract test',
    policy,
    ...(policy === 'independent' ? { reviewer_actor_id: reviewer.id } : {}),
    idempotency_key: randomUUID(),
  })) as Project;
  const project = (await storage.get('projects', createdProject.id))!;
  for (const [person, role] of [
    [worker, 'contributor'],
    [other, 'contributor'],
    [reviewer, 'verifier'],
  ] as const)
    if (policy !== 'independent' || person.id !== reviewer.id)
      await app.execute(admin.id, 'member_set', {
        project_id: project.id,
        actor_id: person.id,
        role,
        idempotency_key: randomUUID(),
      });
  const call = async (actorId: string, operation: any, input: Record<string, unknown> = {}) =>
    app.execute(actorId, operation, { project_id: project.id, idempotency_key: randomUUID(), ...input });
  const ticket = async (overrides: Record<string, unknown> = {}) => {
    const created = (
      (await call(worker.id, 'tickets_create', {
        tickets: [
          {
            title: 'Improve database security',
            description: 'Make the database secure.',
            criteria: ['The access check works.'],
            status: 'ready',
            ...overrides,
          },
        ],
      })) as { tickets: Ticket[] }
    ).tickets[0]!;
    return (await storage.get('tickets', created.id))!;
  };
  const read = async (id: string) =>
    app.execute(worker.id, 'ticket_get', { project_id: project.id, ticket_id: id }) as Promise<any>;
  const claim = async (id?: string, actorId = worker.id) =>
    call(actorId, 'work_claim', id ? { ticket_id: id } : {}) as Promise<any>;
  const submit = async (id: string, claimToken: string, actorId = worker.id) => {
    const current = await read(id);
    return call(actorId, 'ticket_submit', {
      ticket_id: id,
      claim_token: claimToken,
      expected_revision: current.ticket.revision,
      summary: 'Verified the implementation.',
      evidence: current.criteria.map((criterion: any) => ({
        criterion_id: criterion.id,
        result: 'pass',
        summary: 'Assertion passed.',
        references: ['https://example.test/evidence'],
      })),
    }) as Promise<any>;
  };
  return {
    app,
    storage,
    search,
    clock,
    admin,
    worker,
    other,
    reviewer,
    outsider,
    project,
    call,
    ticket,
    read,
    claim,
    submit,
  };
}
export function hasCode(code: string) {
  return (error: unknown) => error instanceof DomainError && error.code === code;
}
/** Import this suite from another adapter package; no PostgreSQL types are exposed. */
export function registerAdapterContractTests(name: string, factory: () => Promise<ContractAdapters>) {
  describe(`${name} adapter contract`, () => {
    const check = (title: string, work: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) =>
      it(title, async () => {
        const adapters = await factory();
        try {
          await adapters.storage.migrate();
          await adapters.search.configure(testEmbeddings.profile);
          await work(await fixture(adapters));
        } finally {
          await adapters.dispose?.();
        }
      });
    check('requires a registered independent reviewer and protects selected access', async (f) => {
      assert.equal(f.project.reviewer_actor_id, f.reviewer.id);
      const create = (reviewerId?: string) =>
        f.app.execute(f.admin.id, 'project_create', {
          key: 'T' + randomUUID().replaceAll('-', '').slice(0, 8).toUpperCase(),
          name: 'Automatic independent review',
          reviewer_actor_id: reviewerId,
          idempotency_key: randomUUID(),
        }) as Promise<Project>;
      await assert.rejects(create(), hasCode('REVIEWER_REQUIRED'));
      await assert.rejects(create(randomUUID()), hasCode('INVALID_REVIEWER'));
      const project = await create(f.other.id);
      assert.equal(project.reviewer_actor_id, f.other.id);
      const read = () =>
        f.app.execute(f.admin.id, 'project_get', { project_id: project.id }) as Promise<{
          project: Project;
          members: { actor_id: string; role: string }[];
        }>;
      assert.equal((await read()).members.find((member) => member.actor_id === f.other.id)?.role, 'verifier');
      assert.equal((await read()).project.reviewer_actor_id, f.other.id);
      await assert.rejects(
        f.app.execute(f.admin.id, 'member_set', {
          project_id: project.id,
          actor_id: f.other.id,
          role: 'none',
          idempotency_key: randomUUID(),
        }),
        hasCode('REVIEWER_REQUIRED'),
      );
      const current = (await read()).project;
      assert.equal(current.reviewer_actor_id, f.other.id);
      assert.equal(current.revision, project.revision);
    });
    check('requires a reviewer only when enabling independent review', async (f) => {
      const update = (expected_revision: number, changes: Record<string, unknown>) =>
        f.call(f.admin.id, 'project_update', { expected_revision, ...changes }) as Promise<Project>;
      const self = await update(f.project.revision, { policy: 'self' });
      assert.equal(self.reviewer_actor_id, undefined);
      await assert.rejects(update(self.revision, { policy: 'independent' }), hasCode('REVIEWER_REQUIRED'));
      await assert.rejects(
        update(self.revision, { policy: 'independent', reviewer_actor_id: f.worker.id }),
        hasCode('INVALID_REVIEWER'),
      );
      const independent = await update(self.revision, {
        policy: 'independent',
        reviewer_actor_id: f.reviewer.id,
      });
      assert.equal(independent.reviewer_actor_id, f.reviewer.id);
      await f.storage.transaction(f.project.id, async (tx) => {
        const legacy = (await tx.get('projects', f.project.id))!;
        delete legacy.reviewer_actor_id;
        await tx.put('projects', legacy);
      });
      const legacy = await update(independent.revision, { name: 'Legacy project' });
      assert.equal(legacy.reviewer_actor_id, undefined);
    });
    check('replays old project creation receipts without requiring a reviewer', async (f) => {
      const idempotency_key = randomUUID();
      const { id, key, name, revision } = f.project;
      const result = { id, key, name, revision, policy: 'independent' };
      const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
      await f.storage.transaction('catalog', (tx) =>
        tx.put('receipts', {
          id: hash([f.admin.id, 'catalog', 'project_create', idempotency_key]),
          project_id: null,
          actor_id: f.admin.id,
          operation: 'project_create',
          input_hash: hash({ idempotency_key, instructions: '', key, name, policy: 'independent' }),
          result,
          created_at: f.clock.now.toISOString(),
        }),
      );
      assert.deepEqual(
        await f.app.execute(f.admin.id, 'project_create', {
          key,
          name,
          idempotency_key,
        }),
        result,
      );
    });
    check('queues ticket indexing only for requirements changes and explicit rebuilds', async (f) => {
      const ticket = await f.ticket();
      const id = `ticket:${ticket.id}`;
      const claim = await f.claim(ticket.id);
      const job = await f.storage.get('jobs', id);
      assert.ok(job);
      const exhausted = { ...job, attempts: 12, last_error: 'EMBEDDING_UNAVAILABLE' };
      await f.storage.transaction(f.project.id, (tx) => tx.put('jobs', exhausted));
      await f.call(f.worker.id, 'ticket_note', { ticket_id: ticket.id, body: 'Comment during work.' });
      const checkpoint = (await f.call(f.worker.id, 'ticket_checkpoint', {
        ticket_id: ticket.id,
        claim_token: claim.claim.token,
        progress: 'Checkpoint during work.',
      })) as { checkpoint: { id: string }; ticket: { revision: number } };
      assert.deepEqual(await f.storage.get('jobs', id), exhausted);
      assert.ok(await f.storage.get('jobs', `checkpoint:${checkpoint.checkpoint.id}`));

      await f.call(f.worker.id, 'ticket_update', {
        ticket_id: ticket.id,
        expected_revision: checkpoint.ticket.revision,
        title: 'Changed search content',
      });
      const updated = await f.storage.get('jobs', id);
      assert.ok(updated);
      assert.equal(updated.attempts, 0);
      assert.equal(updated.revision, job.revision + 1);
      await f.storage.transaction(f.project.id, (tx) =>
        tx.put('jobs', { ...updated, attempts: exhausted.attempts, last_error: exhausted.last_error }),
      );
      await f.app.rebuild(f.admin.id, f.project.id);
      assert.equal((await f.storage.get('jobs', id))?.attempts, 0);
    });
    check('rolls back all records when an atomic operation fails', async (f) => {
      const id = randomUUID();
      await assert.rejects(
        f.storage.transaction(f.project.id, async (tx) => {
          await tx.put('actors', { ...f.worker, id, subject: id });
          throw new Error('rollback');
        }),
      );
      assert.equal(await f.storage.get('actors', id), null);
    });
    check('keeps one read-only snapshot coherent without blocking mutations or other readers', async (f) => {
      const ticket = await f.ticket();
      let entered!: () => void;
      let advance!: () => void;
      const ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const resume = new Promise<void>((resolve) => {
        advance = resolve;
      });
      const reading = f.storage.readSnapshot(async (reader) => {
        assert.equal('put' in reader, false);
        assert.equal('remove' in reader, false);
        const before = await reader.get('tickets', ticket.id);
        entered();
        await resume;
        return [before, await reader.get('tickets', ticket.id)];
      });
      await Promise.race([
        ready,
        reading.then(() => {
          throw new Error('Snapshot ended before its first read.');
        }),
      ]);
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const concurrent = Promise.all([
        f.call(f.worker.id, 'ticket_update', {
          ticket_id: ticket.id,
          expected_revision: ticket.revision,
          priority: 1,
        }),
        f.storage.readSnapshot((reader) => reader.get('projects', f.project.id)),
      ]);
      let completed: boolean;
      try {
        completed = await Promise.race([
          concurrent.then(() => true),
          new Promise<boolean>((resolve) => {
            timeout = setTimeout(() => resolve(false), 5000);
          }),
        ]);
      } finally {
        advance();
        clearTimeout(timeout);
      }
      const [before, after] = await reading;
      await concurrent;
      assert.equal(completed, true, 'Snapshot serialized a concurrent mutation or reader.');
      assert.deepEqual(after, before);
      assert.equal(after?.priority, ticket.priority);
      assert.equal((await f.storage.get('tickets', ticket.id))?.priority, 1);
      await assert.rejects(
        f.storage.readSnapshot(async () => {
          throw new Error('abort snapshot');
        }),
        /abort snapshot/,
      );
      assert.equal((await f.storage.readSnapshot((reader) => reader.get('tickets', ticket.id)))?.priority, 1);
    });
    check('grants exactly one concurrent claim', async (f) => {
      const ticket = await f.ticket();
      const attempts = await Promise.allSettled(
        Array.from({ length: 16 }, (_, i) => f.claim(ticket.id, i % 2 ? f.worker.id : f.other.id)),
      );
      assert.equal(attempts.filter((item) => item.status === 'fulfilled').length, 1);
      const winner = attempts.find((item) => item.status === 'fulfilled') as PromiseFulfilledResult<any>;
      const observer = winner.value.claim.actor_id === f.worker.id ? f.other : f.worker;
      const context = (await f.app.execute(observer.id, 'ticket_context', {
        project_id: f.project.id,
        ticket_id: ticket.id,
        detail: 'brief',
      })) as any;
      assert.equal(context.claim.actor_id, winner.value.claim.actor_id);
      assert.equal(context.claim.token, undefined);
    });
    check(
      'persists advisory execution hints with per-field inheritance and clears local overrides',
      async (f) => {
        const defaults = (await f.call(f.admin.id, 'project_update', {
          expected_revision: f.project.revision,
          execution_hints: { model: ' future/model ', effort: ' xhigh ' },
        })) as any;
        assert.equal(defaults.execution_hints, undefined);
        const ticket = await f.ticket({ execution_hints: { effort: ' high ' } });
        const first = await f.read(ticket.id);
        assert.deepEqual(first.effective_execution_hints, { model: 'future/model', effort: 'high' });
        const input = { project_id: f.project.id, ticket_id: ticket.id, idempotency_key: randomUUID() };
        const claimed = (await f.app.execute(f.worker.id, 'work_claim', input)) as any;
        assert.deepEqual(claimed.context.effective_execution_hints, first.effective_execution_hints);
        const updated = (await f.call(f.worker.id, 'ticket_update', {
          ticket_id: ticket.id,
          expected_revision: claimed.ticket.revision,
          execution_hints: { model: 'custom/model' },
        })) as any;
        assert.equal(updated.requirements_revision, ticket.requirements_revision);
        assert.equal(updated.execution_hints, undefined);
        assert.equal((await f.storage.get('claims', ticket.id))?.token, claimed.claim.token);
        assert.deepEqual((await f.read(ticket.id)).effective_execution_hints, {
          model: 'custom/model',
          effort: 'xhigh',
        });
        assert.deepEqual(await f.app.execute(f.worker.id, 'work_claim', input), claimed);
        const cleared = (await f.call(f.worker.id, 'ticket_update', {
          ticket_id: ticket.id,
          expected_revision: updated.revision,
          execution_hints: null,
        })) as any;
        assert.deepEqual((await f.read(ticket.id)).effective_execution_hints, {
          model: 'future/model',
          effort: 'xhigh',
        });
        const before = (await f.app.execute(f.worker.id, 'ticket_context', {
          project_id: f.project.id,
          ticket_id: ticket.id,
        })) as any;
        await f.call(f.admin.id, 'project_update', {
          expected_revision: defaults.revision,
          execution_hints: {},
        });
        const after = (await f.app.execute(f.worker.id, 'ticket_context', {
          project_id: f.project.id,
          ticket_id: ticket.id,
          if_none_match: before.fingerprint,
        })) as any;
        assert.equal(after.not_modified, false);
        assert.equal(after.effective_execution_hints, undefined);
        assert.equal((await f.read(ticket.id)).ticket.revision, cleared.revision);
        const list = (await f.app.execute(f.worker.id, 'ticket_list', { project_id: f.project.id })) as any;
        assert.equal(list.tickets[0].execution_hints, undefined);
      },
    );
    check('atomically distributes next work to concurrent agents', async (f) => {
      for (let i = 0; i < 16; i++) await f.ticket();
      const claims = await Promise.all(Array.from({ length: 16 }, () => f.claim()));
      assert.equal(new Set(claims.map((result) => result.ticket.id)).size, 16);
    });
    check('deduplicates retries and rejects changed inputs', async (f) => {
      const input = {
        tickets: [{ title: 'One ticket', description: 'One description', criteria: ['One criterion'] }],
        idempotency_key: randomUUID(),
      };
      const [a, b] = await Promise.all([
        f.call(f.worker.id, 'tickets_create', input),
        f.call(f.worker.id, 'tickets_create', input),
      ]);
      assert.deepEqual(a, b);
      await assert.rejects(
        f.call(f.worker.id, 'tickets_create', {
          ...input,
          tickets: [{ ...input.tickets[0], title: 'Different' }],
        }),
        hasCode('IDEMPOTENCY_CONFLICT'),
      );
    });
    check('rejects stale revisions and superseded lease tokens', async (f) => {
      const ticket = await f.ticket();
      const first = await f.claim(ticket.id);
      await assert.rejects(
        f.call(f.worker.id, 'ticket_update', {
          ticket_id: ticket.id,
          expected_revision: ticket.revision,
          title: 'Changed',
        }),
        hasCode('VERSION_CONFLICT'),
      );
      f.clock.now = new Date(f.clock.now.getTime() + 601000);
      const second = await f.claim(ticket.id, f.other.id);
      assert.notEqual(first.claim.token, second.claim.token);
      await assert.rejects(
        f.call(f.worker.id, 'ticket_checkpoint', {
          ticket_id: ticket.id,
          claim_token: first.claim.token,
          progress: 'stale',
        }),
        hasCode('CLAIM_EXPIRED'),
      );
    });
    check('orders durable events without gaps under concurrent writes', async (f) => {
      const ticket = await f.ticket();
      const initial = (await f.app.execute(f.worker.id, 'changes_since', {
        project_id: f.project.id,
      })) as any;
      await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          f.call(f.worker.id, 'ticket_note', { ticket_id: ticket.id, body: `note ${i}` }),
        ),
      );
      const result = (await f.app.execute(f.worker.id, 'changes_since', {
        project_id: f.project.id,
        cursor: initial.next_cursor,
      })) as any;
      assert.deepEqual(
        result.events.map((e: any) => e.seq),
        Array.from({ length: 12 }, (_, i) => initial.next_cursor + i + 1),
      );
    });
    check('indexes text independently and rejects stale index writes', async (f) => {
      const ticket = await f.ticket();
      const source = (await f.app.sourceDocument(f.storage, 'ticket', ticket.id))!;
      await f.search.indexText(source);
      if (f.search.capabilities?.semantic !== false)
        await f.search.indexVector(source, testEmbeddings.profile, [1, 1, 0.2]);
      assert.ok((await f.search.search(f.project.id, 'database', 10)).some((hit) => hit.id === ticket.id));
      await f.search.indexText({ ...source, revision: source.revision + 1, archived: true });
      await f.search.indexText(source);
      assert.equal((await f.search.search(f.project.id, 'database', 10)).length, 0);
    });
    check('reports index coverage and invalidates snapshots after indexing', async (f) => {
      const ticket = await f.ticket();
      const source = (await f.app.sourceDocument(f.storage, 'ticket', ticket.id))!;
      assert.equal((await f.search.coverage(f.project.id, testEmbeddings.profile)).documents, 0);
      await f.search.indexText(source);
      assert.equal((await f.search.coverage(f.project.id, testEmbeddings.profile)).documents, 1);
      if (f.search.capabilities?.semantic !== false)
        await f.search.indexVector(source, testEmbeddings.profile, [1, 1, 0.2]);
      const complete = await f.search.coverage(f.project.id, testEmbeddings.profile);
      assert.equal(complete.embedded, f.search.capabilities?.semantic === false ? 0 : 1);
      assert.ok(Date.parse(complete.observed_at));
      await f.search.indexText({ ...source, revision: source.revision + 1, archived: true });
      assert.equal((await f.search.coverage(f.project.id, testEmbeddings.profile)).documents, 0);
    });
    check(
      'finds filtered and eligible hits beyond the first search page without changing ranks',
      async (f) => {
        const template = await f.ticket({ labels: ['target'] });
        const source = (await f.app.sourceDocument(f.storage, 'ticket', template.id))!;
        const blockers = Array.from({ length: 105 }, (_, i) => ({
          ...template,
          id: `00000000-${f.project.id.slice(9, 23)}-${f.project.id.slice(-8)}${i.toString(16).padStart(4, '0')}`,
          key: `${f.project.key}-SEARCH-${i}`,
          status: 'backlog' as const,
          labels: [],
        }));
        const eligible = {
          ...template,
          id: `ffffffff-ffff-4fff-8fff-${f.project.id.replaceAll('-', '').slice(0, 12)}`,
          key: `${f.project.key}-SEARCH-OK`,
        };
        await f.storage.transaction(f.project.id, async (tx) => {
          for (const ticket of [...blockers, eligible]) await tx.put('tickets', ticket);
        });
        const knowledge = (await f.call(f.worker.id, 'knowledge_write', {
          title: source.title,
          body: source.text,
          kind: 'note',
        })) as { id: string };
        for (const document of [
          ...[...blockers, eligible].map((ticket) => ({ ...source, id: ticket.id })),
          { ...source, id: knowledge.id, kind: 'knowledge' as const, revision: 1 },
        ]) {
          await f.search.indexText(document);
          if (f.search.capabilities?.semantic !== false)
            await f.search.indexVector(document, testEmbeddings.profile, [1, 1, 0.2]);
        }
        // Candidates are indexed directly; leave no setup jobs in a shared contract database.
        await f.storage.transaction(f.project.id, async (tx) => {
          await tx.remove('jobs', `ticket:${template.id}`);
          await tx.remove('jobs', `knowledge:${knowledge.id}`);
        });
        const semantic =
          f.search.capabilities?.semantic === false
            ? undefined
            : { profile: testEmbeddings.profile, vector: [1, 1, 0.2] };
        const first = await f.search.search(f.project.id, 'database', 100, semantic);
        assert.equal(first.length, 100);
        assert.ok(!first.some((hit) => hit.id === eligible.id));
        const streamed = await f.storage.readSnapshot(async (reader) => {
          const pages = f.search.rankedPages?.(reader, f.project.id, 'database', semantic);
          if (!pages) return undefined;
          const hits = [];
          for await (const page of pages) hits.push(...page);
          return hits;
        });
        if (!f.search.capabilities?.pagination && !streamed) {
          await assert.rejects(
            f.app.execute(f.worker.id, 'search', {
              project_id: f.project.id,
              query: 'database',
              labels: ['target'],
              limit: 1,
            }),
            hasCode('UNSUPPORTED_SEARCH'),
          );
          return;
        }
        const expectedCount = blockers.length + 2;
        if (f.search.capabilities?.pagination) {
          const ranked = [...first, ...(await f.search.search(f.project.id, 'database', 100, semantic, 100))];
          assert.equal(ranked.length, expectedCount);
          assert.ok(ranked.findIndex((hit) => hit.id === eligible.id) >= 100);
          const pages = [];
          for (let offset = 0; offset < ranked.length; offset += 17)
            pages.push(...(await f.search.search(f.project.id, 'database', 17, semantic, offset)));
          assert.deepEqual(pages, ranked);
          if (streamed) assert.deepEqual(streamed, ranked);
        } else {
          assert.equal(streamed!.length, expectedCount);
          assert.deepEqual(streamed!.slice(0, 100), first);
        }
        for (const filters of [
          { status: 'ready' },
          { labels: ['target'] },
          { kind: 'knowledge' },
          { kind: 'ticket', status: 'ready', labels: ['target'] },
        ]) {
          const result = (await f.app.execute(f.worker.id, 'search', {
            project_id: f.project.id,
            query: 'database',
            limit: 1,
            ...filters,
          })) as { results: { id: string }[] };
          assert.deepEqual(
            result.results.map((hit) => hit.id),
            [filters.kind === 'knowledge' ? knowledge.id : eligible.id],
          );
        }
        const unpaged: SearchAdapter = {
          capabilities: { semantic: false },
          configure: (profile) => f.search.configure(profile),
          indexText: (document) => f.search.indexText(document),
          indexVector: (document, profile, vector) => f.search.indexVector(document, profile, vector),
          search: (project, query, limit, semantic) => f.search.search(project, query, limit, semantic),
          coverage: (project, profile) => f.search.coverage(project, profile),
          health: () => f.search.health(),
          close: async () => {},
        };
        await assert.rejects(
          createApplication({ storage: f.storage, search: unpaged }).execute(f.worker.id, 'search', {
            project_id: f.project.id,
            query: 'database',
            labels: ['target'],
            limit: 1,
          }),
          hasCode('UNSUPPORTED_SEARCH'),
        );
        await f.storage.transaction(f.project.id, async (tx) => {
          for (const ticket of blockers) await tx.put('tickets', { ...ticket, status: 'cancelled' });
        });
        const result = (await f.app.execute(f.worker.id, 'search', {
          project_id: f.project.id,
          query: 'database',
          limit: 1,
        })) as { results: { id: string }[] };
        assert.deepEqual(
          result.results.map((hit) => hit.id),
          [knowledge.id],
        );
      },
    );
    check('retains immutable GitHub evidence and its exact SHA/check metadata', async (f) => {
      const ticket = await f.ticket();
      const row: GitHubEvidence = {
        id: randomUUID(),
        project_id: f.project.id,
        ticket_id: ticket.id,
        actor_id: f.worker.id,
        repository: 'example/repository',
        pull_request_number: 1,
        head_sha: 'a'.repeat(40),
        observed_head_sha: 'a'.repeat(40),
        status: 'passed',
        requirements_revision: 1,
        ticket_revision: 1,
        checks: [
          {
            name: 'verify',
            required_app_id: 15368,
            run_id: 1,
            app_id: 15368,
            head_sha: 'a'.repeat(40),
            status: 'completed',
            conclusion: 'success',
            url: 'https://github.com/example/repository/actions/runs/1',
          },
        ],
        observed_at: f.clock.now.toISOString(),
      };
      await f.storage.transaction(f.project.id, (tx) => tx.put('github_evidence', row));
      assert.deepEqual(await f.storage.readSnapshot((reader) => reader.get('github_evidence', row.id)), row);
      await assert.rejects(
        f.storage.transaction(f.project.id, (tx) => tx.put('github_evidence', { ...row, status: 'failed' })),
        hasCode('CONFLICT'),
      );
      await assert.rejects(
        f.storage.transaction(f.project.id, (tx) => tx.remove('github_evidence', row.id)),
        hasCode('IMMUTABLE_EVIDENCE'),
      );
      assert.deepEqual(await f.storage.get('github_evidence', row.id), row);
    });
    check('leases each indexing job once and fences stale job completions', async (f) => {
      const ticket = await f.ticket();
      const jobs = await f.storage.leaseJobs(1000, 60000);
      const job = jobs.find((item) => item.entity_id === ticket.id);
      assert.ok(job);
      assert.equal(
        (await f.storage.leaseJobs(1000, 60000)).some((item) => item.id === job.id),
        false,
      );
      await f.call(f.worker.id, 'ticket_update', {
        ticket_id: ticket.id,
        expected_revision: ticket.revision,
        title: 'New title',
      });
      await f.storage.finishJob(job);
      assert.ok(await f.storage.get('jobs', job.id));
    });
  });
}
