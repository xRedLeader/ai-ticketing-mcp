# Adapter development

The application owns workflow, permissions, review policy, graph validation, and context assembly. MCP is a transport over those operations. Backend-specific types and SQL remain inside adapters, their migrations, and operational scripts.

## Interfaces

`StorageAdapter` provides typed reads, consistent read-only snapshots, bounded filtered queries, an ordered work-candidate query, atomic transactions, durable job leasing, migration, health, metrics, and shutdown. `Transaction` adds record writes and removal. Dates cross this boundary as UTC ISO strings, identifiers as strings, and events as safe integer sequences. JSON fields contain validated evidence or metadata.

`SearchAdapter` prepares an embedding profile, indexes text and vectors, retrieves candidates, reports coverage, checks health, and closes. It can share a database with storage or use a separate service. Search returns source identifiers and revisions; the application rechecks access, archive state, and revision against authoritative storage before returning text.

Optional `capabilities.semantic:false` declares full-text-only search. The application skips query/document embeddings and reports the capability explicitly; absent capabilities preserve semantic support. Coverage accepts an optional profile and reports zero embedded documents when no profile or vector support is available. `ApplicationOptions.embeddings` may be omitted for full-text operation.

Advertise `capabilities.pagination:true` when `search(projectId, query, limit, semantic, offset)` returns complete ranked pages with stable scores and source-ID ties for an unchanged index. Apply pagination after lexical/semantic rank fusion. The application checks ticket metadata in batches and reads criteria only for eligible tickets. It continues until the requested number of eligible hits is found or the ranking ends.

An optional `rankedPages(reader, projectId, query, semantic)` can stream unique hits in rank order using the supplied storage snapshot, up to 100 hits per page. Return `undefined` for an unrelated reader. The built-in adapters stream one database ranking per search, so PostgreSQL computes semantic fusion once even when filters need later pages. Separate search stores fetch ranking pages outside storage transactions. The application rechecks earlier selections together with each new page so all returned results pass their filters in one snapshot. A custom adapter without pagination receives `UNSUPPORTED_SEARCH` when a full candidate page cannot satisfy the request.

`EmbeddingProvider` exposes its model/profile/dimensions and generates query/document vectors. The supplied HTTP implementation supports Ollama and OpenAI-compatible APIs. Document inputs are split into 6,000-character pieces; normalized mean pooling includes every piece in one document vector. This favors a small index over passage-level semantic precision. Changing the chunking algorithm requires a new profile and reindexing.

### Storage field types

The supplied adapters share a table and column map in [fields.ts](../src/adapters/fields.ts). Update it with every persisted field. Scope representation exceptions to their table. For example, `milestones.outcome` is text in PostgreSQL and a single JSON string in SQLite, while `execution_observations.outcome` holds structured JSON. Keep existing migrations immutable.

The SQLite and PostgreSQL storage-field tests compare that map to migrated schemas and repeat each field's encode and decode cycle 50 times. Include a fixture for any new kind. Custom adapters may implement `fieldSamples()` for [worker diagnostics](operations.md#monitor-stored-values).

## Required storage guarantees

- Optional managed branch dispatch advertises `branchDispatches: true` and adds `Tables.branch_dispatches`. Apply PostgreSQL `031_branch_dispatches.sql` / SQLite `023_branch_dispatches.sql`, map all fields and JSON `dispatch`, and reject deletion with `IMMUTABLE_BRANCH_DISPATCH`. Reservations, exact host/budget/claim fences, native launch and observed completion use the project transaction. Exhaustive table maps need the new key; adapters without the capability keep ordinary workflow behavior. Run `registerBranchDispatchContractTests` from `src/testing/branch-dispatch-contracts.ts`. See [parallel branches and verified joins](branch-dispatch.md).

