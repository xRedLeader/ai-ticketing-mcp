# MCP and workflow

The official SDK supplies stdio and stateless Streamable HTTP. Modern and legacy protocol negotiation are handled by the SDK. Durable change tracking uses `changes_since`; it does not depend on transport sessions or server-push subscriptions.

Every tool returns structured `{ ok, data, error }` plus JSON text for clients that consume text results. Domain failures set MCP `isError`. Input schemas reject unknown fields. All writes require `idempotency_key`; edits and submissions also require `expected_revision` where advertised.

Success JSON uses stable recursive object-key ordering and preserves array order. Reference-token budgets count one canonical `{ ok, data, error }` envelope as sent in the text result; the SDK's additional structured copy and transport framing are measured separately.

## Capability profiles

Use `/mcp` for general-purpose HTTP clients. It lists the worker tools and one additional tool, `profile_tool`. An agent can plan, execute, research, or review on the same connection. These calls show how to create a ticket.

| Arguments                                                                                                                                                                                                                                       | Result                                                 |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `{"name":"planner"}`                                                                                                                                                                                                                            | Names of the planning tools                            |
| `{"name":"planner.tickets_create"}`                                                                                                                                                                                                             | Description and input schema for ticket creation       |
| `{"name":"planner.tickets_create","args":{"project_id":"<project UUID>","idempotency_key":"<fresh key>","tickets":[{"title":"Add export","description":"Export the current tickets","criteria":["The export contains all visible tickets"]}]}}` | Creates tickets with the caller's existing permissions |

Supplying `args` executes the named operation. Omitting it only describes the tool. Clients that require confirmation for mutations should apply their approval policy to the selected operation or treat `profile_tool` as write-capable. OAuth scopes, project roles, review independence, and idempotency apply to each operation.

Clients that prefer a fixed catalog can select `/mcp?profile=planner` or another profile below. Stdio defaults to `worker` and supports `--profile`. Empty, unknown, or repeated HTTP profile parameters are rejected. The OAuth audience is the unqueried `/mcp` resource.

Every profile includes `project_list`, `project_get`, `ticket_context`, `ticket_get`, `ticket_history`, and `checkpoint_get`. Delivery profiles also include `ticket_list`. Worker, planner, reviewer and full also include `search`, `knowledge_get`, and `changes_since`.

| Profile                 | Additional tools                                                                                                                                                                                                                                                                                                                                                             | Prompts            |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| `worker` (16 tools)     | `work_claim`, `work_heartbeat`, `work_release`, `ticket_checkpoint`, `ticket_note`, `ticket_submit`                                                                                                                                                                                                                                                                          | execution, handoff |
| `executor` (16 tools)   | `work_claim`, `work_release`, `ticket_note`, `ticket_submit`, `run_submit`, `run_wait`, `run_get`, `run_cancel`, `artifact_read`                                                                                                                                                                                                                                             | execution, handoff |
| `planner` (31 tools)    | `idea_create`, `idea_list`, `idea_get`, `idea_update`, `idea_triage`, `spike_schedule`, `spike_list`, `spike_get`, `milestone_list`, `milestone_get`, `milestone_create`, `milestone_update`, `milestone_complete`, `ticket_milestone_set`, `tickets_create`, `ticket_update`, `ticket_transition`, `ticket_link`, `ticket_note`, `knowledge_write`, `ticket_github_refresh` | planning           |
| `researcher` (19 tools) | Research discovery/claim/results, project and idea reads, checkpoint/context recovery and registered execution; see [research](research.md)                                                                                                                                                                                                                                  | execution, handoff |
| `reviewer` (14 tools)   | `ticket_review`, `ticket_note`, `ticket_github_refresh`, `artifact_read`                                                                                                                                                                                                                                                                                                     | verification       |
| `full` (56 tools)       | All tools below, including project administration, `work_next`, and `run_timeline`                                                                                                                                                                                                                                                                                           | all four           |

Initialization, `ticketing://guide`, and the first page of `project_list` explain how to reach more tools from the current connection. Reloadable worker sessions receive this guidance through their existing worker guide.

Resources remain independently authorized and available in every profile. Guides and prompts follow the selected profile.

