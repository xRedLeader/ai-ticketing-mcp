# Submission review progress

## Retry a failed binding review

After correcting a failure, read `ticket_get` again. If the host reports `REVIEW_ACCEPTANCE_UNKNOWN`, confirm whether the provider already accepted the request before retrying. A gateway timeout can leave a review running. For a current failed attempt on a shared binding route, copy `ticket.revision`, `review_progress.submission_id` and `review_progress.retry_fingerprint`. A project administrator with write scope can call `review_retry` in the full profile. On the default connection call `profile_tool` with the following input, substituting the current values and a new idempotency key.

```json
{
  "name": "full.review_retry",
  "args": {
    "project_id": "74ae1890-5323-43b3-b638-6da586d4073a",
    "ticket_id": "DEMO-42",
    "submission_id": "6ef21a50-a011-4398-a7fa-c132ea12db16",
    "expected_revision": 7,
    "retry_fingerprint": "bda843b90b9170ca0f132012317ee9ec66a74020c07609ee29b924f9a6529eae",
    "idempotency_key": "demo-42-retry-1"
  }
}
```

This may spend provider tokens. An accepted request records a `review.retry_requested` event and returns `queued`. It preserves the ticket revision, evidence and reviewer. After an ambiguous response, repeat the identical request with the same key. On a conflict, read fresh progress. A fingerprint identifies one failed attempt. It expires when the attempt is replaced. One admin request allows one extra launch after the automatic budget is exhausted. It never resets that budget.

The dispatcher checks the current route and submission before sending. A saved verdict follows the recording path without a new model call. Verify completion in `ticket_history` with `kind: "reviews"` and the matching submission ID. Standalone and advisory routes, missing evidence, active or scheduled attempts and completed reviews have no retry action.

## Reading progress

Project members can read `ticket_get.review_progress` and full `ticket_context.review_progress` for the latest submission at the ticket's current requirements revision. Self-review projects and tickets without a current submission omit it. The projection contains identifiers, fixed reason codes, timestamps and the actor role or operation that can advance the work. It contains no evidence, provider output, paths, private attempt identifiers or review feedback.

```json
{
  "submission_id": "6ef21a50-a011-4398-a7fa-c132ea12db16",
  "requirements_revision": 5,
  "state": "awaiting_human_action",
  "reason": "evidence_paged",
  "last_progress_at": "2026-11-30T12:00:00.000Z",
  "next": {
    "role": "reviewer",
    "actor_id": "0b992073-c1ce-4318-944e-506254275f1b",
    "operation": "ticket_history",
    "evidence_offset": 26
  }
}
```

| State                   | Meaning and next step                                                                                                                                                            |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `queued`                | The current submission is eligible for the selected dispatcher, or a saved verdict is waiting to be recorded. A queue position or completion deadline is not implied.            |
| `reviewing`             | The exact submission has an observed review attempt with a live lease. The selected dispatcher/reviewer advances it.                                                             |
| `awaiting_human_action` | A reviewer, human sign-off reviewer or project administrator must inspect evidence, record an advisory result, correct the reviewer, or choose backlog scope. Follow `next`.     |
| `unable_to_dispatch`    | A provider, route, ownership, recording or interrupted-attempt issue needs operator inspection. Start with `project_get` and the operator's private host diagnostics.            |
| `recorded`              | A matching persisted review exists. `review_id` and `decision` identify it. A rejected ticket returned to ready points the worker to `work_claim`; otherwise `next` is null.     |
| `unknown`               | No usable route or submission progress observation exists. Inspect the project and upgrade or start the intended watcher. Missing observations do not imply disabled automation. |

`last_progress_at` is the last observed phase change for this submission, or null if no trustworthy time is known. Project-wide heartbeats, lease renewals and repeated observation of the same blocker do not advance it. A fresh heartbeat on one project cannot establish progress for another ticket on that host. Progress changes invalidate the context fingerprint without changing the ticket revision; unchanged renewal or polling keeps conditional context reads stable.

## Evidence and recovery

| Reason                                                                              | Recovery                                                                                                                                                                                                                                                            |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pending`, `review_started`                                                         | Wait for the selected dispatcher/reviewer. Inspect the host if progress stops.                                                                                                                                                                                      |
| `evidence_paged`                                                                    | Read `ticket_history` with `kind: "submissions"`, exact `item_id` equal to `submission_id`, `limit: 1` and the indicated `evidence_offset`. Inspect the complete evidence before manual review. Automatic review does not silently use only the first page.         |
| `execution_evidence`                                                                | Inspect native execution references from submission history and their authorized artifacts with `artifact_read`. This dispatcher cannot establish completeness from a reference alone.                                                                              |
| `evidence_ambiguous`                                                                | Inspect cited receipts through authorized evidence access. A directory, unreadable receipt, missing parent or unsupported receipt cannot prove success or failure. Private filesystem diagnoses are omitted.                                                        |
| `advisory_decision`                                                                 | Inspect submission evidence and use `ticket_review` with the current ticket revision. Human-policy projects point to `human_reviewer` without naming the agent as the sign-off actor. The advisory `decision` is visible; feedback remains outside this projection. |
| `verdict_saved`, `recording_failed`                                                 | A verdict is saved in the private dispatcher ledger. Restore the current authorized route and retry the scan; recording retries without another provider call. A changed ticket revision requires fresh context/review.                                             |
| `provider_unavailable`, `review_failed`                                             | The operator must restore provider access or inspect the private failure and retry policy. Raw provider errors are omitted.                                                                                                                                         |
| `review_interrupted`                                                                | The observed lease ended or ownership was lost. Inspect the exact private attempt before recovery. An expired observation does not prove the native provider process stopped.                                                                                       |
| `manual_review`                                                                     | An authorized reviewer must use `ticket_review`; a human-policy project requires human sign-off.                                                                                                                                                                    |
| `submission_excluded`                                                               | The submission predates future-only consent. An administrator can inspect `project_dispatcher_preview` and explicitly choose backlog scope, or arrange manual review.                                                                                               |
| `reviewer_conflict`                                                                 | An administrator must select an independent reviewer with `project_update`.                                                                                                                                                                                         |
| `route_unavailable`, `route_conflict`, `progress_unavailable`, `record_unconfirmed` | Inspect `project_get.review_route`, current consent and private host state. Metadata alone cannot establish a recorded review.                                                                                                                                      |
| `revision_changed`                                                                  | Read fresh `ticket_context`. Saved decisions for an older ticket revision are hidden.                                                                                                                                                                               |
| `review_recorded`                                                                   | Read exact feedback through `ticket_history` with `kind: "reviews"` if needed. Persisted matching reviews take precedence over stale diagnostics or a lost recording acknowledgement.                                                                               |

Observations are fenced by project, latest submission, requirements and ticket revision, reviewer membership, watcher instance, consent generation and attempt lease. New submissions cannot inherit previous decisions or feedback. Changing requirements removes the projection until fresh evidence is submitted. Progress never grants provider consent or review authority.

## Upgrade

Apply PostgreSQL `036_review_progress.sql` or SQLite `028_review_progress.sql` after the watcher migrations, using the [controlled SQLite upgrade procedure](controlled-sqlite-upgrades.md) where applicable. Deploy the matching runtime and launchers together. The migration adds one bounded metadata row per ticket and does not enroll a project, send evidence or launch a provider. Storage adapters may omit the optional progress capability; those adapters omit the public field until upgraded.
