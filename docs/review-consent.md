# Review authority and provider consent

Project sign-off policy, selected verifier, automatic dispatch, and permission to send evidence are separate choices. `project_get` returns the policy/verifier and `review_dispatch` with its authority, trigger, provider, evidence scope, backlog selection, cutoff and host health. A manual route grants no shared-host provider consent. Existing verifier/admin permissions continue to govern explicit manual review.

`project_get.review_route` separately reports the [observed effective watcher route](effective-review-route.md), including standalone watchers that have no shared enrollment. Missing observations are unknown; they do not mean disabled.

| Project policy | Final sign-off                  | Shared automatic route                                                                           |
| -------------- | ------------------------------- | ------------------------------------------------------------------------------------------------ |
| `self`         | Submission completes the ticket | None                                                                                             |
| `independent`  | A different authorized verifier | Selected agent may provide advisory recommendations or binding approval/request for changes      |
| `human`        | An authorized human verifier    | A selected agent may provide advisory recommendations only; neither verdict changes ticket state |

A selected human verifier works with manual review. A selected agent on a human-policy project does not replace human sign-off. No second reviewer identity is introduced. Removing or changing the selected verifier/policy clears the shared route unless the same update explicitly previews and applies its replacement.

## Preview and apply

Use the full MCP profile and a project administrator. Call read-only `project_dispatcher_preview` before enabling or changing a route:

```json
{
  "project_id": "PROJECT_UUID",
  "review_dispatch": "automatic",
  "dispatch_target": "approved-alias",
  "review_authority": "advisory",
  "dispatch_trigger": "submission",
  "review_provider": "openai",
  "review_evidence_scope": "submission_and_project_evidence",
  "review_backlog": "future_only"
}
```

The preview returns `pending_count`, `affected_pending_count`, the proposed consent and `preview_token`. `future_only` affects zero existing pending submissions; `include_pending` includes the reported pending queue. The packet sent to OpenAI includes ticket title, description, criteria and blockers, submission summary and citation strings, and bounded readable approved bytes from the project's `.review-evidence` directory. Review the preview and its evidence notice before applying it.

Pass the same fields plus the returned `preview_token` and a fresh `idempotency_key` to `project_dispatcher_register`. To change policy or verifier together, preview the proposed `policy`/`reviewer_actor_id`, then pass those fields and `expected_revision` to `project_update`. A changed project event cursor, policy, verifier or enrollment makes a changed-route preview stale; preview again. An identical mutation retry uses its original key and returns its original committed receipt. An unchanged association preserves its generation, cutoff and health.

For `project_create`, a system administrator previews with no `project_id` and the proposed policy/verifier; pending counts are zero. Apply that token and the explicit route fields with the new key/name. Creating a project without an automatic route remains manual. The selected target alias refers to operator-controlled reviewer identity and workspace; project text cannot supply executable or evidence-directory configuration.

Future-only activation stores the current project event sequence in the same transaction as enrollment. Eligibility requires the exact latest submission's `ticket.submitted` event after that cutoff, plus its current requirements revision. A later comment or ticket revision bump cannot qualify an older submission. A genuine subsequent submission on the same ticket can qualify. Both the host before sending and the server before recording enforce the route/generation; the server also enforces authority and the submission cutoff.

## Revoke and upgrade

Call `project_dispatcher_register` with only `project_id`, `review_dispatch: "manual"` and an idempotency key to revoke shared dispatch. An in-flight old generation cannot record a decision. Revocation prevents future authorized sends and stale decisions; **evidence already sent to OpenAI cannot be recalled**. Re-enabling requires a fresh preview and creates a new generation, so an old queued decision cannot replay under the replacement consent.

Apply PostgreSQL `034_review_consent.sql` or SQLite `026_review_consent.sql` with the controlled upgrade procedure. Existing explicit shared-host enrollments already authorized binding OpenAI review of current/future submissions; migration preserves exactly that authority, alias, generation and health as `binding` / `submission` / `openai` / `submission_and_project_evidence` / `include_pending`. It creates no enrollment for unregistered projects. Standalone operator runtime authorization remains separate, is not represented as project consent, and cannot bypass a current shared enrollment. A runtime carrying a revoked shared generation cannot fall back to standalone authority.

Custom adapters keep ordinary manual workflows without the optional review methods. Implement `pendingReviewCount` as a scoped aggregate and expose it in read snapshots/transactions before supporting consent changes; both supplied adapters use `COUNT(*)`, without loading the queue. New enrollment fields belong to the dedicated review storage capability, not the generic project table.