- Optional research advertises `researchSpikes: true`, adds `Tables.research_spikes`, persists `Ticket.work_kind` (`delivery` by default, `research` for private backing work), and stores optional JSON `IdeaTicket.spike_ids`. Apply PostgreSQL `030_research_spikes.sql` / SQLite `022_research_spikes.sql` and run exported `registerResearchContractTests` against a reopenable store. Ordinary candidate queries must filter delivery work before pagination. Preserve the first-claim budget anchor and reject changes to completed results or deletion; claims, checkpoints, completion, provenance, events and receipts use the project transaction. Question/findings/evidence participate in optional-table-aware artifact pin scans. Adapters without this capability retain ordinary delivery behavior; exhaustive `Tables` maps need the new key when upgrading. See [research semantics](research.md).
- Optional idea intake advertises `ideaIntake: true` and adds `Tables.ideas` and `Tables.idea_tickets`. Map every field in both records, preserve same-project composite foreign keys, and make provenance insert-only with update/deletion rejected. Apply PostgreSQL `028_ideas.sql` / SQLite `020_ideas.sql` and run exported `registerIdeaContractTests`. Idea decisions, delivery tickets, criteria, provenance, event counters and retry receipts commit under one project transaction. Existing adapters without the capability retain ordinary ticket reads and receive `UNSUPPORTED_IDEAS` for idea operations; exhaustive TypeScript `Tables` maps need the two new keys when upgrading.
- Optional milestones advertise `milestones: true` and implement `Reader.milestoneProgress(projectId, milestoneId)` on storage, transaction readers, and read-only snapshots. Add `Tables.milestones` and `Tables.milestone_memberships`; exhaustive table mappings need both keys when upgrading TypeScript contracts. Apply PostgreSQL `029_milestones.sql` / SQLite `021_milestones.sql` and run exported `registerMilestoneContractTests`. A membership's `id` is the ticket ID, enforcing at most one milestone per ticket; composite foreign keys enforce that its ticket and milestone belong to the same project. Aggregate only the requested milestone: count each member's current ticket status, and count acceptance only for `done` with `approved_submission_id` resolving to the same project/ticket and current `requirements_revision`. Do not approximate progress with a bounded `find` page. List/member pagination, acceptance counts, and authorization share a read snapshot. Membership edits and confirmations use the project transaction; grouping never changes ticket revisions, claims, indexing jobs or dependencies. Adapters without this capability retain ordinary ticket reads and invalidation behavior. Milestone text participates in artifact-reference pinning when retention is enabled.

