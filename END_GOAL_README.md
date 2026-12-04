# AI Ticketing MCP · Mythic end goal

**An agent can finish its turn while a build runs, and a fresh agent can pick up with everything it needs to make the next decision.**

AI Ticketing MCP is a headless coordination system for humans and AI agents working on the same projects. A ticket carries the current requirements, who owns the work, what has happened, and what will prove completion. MCP is the interface for claiming work, recovering context, submitting evidence, and reviewing the result. Humans can inspect progress, intervene, and control publication.

This is the target experience. For what ships in your checkout and how to run it, see the [current README](README.md).

## Ticket flow today

A ticket starts in `backlog` or `ready`. The diagram follows active work through acceptance. A coordinator can also move a ticket to `cancelled` with a reason.

```mermaid
flowchart TD
    plan["Plan criteria and dependencies"] --> ready["ready"]
    ready -->|Claim after prerequisites are met| work["in_progress · implement and verify"]
    work -->|Verification or external result needed| checkpoint["Checkpoint and register a wake condition"]
    checkpoint --> wait["Run or wait outside model turns"]
    wait -->|Condition met| revalidate{"Safe to resume?"}
    wait -->|Deadline or unresolved failure| attention["Needs attention"]
    revalidate -->|Yes| resume["Resume with current context"]
    resume --> work
    revalidate -->|Requirements changed| plan
    revalidate -->|Intervention needed| attention
    work --> submit["Submit passing evidence for each current criterion"]
    submit -->|Self policy| done["done"]
    submit -->|Independent or human policy| review["in_review · assess submitted evidence"]
    github["Optional GitHub checks for the bound PR head"] -.->|When enabled and configured| review
    review -->|Advisory recommendation| pending["Await verifier sign-off"]
    pending --> decision{"Binding ticket_review"}
    review -->|Authorized verifier| decision
    decision -->|Request changes| ready
    decision -->|Approve| done
```