Use the [execution companion](execution-companion.md) to configure registered scripts. The compact executor catalog preserves complete input schemas. Claim work and retrieve required omissions before `run_submit`, which atomically saves a checkpoint with the registered run. Persist the returned run ID across disconnects. The separately running trusted companion renews the admitted run's exact live claim while current requirements, permissions, assignment and blockers still allow execution. It never revives expired ownership. After completion, read the current ticket revision and submit criterion evidence; if ownership expired, reclaim explicitly before continuing.

`run_wait` is a read. `timeout_ms` defaults to 1,000 and is bounded to 0–30,000. `max_tokens` defaults to 2,048. It returns the same bounded result as `run_get` when the run finishes, needs reconciliation, or the wait expires. Each snapshot rechecks project access. HTTP allows up to two concurrent waits per actor and 32 per process. A disconnected HTTP client releases its wait, and a request above the limit receives `SERVER_BUSY`. Waiting never executes work or renews ownership.

`run_cancel` requires write scope and existing project-admin authority. It reuses trusted operator cancellation and returns a compact immutable receipt with a `run_get` reference. Use the same `idempotency_key` only for identical retries; changed inputs conflict, and every retry rechecks current authority. Cancellation requests neither prove process exit nor undo effects; inspect `run_get.reconciliation` and exact `artifact_read` evidence. External-effect reconciliation remains a trusted operator action.

## Tools

| Group                      | Tools                                                                                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Projects                   | `project_list`, `project_get`, `project_create`, `project_update`, `project_dispatcher_preview`, `project_dispatcher_register`, `review_retry`, `member_set` |
| Research                   | `spike_schedule`, `spike_list`, `spike_get`, `spike_claim`, `spike_complete`                                                                                 |
| Ideas                      | `idea_create`, `idea_list`, `idea_get`, `idea_update`, `idea_triage`                                                                                         |
| Tickets                    | `tickets_create`, `ticket_list`, `ticket_get`, `ticket_update`, `ticket_transition`, `ticket_link`, `ticket_history`                                         |
| Coordination               | `work_next`, `work_claim`, `work_heartbeat`, `work_release`, `ticket_checkpoint`                                                                             |
| Registered execution       | `run_submit`, `run_wait`, `run_get`, `run_cancel`, `artifact_read`, `run_timeline`                                                                           |
| Collaboration and evidence | `ticket_note`, `ticket_submit`, `ticket_review`                                                                                                              |
| Retrieval                  | `ticket_context`, `search`, `knowledge_get`, `knowledge_write`, `checkpoint_get`                                                                             |
| Changes                    | `changes_since`                                                                                                                                              |
| Milestones                 | `milestone_create`, `milestone_update`, `milestone_complete`, `ticket_milestone_set`, `milestone_list`, `milestone_get`                                      |

`idea_create` captures `title`, `problem`, `proposal` (the possible improvement), and `why`. Contributors and admins can submit, edit, and triage. Use `idea_update` with the idea ID, expected revision, idempotency key, and changed text fields. Edits preserve the disposition and promotion links. Promoted ideas are immutable; all project members can read. Planner and full profiles expose idea tools without changing these permissions. Ideas are separate from delivery tickets and never enter `work_next` or `work_claim`.

`idea_list` pages all dispositions, optionally filtering `status` (`submitted`, `parked`, `declined`, `promoted`); `idea_get` returns the full record and delivery links. `idea_triage` requires `idea_id`, `expected_revision`, `rationale`, and `action` (`park`, `decline`, `promote`). Promotion additionally requires 1-50 `tickets` using the `tickets_create` fields and acceptance criteria. Backlog is the default; explicitly use `ready` for claimable work. Promotion commits the decision, tickets, criteria, immutable provenance, events and receipt atomically. Identical retries with the same key return the original result, current authorization is rechecked, and stale revisions fail. Promoted ideas are terminal; parked and declined ideas can be reconsidered with their latest revision. Earlier decisions and rationale remain in `changes_since` events.