- Claim handoffs add private `Tables.claim_handoffs`: preserve the exact checkpoint/project/ticket, source and recipient actor IDs, source-generation hash and ticket/requirements revision pins. Rows are insert-only; duplicate IDs conflict and removal rejects with `IMMUTABLE_HANDOFF`. They must commit with the offered checkpoint, while acknowledgment replaces the claim, writes its receipt and packs context in the existing project transaction. Apply PostgreSQL `027_claim_handoffs.sql` / SQLite `019_claim_handoffs.sql` and run exported `registerHandoffContractTests`. Never expose private generation hashes through context or checkpoint reads. See [claim handoff](claim-handoff.md).
- `transaction(scope, callback)` serializes mutations within the scope and commits all records together. Exceptions roll everything back. Uncommitted writes cannot become visible outside the transaction.
- `readSnapshot<T>(work: (reader: Reader) => Promise<T>): Promise<T>` is required. It supplies one consistent read-only view without taking the project mutation lock. PostgreSQL uses a read-only repeatable-read transaction. Standalone context collects and authorizes its source data in this snapshot, then releases it before fingerprinting and token packing; combined claims retain their atomic mutation transaction.
- A project is a write scope. Project counters, tickets, claims, receipts, indexing jobs, and audit events commit together. Catalog operations use a separate scope.
- Event sequence allocation must occur under the scope lock. A plain auto-increment sequence allocated before commit is insufficient: concurrent commits can otherwise cause polling clients to skip events.
- Optional durable wake decisions advertise `wakeDecisions: true` and add `Tables.wake_conditions`. Preserve one registration per ticket, its project/ticket foreign key, exact integer cursor/revision/generation, JSON condition/observations/pending reasons/active decision, UTC deadline, deadline latch and finished token. Cursor advancement, queued reasons, consumption grants and audit events commit under the same project lock. Reject deleting this row with `IMMUTABLE_WAKE`. Apply PostgreSQL `019_durable_wakes.sql` / SQLite `011_durable_wakes.sql`, and run exported `registerWakeContractTests` from the testing entry point against a reopenable backend. See [durable wakes](durable-wakes.md) for authorization, replay and consumption semantics. Existing adapters without this capability retain ordinary application/companion behavior; exhaustive `Tables` mappings need the new key when upgrading their TypeScript contracts.
- A receipt key identifies actor, project scope, operation, and idempotency key. Preserve its result and input hash durably. Adapters can provide `pruneReceipts(before)` for the worker's configurable retention window.
- Claims have unique ticket ownership. Lease replacements change the token. Domain checks run inside the same transaction as the write.
- Job leasing must be atomic across workers. Completion must match both lease token and revision so an old worker cannot remove a newer indexing job.
- Durable script execution is optional. Advertise `executionRuns: true` only with `execution_jobs`, `continuations`, `execution_controllers`, `execution_attempts`, and `execution_observations`, plus `Transaction.compareExecutionRun` and `Transaction.lockExecutionController`. Keep these separate from indexing jobs. Lock the permanent store-wide controller singleton until transaction commit: PostgreSQL uses `SELECT ... FOR UPDATE`, SQLite serializes writes. Controller acquisition and project result/continuation writes must lock the same row, including first acquisition, so takeover cannot interleave with publication. Keep attempts/observations insert-only, reject deletion, and compare the prior run state, reservation token and lease before updating. Exhaustive `Tables` maps must include all five keys. Shared execution/recovery contract suites cover both adapters. Recovery migrations append PostgreSQL `015_execution_recovery.sql` and SQLite `007_execution_recovery.sql`; preserve earlier full filenames even where independent histories share numeric prefixes. Use the [controlled restart/upgrade procedure](execution-companion.md#controlled-upgrade); do not hot-reload the earlier SQLite project-memory table rebuild.
- `knowledge` is the current projection; each application write atomically inserts its complete snapshot into `knowledge_revisions` with ID `<knowledge_id>:<revision>`. Snapshots preserve sources, proposal/acceptance state, verification evidence and reviewer identity, content author, archive state, structured `fact`, `expires_at`, and `supersedes`. `put('knowledge_revisions', ...)` is insert-only (duplicate IDs conflict); `remove` rejects both knowledge tables with `IMMUTABLE_KNOWLEDGE`. Both supplied databases also reject direct snapshot updates/deletes. Preserve the composite project/knowledge foreign key and unique project/knowledge/revision identity. Legacy migration backfills only the known current revision with empty (unknown) sources and unverified/proposed state. Live validity evaluation uses authorized primary-storage reads, not indexed metadata; accepted snapshots retain supersession even when a replacement is later withdrawn.
- Configured webhooks require optional `leaseDeliveries(targetFingerprint,limit,leaseMs)` and `finishDelivery(delivery,outcome)` methods; missing methods fail application construction. Default operation does not require them. `outbound_deliveries` stores exact JSON text and an immutable event/destination binding, inserted atomically with events. Generic `put` is insert-only (duplicates conflict); `remove` rejects `IMMUTABLE_DELIVERY`. Lease only due unsent rows for the requested fingerprint, with a fresh token and incremented attempt counter capped at 2,147,483,647. Batch limits are 1–100 and leases 1–3,600,000 milliseconds. Finish only a matching non-null lease token on an unsent row; stale acknowledgements do nothing. Success clears locks and errors; failure stores only a fixed uppercase error code and retry time, then clears locks. Preserve event/project foreign keys and unique event/destination pairs. Optional `deliveryMetrics` reports pending/failed rows and safely bounded total attempts, including rows for former destinations.
- `workCandidates` returns ordered, potentially eligible tickets. Prefiltering in the adapter improves speed; the application still checks workflow eligibility inside the transaction.
- `workCandidates` accepts an optional final `SchedulingPolicy`, defaulting to `priority_age`. Adapters advertise supported policies through optional readonly `schedulingPolicies`; absence means only the original priority/creation/ID ordering. Both supplied adapters support `unblocking`: strict priority, then a FIFO group aged at least 24 hours from creation, then younger tickets by unfinished direct dependent count descending and creation/ID ties. Count only same-project direct `blocks` targets outside `done`/`cancelled`; use the caller's fixed timestamp for age and live-claim filtering. Keep all eligibility filters and bounded single-query selection, without per-candidate scoring queries or transitive expansion. Project migration 012 (PostgreSQL) / 004 (SQLite) adds the nullable override without changing existing project defaults; decode null as an absent optional field.
- `unansweredQuestions(projectId,ticketId,blocking,limit,offset)` returns only unanswered questions matching the exact blocking flag, ordered by creation time and ID. Multiple answers cannot duplicate results. Context reads and authorization use the supplied snapshot or mutation-transaction reader.
- `find` supports equality, null, `in`, and `gt`, stable ordering, offset, and bounded limits. No arbitrary SQL crosses the interface.

A non-SQL backend can implement these operations using its native transactions and conditional writes. A backend unable to supply the guarantees is not a compatible production adapter. Do not emulate a transaction by saving records one by one without atomic rollback.

Existing custom storage adapters must add `readSnapshot` before upgrading. Use a native consistent read-only snapshot or equivalent view; routing it through the project mutation lock defeats the standalone-context concurrency guarantee.

The project-memory storage contract is a breaking update for custom adapters: implement the required `Knowledge.sources`, `status`, and `verification` fields and the `Tables.knowledge_revisions` table before upgrading the application. Apply adapter-owned append-only migrations without resetting existing data; the supplied upgrades are PostgreSQL `013_project_memory.sql` and SQLite `005_project_memory.sql`. Backfill each existing record's known current revision as an immutable snapshot with unknown sources and unverified/proposed state, then retain every subsequent revision atomically with the current projection. Run the adapter contract suite and the exported `registerKnowledgeContractTests` suite in `src/testing/knowledge-contracts.ts` against the replacement backend. MCP input/output additions remain backward compatible; the package version is assigned separately at release.

The validity extension also requires nullable `Knowledge.fact`, nullable UTC `expires_at`, and `supersedes` (an array of knowledge identity/revision pairs) on both current rows and immutable revisions. Apply PostgreSQL `017_memory_validity.sql` / SQLite `009_memory_validity.sql` before restarting the application; defaults preserve existing rows as unstructured evidence without expiry or supersession. Update custom adapter codecs and snapshots together. `SearchDocument.memory` adds live validity and contradiction count, and its `trusted_reuse` flag is now boolean. Existing stored search metadata remains non-authoritative. The shared knowledge suite covers source changes, checkpoint requirement pins, transitive invalidation, persisted expiry/supersession, contradictions, archived support, revoked access, and unchanged ticket evidence requirements.

Explicit cross-project fact sharing requires `Tables.knowledge_promotions` and PostgreSQL `022_shared_memory.sql` / SQLite `014_shared_memory.sql`. Store the selected `fact` as JSON, retain the exact immutable source knowledge identity/revision, and permit only the first withdrawal to update a share. Reject share deletion and changes to its identity, source, selected fact, author, or creation time. Promotion and withdrawal receipts/events commit under the destination project lock; source-owner withdrawal does not grant destination read access. Do not add promotion records to indexing jobs or search documents. Run `registerSharedMemoryContractTests` from `src/testing/shared-memory-contracts.ts` against replacement backends.

Execution companion compatibility now also requires `StorageAdapter.executionLaunchStorage`, an immutable same-physical-store descriptor: `{ adapter: 'sqlite', filename: ABSOLUTE_CANONICAL_PATH }` or `{ adapter: 'postgres', connection_string: DATABASE_URL }`. The detached supervisor supports these two built-in storage protocols and receives this trusted bootstrap only over private stdin; the recipe never receives storage credentials. Custom adapters without a compatible descriptor now fail companion construction, while ordinary application/MCP operation remains supported. Capacity admission and synchronous native spawn must hold the same project/controller locks as takeover. Never-started recovery settlement is accepted only for a still-reserved pre-dispatch observation; missing launch evidence is insufficient.

Operator controls additionally require `Tables.execution_admissions` and `Tables.execution_cancellations` (seven execution tables in total). Serialize admission pause and cancellation requests with the same controller singleton and project transaction as reserve/admit/dispatch. Keep cancellation request identity and reconciliation evidence durable; never infer cleanup or effect rollback from lease expiry or a missing process. Reject deletion of these records. Apply PostgreSQL `016_execution_control.sql` / SQLite `008_execution_control.sql` and run `registerExecutionControlContractTests` from `src/testing/execution-control-contracts.ts` against the replacement adapter.

## SQLite adapters

Node 24's built-in SQLite and FTS5 implementation is available through one coordinated factory:

```ts
import { createSqliteAdapters } from 'ai-ticketing-mcp/sqlite';

const { storage, search } = createSqliteAdapters('.local/ticketing.sqlite');
await storage.migrate();
// Supply storage/search to createApplication; no embedding provider is required.
// After stopping requests and indexing:
await Promise.all([search.close(), storage.close()]);
```

The default path is `.local/ticketing.sqlite`; blank paths and `:memory:` are rejected because isolated readers require the same persistent file. Numbered migrations under `migrations/sqlite` preserve existing records. Project/ticket execution hints are nullable JSON columns; unset hints decode as absent fields.

WAL mode separates plain reads and read-only snapshots from the writer connection. Async transaction callbacks retain atomic rollback and never expose pending writes to outside readers. Every storage/search factory for the same canonical file shares an in-process writer queue. SQLite serializes all writes to that file across project scopes; other processes retry writer-lock acquisition asynchronously for up to five seconds. Use the callback's `tx.put/remove` for record changes; nested standalone writes are rejected instead of waiting on their own transaction. Document indexing runs after commit through durable jobs.

FTS5 matches query words with AND, ranks lexical matches with BM25, and breaks ties by source ID. Revision/archive guards match the storage contract. Vector indexing is explicitly unsupported, and coverage reports zero embeddings. Both close methods are idempotent; each handle waits for its queued work, and the shared writer closes after the final handle. Independent snapshots finish before their storage handle closes.

## Wiring a replacement

```ts
import { createApplication } from 'ai-ticketing-mcp';
import { MyStorage, MySearch } from './my-adapter.js';
import { MyEmbeddings } from './my-embeddings.js';

const storage = new MyStorage(configuration);
const search = new MySearch(configuration);
const embeddings = new MyEmbeddings(configuration);

await storage.migrate(); // Run separately with migration privileges in production.
await search.configure(embeddings.profile);
const application = createApplication({ storage, search, embeddings });
```

Use the exported `createMcpServer`, `createHttpServer`, and authentication helpers to attach transports, or invoke `application.execute(actorId, operation, input)` in your own authenticated host. Identity must come from trusted authentication, never caller-supplied tool arguments.

The bundled CLI chooses PostgreSQL. A custom entry point imports and registers your adapter explicitly; there is no dynamic plugin download or hidden global registry. Each adapter owns migrations and connection lifecycle. Migrating existing records between engines is separate from implementing a compatible adapter and needs a verified export/import process.

## Contract suite

```ts
import { registerAdapterContractTests } from 'ai-ticketing-mcp/testing';

registerAdapterContractTests('my backend', async () => {
  const storage = new MyStorage(testConfiguration);
  const search = new MySearch(testConfiguration);
  return {
    storage,
    search,
    dispose: async () => {
      await search.close();
      await storage.close();
    },
  };
});
```

Run with Node's test runner against an isolated real backend. The suite checks rollback, claim races, retry deduplication, stale revisions and tokens, ordered events, search freshness, and job fencing. Add backend-specific failure and restoration tests before claiming production support.

`indexVector` accepts an optional fourth exact-input SHA-256 hash. Optional `reuseVector` must atomically match profile/hash, reject newer revisions and archived documents, and invalidate coverage; adapters without it embed normally. Hash the raw `${title}\n${text}` input. Legacy nullable hashes are not backfilled without embedding.

Endpoint identity contributes to the default profile. Set an explicit shared `EMBEDDING_SPACE_ID` only for actual aliases of the same embedding space. Empty means unset. Change `EMBEDDING_REVISION` when weights change behind unchanged identity, then configure and rebuild.

Budget enforcement uses the local `o200k_base` vocabulary and ordinary text rules. Applications may inject `countReferenceTokens(serialized)` for deterministic checks. The optional `ApplicationOptions.referenceTokenMetrics:true` enables background accounting. After stopping requests, call `await app.closeTokenAccounting()` to drain the worker before reading final counters or disposing of the application. Injected counters run synchronously in their original process. Context budgets and excerpt limits always apply.

Configured GitHub integration also requires the optional ticket PR binding and protected `github_evidence` storage introduced by PostgreSQL migration 010 / SQLite migration 002. Custom adapters must implement that table/JSON mapping before enabling the integration: evidence is insert-only (duplicate IDs conflict), deletion is rejected with `IMMUTABLE_EVIDENCE`, and exact SHA/check data survives round trips. Existing adapters do not gain configured GitHub storage support merely by implementing readSnapshot; apply adapter-owned upgrade migrations without resetting existing data.

## Artifact retention capability

Advertise `artifactRetention: true` only with immutable `artifact_retirements` records and both `Transaction.lockArtifactReferences` and `Transaction.artifactPinned`. Shared reference writers/retrieval must serialize with exclusive retirement across processes; ordinary heartbeat does not join that lock. Implement exact active-work and conservative cross-project evidence/memory/provenance pin checks without materializing the store. Retired identities must remain durable after restart, and the application must commit the decision before physical deletion. Adapters without the capability keep retrieval and refuse retirement. The shared artifact-retention contracts cover ownership, references, restart gaps, race ordering and the explicit trusted CLI.