1. **Plan.** A planner writes complete, testable criteria, defines dependencies, and records the capabilities the work needs. When creating a project that requires independent review, the planner explicitly selects an eligible reviewer and configures a dispatch target if review is automated. Role-specific model and effort preferences can be set on the project and overridden on a ticket.
2. **Claim.** An eligible agent claims a ready ticket atomically and gets a compact packet with current requirements, project policy, blockers, and claim credentials. Work that can proceed independently runs in separate Git worktrees pinned to known commits. Capacity and budget limits govern how much starts at once.
3. **Checkpoint and wait.** The agent records decisions and submits a registered verification recipe with a durable wake condition. The recipe keeps running after the agent exits. The companion handles heartbeats, change polling, and job status outside model turns. A test run, an exact-commit CI check, a blocking answer, or an accepted prerequisite can satisfy the condition.
4. **Resume or hand off.** The companion checks current permissions, requirements, ownership, budget, and evidence before dispatching an existing client. A fresh agent can resume from the current packet and required exact reads without the previous chat. An explicit handoff gives the recipient a fresh claim token on acknowledgment and invalidates the previous token.
5. **Submit and review.** The reviewer compares observations and receipts with each criterion on the current submission. With `github_enabled: false` (the default), review proceeds on submitted evidence alone. An opted-in project can also use trusted CI results for the exact PR head. Under independent review, an assigned agent with binding authority can record the decision. Under human review, an authorized human signs off. An advisory recommendation leaves the ticket in `in_review`. Changed requirements invalidate affected approvals. [Review authority](docs/review-consent.md) · [GitHub evidence](docs/mcp.md#github-evidence)
6. **Integrate.** Today, `done` records acceptance. A dependent stream can use the accepted result for the current requirements. Integration checks the latest target commit and reruns checks affected by conflicts or changes. Deep PR review, authorized merge, and deployment follow the project's delivery process.

### Proposed delivery gates inside `in_review`

The SELF proposal would let a project track delivery after acceptance. Each arrow shows which record unlocks the next one.

```mermaid
flowchart TD
    accepted["Acceptance criteria verified against submitted evidence"]
    accepted --> pr["Record the deep PR review decision"]
    accepted --> merge["Record the merged revision"]
    merge --> deploy["Record the deployed revision and environment"]
```

The PR review decision comes from the project's review process. A passing CI check alone cannot supply it. Which gate would move a ticket to `done` or unblock dependent tickets is still open.

## Work that survives interruption

The ticket store records claims, checkpoints, run attempts, wake conditions, receipts, and evidence references. Completion that arrives before the agent disconnects still satisfies the wait. Duplicate or reordered events resolve against authoritative state. A stale controller, expired claim, or superseded attempt loses the ability to publish on behalf of its replacement.

The optional execution companion drives registered scripts and existing clients such as Codex CLI or GitHub Actions. Operator registration defines the executable, arguments, workspace, and environment. Client dispatch respects the client's sandbox and approval policy. Bounded host concurrency, deadlines, attempt limits, and admission budgets apply before dispatch. Pure waiting uses zero model calls. An already-running invocation may spend beyond an estimate, so reports show reserved and observed usage separately.

After a restart, the companion reconciles an uncertain launch or external side effect before retrying. A known transient failure can use a bounded, registered recovery step. Unresolved effects, approvals, expired limits, and unsupported capabilities surface as durable states a human can inspect. The timeline shows who owns the work, what it is waiting on, and what would wake it. Operators can pause admissions and cancel or reconcile owned runs.

## Context and memory that stay useful

- **Current work.** A fresh packet includes the authoritative description, complete acceptance criteria, project policy, dependencies, blockers, and visible claim state. It carries the latest checkpoint or an explicit required read. If mandatory information exceeds the budget, the server identifies the missing records and returns concrete retrieval calls.
- **The actual change.** Retrieve relevant files, symbols, callers, and test references at the exact worktree revision. Use file and text retrieval where structural analysis is unavailable. Reviewers can retrieve complete evidence from the exact submitted record and verify artifact ranges and hashes.
- **Retained context.** The client tracks which context versions and artifact ranges it actually holds. Conditional reads reauthorize and compare the current view. Reconnects and handoffs work even when the original client cache is gone.
- **Reusable knowledge.** Project facts carry source provenance, verification state, and freshness. Changed sources invalidate dependent facts, and contradictions remain visible. An authorized person explicitly promotes facts to a shared scope. Current requirements remain authoritative, and cleanup preserves active work, accepted evidence, and memory provenance.

## Small defaults, complete outcomes

| Surface                | Target behavior                                                                                                                                                                                                                                                                                                                |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Discovery              | Default to the worker profile. Offer executor, planner, reviewer, and full profiles. A profile exposes tools for the role, and authorization is checked independently.                                                                                                                                                         |
| Context                | Use 4,096 reference tokens for brief, 8,192 for standard, and 32,768 for full. Count the canonical response envelope, including follow-up instructions and claim credentials.                                                                                                                                                  |
| Reads and writes       | Default lists to 10, `work_next` to 1, and `changes_since` to 25. Return compact mutation receipts and keep complete history available through exact reads. Explicit search defaults to three query-centered excerpts of at most 200 reference tokens each.                                                                    |
| Reuse                  | Keep stable role instructions and tool catalogs ahead of changing task context where clients support it. Reuse verification only for jobs declared cacheable, with matching source, recipe, toolchain, environment, and retained proof. Required external CI and independent review still run under their configured policies. |
| Routing and validation | Opt into evaluated model and effort routing among registered capabilities. Explicitly pinned choices take precedence. Narrow local checks only when supported change analysis can justify the selection. Run the full configured suite when the effect is uncertain.                                                           |

## Modular and open

The application owns workflow rules. PostgreSQL is the default shared store, and SQLite supports local use. Storage, search, and embeddings are separate adapter contracts. A new database must pass the shared suite for atomic claims, durable cursors, migrations, receipts, and concurrency. Local stdio and OAuth-protected Streamable HTTP over HTTPS share the MCP contract. Headless deployments can use ticketing by itself and add the execution companion when they need unattended runs. [Adapter contracts](docs/adapters.md) · [MCP reference](docs/mcp.md) · [Operations](docs/operations.md)

The public repository uses focused Conventional Commits, semantic versioning for public contracts, and documented migration paths. The `SELF` project dogfoods the product through MCP, from claim to independently accepted evidence. [Contributing](CONTRIBUTING.md)

## How we know it works

- **Workflow correctness.** Exercise short execution, long descriptions, resumption with extensive history, independent review, blocked work, and changed requirements. For each role, prove the actual MCP responses delivered the required information before the role acted. Verify successful final state and include every follow-up read, retry, and reconciliation call.
- **Protocol efficiency.** Against the frozen six-workflow baseline, require at least **40% fewer aggregate protocol reference tokens**, **zero individual workflow regressions**, and a worker input catalog of **at most 5,000 reference tokens**. Report discovery once per connection, requests, canonical responses, full wire payloads, and round trips separately. [Frozen baseline](scripts/fixtures/protocol-baseline.json) · [Verification](docs/verification.md)
- **Real-client efficiency.** Measure reported provider usage, cache behavior, elapsed time, and human interventions per independently accepted requirements revision. Count failed attempts, retries, review, and unfinished work. Keep reference counts, provider usage, and actual billed cost separate. Mark missing usage as unknown. Development enables server-side capture by default with `MCP_PROFILE_CAPTURE=true`. Operators can opt out, and aggregate reports contain no request or response content. Profiling adds no model-facing fields. [Real-client benchmark](docs/real-client-benchmark.md) · [MCP profiling](docs/operations.md#mcp-profiling)
- **Operational reliability.** Verify crashes, stale ownership, permission changes, replay, exact evidence retrieval, and database upgrades through normal entry points. Track claim and heartbeat latency separately from token savings, including an ordinary claim p95 target of **300 ms**. Policy evaluations produce recommendations for operator approval. Model comparisons require separate, budgeted client runs.

## Roadmap

The 30-ticket `SELF` roadmap breaks this target into four milestones. Rank records expected impact, and ticket dependencies determine what can start.

| Milestone                | Outcome                                                                                                                        | SELF tickets                 |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------- |
| A · Unattended execution | Jobs survive agent turns and controller restarts. An agent wakes only when there is a decision to make.                        | 7–11, 15, 16, 26, 28, 29, 34 |
| B · Parallel delivery    | Isolated streams hand off work, produce independently reviewed evidence, and join safely at the latest target.                 | 12–14, 18, 24, 31, 32        |
| C · Context and memory   | Fresh agents recover the facts they need, retrieve what changed, and reuse knowledge with verifiable provenance.               | 19, 20, 22, 23, 33, 35       |
| D · Measured efficiency  | Exact reuse, bounded recovery, model routing, stable prefixes, and narrower checks earn their place through accepted outcomes. | 17, 21, 25, 27, 30, 36       |
