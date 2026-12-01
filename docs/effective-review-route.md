# Observed review route

Read [submission review progress](review-progress.md) through `ticket_get` or `ticket_context` for the phase and recovery action of an exact current submission. A route heartbeat establishes watcher health, not progress on every ticket.

Project members can read `project_get.review_route` to distinguish shared review consent from the watcher actually observed. The selected reviewer remains `project.reviewer_actor_id`. The route is a small diagnostic projection; it never grants consent, changes reviewer permissions, or guarantees an outcome for a particular submission.

```json
{
  "source": "standalone",
  "authority": "advisory",
  "health": "healthy",
  "observed_at": "2026-11-30T12:00:00.000Z",
  "request_changes": "binding"
}
```

`source` is `shared`, `standalone`, `unknown` or `conflicting`. `authority` is `binding`, `advisory`, `none` or `unknown`. `observed_at` is the last relevant observation time, or null. Private instance IDs, enrollment generations, local paths, executable/process identities, config contents and provider diagnostics are omitted. A normalized `reason` appears only for a known issue.

| Health        | Meaning                                                                                                                                                        |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unknown`     | No usable watcher observation or shared enrollment. Absence never implies disabled.                                                                            |
| `enrolled`    | Shared consent exists; no host observation has arrived.                                                                                                        |
| `healthy`     | A matching watcher/host was observed within 60 seconds with no known blocker. This does not promise a completed review.                                        |
| `blocked`     | A fresh observation has a known authorization, reviewer, evidence, provider or dispatch issue; `reason` is a safe code.                                        |
| `stale`       | The observation is at least 60 seconds old, or its timestamp is more than five seconds in the future.                                                          |
| `offline`     | The observed owner explicitly reported shutdown.                                                                                                               |
| `disabled`    | A watcher explicitly reported disabled, or shared enrollment was explicitly revoked. Authority is `none`.                                                      |
| `conflicting` | Competing watcher owners, shared enrollment overlapping a live standalone watcher, or inconsistent reviewer/policy metadata. Effective authority is `unknown`. |

The standalone launcher reports its configured approval authority separately from its legacy rejection behavior on independent-policy projects. A GAME-style `bindingReviews: true` watcher reports binding authority. A WCRAFT-style `bindingReviews: false` watcher reports advisory authority with `request_changes: "binding"`: approval leaves the ticket in review, but an assigned legacy standalone reviewer can still request changes. The standalone database startup check rejects human-policy projects, and automatic legacy rejection is also forbidden there. Human-policy advisory automation uses the shared host, whose advisory review never approves or rejects a ticket. `review_dispatch.mode: "manual"` means no shared enrollment; it does not mean a standalone watcher is absent.

## Upgrade and cutover

Apply PostgreSQL `035_review_watchers.sql` or SQLite `027_review_watchers.sql` using the controlled upgrade procedure, then deploy the matching runtime and launcher together. Migration creates an empty bounded observation table (at most one shared and one standalone owner per project), and does not enroll projects or contact a provider. Old uninstrumented launchers remain unknown until upgraded. Read-only `--check` does not create a watcher observation. To explicitly disable an upgraded standalone watcher, run its operator config with `enabled: false`; this records disabled without provider sign-in or a model call.

Both upgraded launchers atomically check live authority and reserve the observed provider call immediately before sending evidence. Shared enrollment stops standalone dispatch and prevents an in-flight old standalone decision from recording under the new route. Shared dispatch waits for the exact standalone owner to report completion; normal heartbeats cannot clear that active marker. A second instance cannot clear another owner's call. Revocation also retains an active shared marker until its owner reports completion, and a runtime carrying the revoked shared generation cannot fall back to standalone dispatch.

A stale heartbeat is not proof that a provider call exited. An interrupted active owner therefore blocks replacement calls until the operator verifies the old call/process has ended and reconciles that exact owner's terminal observation through trusted storage. Do not clear a marker based only on elapsed time. There is no public MCP observation mutation. Existing private operator access is required for reconciliation. Before cutting over an old uninstrumented launcher, stop it and verify no provider call is running; the new fencing cannot observe old binaries retroactively. No runtime or migration automatically edits operator configs, enables shared consent, or launches a provider.

Custom adapters may omit observation methods for ordinary manual reads (unknown is returned). Managed observed dispatch requires `reviewWatchers` in readers/snapshots, `setReviewWatcher` in project transactions, and `observeReviewWatcher` on storage. Use the exported `registerReviewRouteContractTests` to check ownership and adapter parity. `effectiveReviewRoute(project, enrollment, observations, nowMs)` is exported for exact-submission progress readers to reuse within their own snapshot.