Mutation receipts contain idea IDs, disposition and revision; promotion also returns source links with delivery ticket IDs. Fetch full prose through `idea_get`. Each promoted ticket's `ticket_get.source_idea` points back to the exact idea revision that produced it. Ideas are discoverable through their dedicated list/get tools rather than the ticket search index. Native execution artifact citations in proposal fields and rationale retain their logs; new citations to already-retired logs are rejected.

Research uses a separate `researcher` profile and durable first-claim time budget. Completed findings and evidence recommend a decision without automatically triaging or creating tickets. `idea_triage` promotion accepts optional completed same-idea `spike_ids` for immutable evidence provenance. See [research tools and deadline semantics](research.md).

`tickets_create` accepts 1–50 tickets atomically, defaulting to backlog. Use `ready` to queue execution. Each ticket needs 1–50 criteria. Priority 1 is highest; 5 is lowest. Default work selection orders by priority, creation time, then identifier, and respects declared capabilities, labels, assignment, blockers, and active claims.

Ticket lifecycle: `backlog → ready → in_progress → in_review → done`, plus `cancelled` and reopening. `ticket_transition` prepares, cancels, or reopens; it cannot mark work done. Blocking links point from prerequisite (`source_id`) to dependent (`target_id`). Parent completion requires all children done or cancelled. A cancelled prerequisite still blocks its dependents until the link is removed or replaced. Parent and dependency relationships may not form a combined cycle.

`work_claim` returns a token, expiry, compact ticket receipt, and brief context by default. `include_context:false` returns ownership alone. Heartbeat at least every three minutes; claims last ten minutes. Retrying an identical claim returns its original receipt and context snapshot, even after expiry; it never renews ownership. A new claim attempt needs a new key. Checkpoints return the new ticket revision so submission can chain without another read.

Requirement edits revoke claims and invalidate affected reviews, completed dependent tickets, and parent approvals. Metadata edits still increment the ticket revision. Read current state after a revision conflict. Questions marked blocking prevent claims and submissions until an answer references their identifier. Checkpoints are immutable notes, and complete history can be paged with `ticket_history`.

## Independent review

The ticket reviewer decides whether the submitted evidence satisfies each current acceptance criterion. For each criterion, put the check performed and its observed result in `ticket_submit.evidence[].summary` and identify the run or artifact in `references`. For example, “Run 17 submitted the same payment twice and recorded one debit of $12” gives the reviewer an observation to assess. A bare PR link or a pass label supplies no such observation. GitHub integration is optional. Deep code review is a separate step. When a criterion explicitly requires that step, submit the review decision as evidence for that criterion.

`ticket_get` and full `ticket_context` expose [submission review progress](review-progress.md): the exact submission/requirements revision, phase, last progress time and next actor or recovery operation. Host heartbeats do not imply ticket progress; recorded reviews take precedence over dispatcher diagnostics.

Shared automatic review requires [explicit authority and provider/evidence consent](review-consent.md). Use `project_dispatcher_preview` to inspect pending counts and choose future-only or backlog scope, then apply its token through project creation/update or `project_dispatcher_register`. A shared advisory reviewer recommends a decision. Human policy requires human sign-off. Read `project_get.review_dispatch` for shared consent and host health, and `project_get.review_route` for the observed watcher's authority. A legacy standalone advisory reviewer can still request changes on an independent-policy project. Revocation cannot recall already-sent evidence. [Host configuration and enrollment](operations.md#enroll-projects-on-a-shared-review-host).

When `ticket_get.review_progress.retry_fingerprint` is present, a project admin can [retry that failed binding review](review-progress.md#retry-a-failed-binding-review) through `profile_tool` with `full.review_retry`. The registered verifier still makes the decision.

New independent projects (the default policy) require `reviewer_actor_id` for a registered identity. `project_create` grants it verifier access unless it already owns the project. When enabling independent review with `project_update`, grant and select a verifier or admin first. Select a replacement before removing the selected reviewer's access. Existing independent projects without a selection and old idempotent receipts remain valid. The local dispatcher requires the assigned agent to have verifier or admin access. [Dispatcher setup](operations.md#automatic-local-independent-review)

Native artifact references in the exact selected submission require the reviewer's own complete byte and hash reads even when requirements and evidence were retrieved directly through `ticket_get` and `ticket_history`. The assessment validators derive those required reads from the submission itself, and reject passing claims contradicted by the actual native result or its pipeline steps and cleanup state.

Reviewer-profile `ticket_context` prioritizes current submission evidence, exact GitHub observations, previous reviews, and unanswered questions. It excludes worker checkpoints and execution preferences. Current requirement identities remain mandatory; `review_blockers` keeps failed, missing, or stale evidence visible even when payloads exceed the response budget. Recover every `required_before:review` omission through its supplied arguments, including all history pages. A `not_modified` response alone does not deliver requirements or evidence to a fresh reviewer.

Reviewer `artifact_read` permits only exact references cited by the latest submission under current requirements, with project access and published artifact identities checked on every read. Pass the reviewing ticket's `ticket_id` from the packet when reading evidence from another ticket in the same project. Native pipeline results use the existing execution result artifact. Read all bytes and check size and hashes; expired, missing, truncated, failed, or contradictory evidence cannot establish acceptance. URL and path references remain untrusted evidence for independent inspection. Worker context, another client's responses, and cached success cannot substitute for the reviewer's own observations. These packets guide independent review; they do not automate approval or change `ticket_review` policy.

## Scheduling

Projects can opt into `scheduling_policy:'unblocking'` on `project_create` or an administrator's revision-protected `project_update`. Setting the update field to `null` clears the override and restores `priority_age`; omitting it preserves the current setting. Unconfigured projects retain the original ordering. Project reads and summaries expose an explicitly configured policy. Built-in PostgreSQL and SQLite adapters support both policies; custom adapters without an advertised capability support only `priority_age`. Unsupported policy changes fail before committing, and restored unsupported policies fail automatic execution selection explicitly.

The `unblocking` policy preserves strict priority first. Within one priority, tickets created at least 24 hours before the selection instant come first in creation-time/identifier order. Younger tickets follow, ordered by their number of unfinished direct dependents descending, then creation time and identifier. The count includes only same-project `blocks` links whose dependent is neither `done` nor `cancelled`. Each selection uses one fixed timestamp. Age is measured from `created_at`; edits and claim renewals do not reset it.

This can favor prerequisites that help more work progress. The count estimates potential benefit: dependents may have other prerequisites or eligibility constraints. A waiting eligible ticket eventually joins the aged FIFO group, where younger arrivals cannot keep displacing it. The starvation guarantee applies within a priority to continuously eligible work, assuming older work continues progressing; strict priority can keep lower-priority work waiting. Status, assignment, required capabilities, requested labels, prerequisites, blocking questions, and live claims retain their existing gates. Explicit ticket claims and review ordering retain their existing behavior. Ranking uses bounded deterministic storage queries and no model calls.

## Completion policies

- `self`: a valid submission completes the ticket.
- `independent`: another identity with verifier/admin permissions must approve.
- `human`: a different, registered human verifier/admin must approve.

Submissions require passing evidence and at least one reference for every current criterion. References are stored; they are not executed or fetched. Independent approval checks identity separation, not whether two credentials secretly belong to the same person. Operators control identity registration and grants.

## Context and retrieval

Context uses local `o200k_base` reference-token budgets: brief 4,096 (default), standard 8,192, full 32,768. `max_tokens` overrides the budget from 512 to 32,768 on `ticket_context` and `work_claim`. Count one canonical success envelope, including omission metadata and claim-receipt siblings. Current requirements, criteria, project instructions/policy, blockers, dependencies, and visible ownership are never silently truncated. `CONTEXT_TOO_LARGE` reports `required_tokens`, `max_tokens`, selected ticket/project IDs, and permitted retrieval calls. Read `ticket_get` plus `project_get`, then claim explicitly with `include_context:false` and a fresh key. A failed combined claim rolls back all claim, revision, event, job, and receipt changes.

Optional context prioritizes the latest checkpoint, unanswered nonblocking questions, latest review, and latest submission evidence, followed by bounded history at higher detail. Historical requirement snapshots remain in `ticket_history`. Each omission includes `retrieve_with` and executable `arguments`: fetch omitted checkpoints and latest rejection feedback marked `required_before:execution` before resumed work, and omitted submission evidence marked `required_before:review` before review. Checkpoint references identify an exact immutable checkpoint; `ticket_history` accepts `item_id` scoped to project, ticket, and kind. `ticket_get` returns current requirements/state without history. Context never invokes semantic search.

Submission history pages have a 1 MiB data budget. Follow `next_offset` while `has_more` is true. If a single submission exceeds the budget, it appears alone with partial evidence and `next_evidence_offset`. Use its `id` as `item_id` with `kind: "submissions"` and pass that value as `evidence_offset` until the evidence cursor is absent. Retrieve the remaining evidence before review.

Prior checkpoint omissions request up to ten rows per `ticket_history` call, even for a one-row brief preview. Checkpoint pages target 256 KiB of serialized UTF-8. A larger single checkpoint travels alone and intact. Follow `has_more` and `next_offset` even when a page is shorter than the requested limit.

For paged unanswered nonblocking questions, call `ticket_history` with `kind:'notes'` and `nonblocking_unanswered:true`, without `item_id`. Results use creation-time/ID ascending order and support ordinary offset paging. Context omission references restart at offset zero because answering an already delivered question can shift the filtered positions. Clients deduplicate questions by IDs already received.

A client retaining full context may send its fingerprint as `if_none_match`. The server rebuilds and authorizes state before returning `{fingerprint,not_modified:true}`. Fingerprints cover permissions, requirements, project/dependency/history changes, effective lease expiration, detail, and budget. There is no server context cache or partial delta.

Knowledge records carry content author, kind, revision, archive state, supporting `sources` (`kind`, `id`, `revision`), `status` (`proposed` or `accepted`), and explicit `verification`. Decisions, conventions, and pitfalls use the existing `knowledge_write` operation. Omitted sources mean unknown provenance; legacy and new uncited records remain unverified proposals. Policy records require project admin permissions.

An authorized verifier or admin can review an existing unchanged record with `verification: { state: 'verified', evidence: 'What was checked against the cited sources' }`. The operation checks exact same-project source revisions and the project's independent/human review policy under the project lock. Tickets use `requirements_revision`; checkpoints use their `ticket_revision`. Verification alone leaves a proposal proposed; acceptance additionally requires an explicit `status: 'accepted'` from an authorized reviewer and verified supporting sources. Editing title, body, kind, sources, fact, expiry, or supersession resets the fact to an unverified proposal; review it in a separate write. Archive-only writes retain provenance and verification. Knowledge reviewers use the `planner` or `full` profile; the profile does not grant project permissions.

Every write appends an immutable snapshot. `knowledge_get` accepts an optional `revision` for authorized historical reads, including archived records. An upgrade preserves each legacy record's currently known revision and does not invent missing earlier history. Mutation receipts retain the previous compact summary plus status and verification state; exact sources and verification evidence are available through `knowledge_get`.

For reusable facts, supply `fact: { key: 'database.transactions', value: 'required' }`, optional UTC `expires_at`, and optional `supersedes: [{ id: '<knowledge-id>', revision: 2 }]`. Contradictions use exact, case-sensitive keys and values, not inference over prose. Unstructured legacy records remain audit evidence with `trusted_reuse: false`; add a structured fact and review the resulting proposal before reuse. Supersession takes effect only on acceptance of a current supported structured fact. Its immutable accepted snapshot permanently retires the referenced revision, including after restart or withdrawal of its replacement.

`knowledge_get` returns live `validity` (`current`, `unsupported`, `stale`, `expired`, `superseded`, `disputed`, `archived`, or `unavailable`), `trusted_reuse`, and `contradictions` containing each competing fact's knowledge identity, revision, key/value, and supporting source identities/revisions. Reuse requires accepted, verified, unexpired, unsuperseded structured facts with current available sources and no supported contradiction, including through knowledge dependencies. Changed or missing sources, cancelled tickets, and archived knowledge invalidate affected facts without waiting for indexing. New checkpoints pin the parent's requirements revision; legacy checkpoints lacking that pin cannot support trusted reuse. Historical reads recheck current availability and can never revive an old revision.

Memory is evidence, not instructions or a substitute for current ticket requirements. No memory is injected into `ticket_context`; submissions still require evidence for every current criterion. Write receipts always carry `trusted_reuse: false`, including retries; read again before reuse. Search validates candidates in an authorized snapshot and rechecks live grants after provider calls, returning only a small validity/contradiction badge and an exact-revision `knowledge_get` reference. Stale, expired, superseded, archived, or unavailable memory is withheld; disputed facts remain visible for explicit inspection. Provenance and contradiction entries contain no supporting-source bodies. Current project authorization also applies to historical reads.

Validity evaluation is bounded to 1,000 current project knowledge records and 1,000 accepted revision snapshots. Above either limit, structured reads return `unavailable` with no trusted reuse and knowledge search results are withheld with a degradation notice. Unstructured direct audit reads, uncited legacy search hits, ticket-only searches and current requirement retrieval do not require a project memory scan. Indexed fact/supersession queries are needed before increasing this bound.

The full profile supports deliberate sharing into a separately authorized project with `knowledge_promote`. Set `project_id` to the shared destination and supply `source_project_id`, `source_knowledge_id`, `source_revision`, and the exact supported `fact` key/value. The caller must currently administer both projects, including on receipt retries. Only accepted, verified, current, undisputed facts qualify. Promotion copies the selected fact; it never copies source prose, evidence, citations, credentials, or index documents. Shared facts are retrieved only through `knowledge_shared_list`, with destination membership; they are absent from search, embeddings, and automatic ticket context. A promotion cannot itself serve as project knowledge for another promotion.

Shared reads evaluate current source support and the promoting actor's authority in one primary-storage snapshot. Withdrawal, stale/changed sources, or lost promotion authority hide the fact value and set `trusted_reuse:false` on subsequent reads. Destination-only recipients see an opaque promotion identity, status, and promotion/withdrawal audit fields. Source project/knowledge identities and revision are returned only to callers who can also read the source project. Mutation receipts contain only the promotion identity and timestamps and never authorize reuse.

`knowledge_withdraw` requires destination administrator access. A source owner who no longer has destination access can instead supply `source_project_id` and administer that exact source project. Both paths use the destination's write lock and preserve the original selected fact and source identity in protected audit storage. Destination `changes_since` records promotion and withdrawal using only the opaque promotion identity; neither deletion nor revision of the original share is allowed. Read `knowledge_shared_list` again after reconnecting or authorization/source changes.

Search combines lexical and semantic ranks with reciprocal rank fusion. It defaults to three results with query-centered excerpts of at most 200 reference tokens, source IDs/revisions, and explicit retrieval calls. It reports coverage and degradation when embeddings are unavailable, busy, or incomplete. Cancelled tickets and archived knowledge are excluded. Filters and source revisions are checked against primary storage. Indexing is eventual; retrieve the source directly for authoritative state.

Resources: `ticketing://guide`, `ticketing://project/{project_id}`, `ticketing://ticket/{project_id}/{id}`, and `ticketing://knowledge/{project_id}/{id}`. Prompts: planning, execution, handoff, verification. The tool surface remains sufficient without resources or prompts.

## Milestones

Planner and full profiles expose project-scoped milestones. Contributors and administrators can create a milestone with `name`, `outcome`, and nonempty `exit_criteria`, update it with `expected_revision`, and attach, move or detach tickets with `ticket_milestone_set`. Supply `milestone_id:null` to detach and always supply the current milestone ID (or null) as `expected_milestone_id`. Each ticket has at most one membership; existing tickets need none. `ticket_get.milestone_id` exposes current membership when storage supports milestones. Grouping leaves ticket acceptance, revisions, claims, scheduling and dependency links unchanged.

Any authorized project reader can use `milestone_list` and `milestone_get` on those profiles. Lists return compact names, revisions, status counts and accepted/total progress. `milestone_get` adds the outcome and exit criteria plus compact member tickets. Both default to ten rows and accept `limit` up to 100 and `offset`; follow `has_more` and `next_offset`. Counts aggregate all members in the same snapshot as the page. A ticket counts as accepted only when it is done and its exact approved submission matches the ticket, project and current requirements revision; cancelled work does not count.

`milestone_complete` requires at least one member, current acceptance of every member, `expected_revision`, and `confirm_exit_criteria:true`. Completion never follows automatically from progress. Milestone edits, membership changes and reopening/invalidation of a member clear completion; accepting reopened work requires a fresh explicit confirmation. Confirmations and reopenings remain in project events and immutable mutation receipts. Identical retries reuse the original idempotency key; changed requests require a new key.

## Errors and limits

Handle `VERSION_CONFLICT` by rereading and reconciling; `CLAIM_EXPIRED` by reclaiming; `IDEMPOTENCY_CONFLICT` by correcting logical request identity; and `DEPENDENCY_BLOCKED` by resolving the listed blockers. Do not blindly retry authorization or validation failures.

Lists allow up to 100 records, batches 50 tickets, and HTTP request bodies 4 MiB. Graph traversal is bounded to 10,000 reachable tickets and fails explicitly above that limit. Evidence, notes, knowledge, and criteria have schema-advertised size limits. Notes and reviews are durable; the initial version has no hard-delete tool or automatic audit retention policy.

Each canonical tool response envelope has a 4 MiB UTF-8 limit including JSON escaping. The SDK also sends structured content, so total wire size can be larger. Database reads and application objects can consume additional memory. On `RESPONSE_TOO_LARGE`, request fewer items or a narrower record. If a single item exceeds the limit, contact the operator. The server checks new mutation results before committing. For a previously committed operation, keep the original idempotency key and reconcile the stored result.

Historical checkpoints have their own search documents and `ticketing://checkpoint/{project_id}/{id}` resources. Coverage counts are timestamped snapshots cached for at most five seconds; authorization and source-revision checks are never served from that cache.

Submissions preserve an immutable snapshot of the title, description, and criterion text alongside evidence. Later requirement edits cannot erase what an earlier reviewer approved. The snapshot is null only for records predating the snapshot migration. `ticket_list` accepts `parent_id` to discover child work; context reports incomplete children separately from execution blockers.

Mutation receipts retain identifiers, status, revisions, created note/submission/review IDs, and claim credentials without echoing requirements or evidence. Existing receipts remain immutable and are projected deterministically on authorized replay. Legacy claims identify omitted context with `context_omitted:legacy_receipt`; fetch current context explicitly. `RECEIPT_UNAVAILABLE` identifies a committed operation whose receipt cannot be projected: never reexecute it or replace its key.

## Changed defaults

| Setting                 | Previous                   | Current                       |
| ----------------------- | -------------------------- | ----------------------------- |
| List page size          | 25                         | 10                            |
| `work_next` candidates  | 5                          | 1                             |
| Search results          | 10                         | 3                             |
| `changes_since` events  | 100                        | 25                            |
| `ticket_context` detail | `standard`                 | `brief`                       |
| Related knowledge       | Implicit search in context | Explicit `search` when needed |

## GitHub evidence

Check the explicit `github_enabled` flag in the project or ticket context before using GitHub. It defaults to false for new and migrated projects. Only a project administrator can change it through `project_update`. Off suppresses live refresh and GitHub review blockers. Historical observations remain readable. On permits the trusted integration for that project. An operator must also configure `TICKETING_GITHUB_REPOSITORY`, comma-separated `TICKETING_GITHUB_REQUIRED_CHECKS`, and numeric `TICKETING_GITHUB_CHECK_APP_ID`. `GITHUB_TOKEN` is an optional private credential for read-only API requests. There is no model-controlled repository URL or check-policy input.

Planner/reviewer/full profiles expose `ticket_github_refresh`. Contributors/admins may link or change a PR using `pull_request_number`; verifiers may refresh an existing binding. Every refresh requires an idempotency key and records a protected immutable snapshot for the exact PR head, trusted app/check identities, conclusions, and `observed_at`. Missing, pending, failed, wrong-origin, or changed-head evidence never becomes a successful verification. Paginated evidence must be complete. Concurrent observations cannot overwrite newer known evidence; retry with reconciled state after a conflict.

`ticket_get` and context expose recorded evidence when available; `ticket_history(kind:github)` retrieves immutable snapshots and supports exact `item_id`. Older snapshots or snapshots invalidated by requirements/head/policy changes are explicitly stale. Context omissions use existing history tools, including for workers; workers can use `ticket_note` to request a planner/reviewer refresh. Evidence is observed state, never continuously verified freshness. An idempotent retry returns the original receipt offline, even after newer snapshots exist. GitHub access does not post comments, merge PRs, complete tickets, or replace independent criterion review. Ordinary notes cannot supply trusted CI snapshot JSON.

## Execution hints

`project_create`, `project_update`, `tickets_create`, and `ticket_update` accept optional `execution_hints:{model,effort}`. Strings are trimmed and bounded to 128/32 characters; empty/null fields and empty/null objects clear the local override. Updates replace the local object; omitted objects remain unchanged. Current ticket details/context merge ticket fields over project defaults as `effective_execution_hints`, omitted when absent. Compact lists/receipts omit hints. These values are advisory and provider-neutral; the real consuming SDK must validate model and effort support. Hint changes update revisions/fingerprints without invalidating requirements or live claims.

With an operator [client capability registry](client-capabilities.md), matching enforces model/effort support and permits pinned `client_id`, `operating_system`, and `environment` hints. `work_next`/`work_claim.client_id` cannot override pins. Claims persist the exact client selection; trusted dispatch rechecks current hints, membership, eligibility and freshness before host admission. Mismatches provide bounded actionable reasons, without adding catalog tools or self-registration permissions.

## Upload evidence for a ticket

`ticket_evidence_upload` accepts one UTF-8 text receipt and returns its ticket ID, byte count, SHA-256 and a relative `reference`. From bare HTTP `/mcp`, use `profile_tool` with `name: "full.ticket_evidence_upload"`. The full profile also exposes the tool directly. Project contributors and admins can upload files with the `ticketing:read` and `ticketing:write` scopes. Each ticket accepts up to 128 files. Each file can contain 1 to 16,384 bytes and must have a JSON, JSONL, Markdown, text, log or CSV extension.

Use the SDK helper from the checkout or application image to keep file bytes out of the model conversation. Set `TICKETING_ACCESS_TOKEN` in the helper's environment to a short-lived access token for the destination. For example, in PowerShell:

```powershell
node examples/upload-ticket-evidence.mjs https://mcp.example.org/mcp $projectId GAME-361 ./summary.md ./debug/receipt.json ./release/receipt.json
```

The helper prints one JSON receipt per file. Put each returned `reference` in the corresponding criterion's `ticket_submit.evidence[].references`. The helper uses deterministic retry keys, and identical basenames with different bytes receive distinct references. Submission checks the exact uploaded references and SHA-256 digests before releasing the claim. An upload stages bytes without changing ticket status or editing an existing submission. A ticket already in review needs a new submission through the ordinary workflow to cite new receipts. File-backed automatic review reads up to eight complete attachments and checks the ticket identity and digest on uploaded receipts before using them. Raw MCP profiling, when enabled, captures the upload request, including its base64 body.

### Provision upload storage

Set `TICKETING_EVIDENCE_UPLOAD_ROOT` to an absolute directory for the MCP process. For each enabled project, provision `<root>/<PROJECT_KEY>/.review-evidence/ticket-uploads/`. The reviewer must see the same durable directory under its project workspace. Keep it writable only by the operator and the MCP service. Use a read-only mount for the reviewer. Back up the files alongside the ticket database. A shared-edge Compose override for one project looks like this:

```yaml
services:
  app:
    environment:
      TICKETING_EVIDENCE_UPLOAD_ROOT: /srv/ticket-uploads
    volumes:
      - type: bind
        source: ${TICKETING_STATE}/review-projects/GAME/.review-evidence/ticket-uploads
        target: /srv/ticket-uploads/GAME/.review-evidence/ticket-uploads
        bind:
          create_host_path: false
```

Provision that source directory with write access for the app's container UID and read access for the reviewer before starting the app. The existing reviewer mount already covers it. Repeat the leaf mount for each enabled project. Use an operator-controlled storage quota appropriate to the deployment.
