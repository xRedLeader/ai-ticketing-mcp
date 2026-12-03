# Measuring review efficiency

Run `npm run benchmark:review` on Node 24 to compare the full and compact formats offline. The benchmark passes synthetic tickets through the dispatcher and captures the serialized Responses request. Both measured formats use the same pinned acceptance-review instructions. It checks the rest of the full request against the frozen baseline, reconstructs the attachments from the candidate and checks evidence for each criterion. It counts every serialized request and mock response using `o200k_base`. CI checks every scenario for regressions, enforces the representative savings threshold, and verifies exact fallback for data without shared chunks.

The cases include approval, missing evidence, missing criterion support, a handoff comment omitting its blocker, a truncated receipt, a wrong binary header and an entropy control. Checking the header requires reading bytes inside a factored chunk. The offline verdict comes from the fixture oracle. For independent decisions and provider usage, use a paired live run.

## Paired live review

The packet comparison disables evidence preflight to measure both representations of the same submission. Production preflight runs by default.

The live command uses a fixed synthetic fixture and a fresh run name. Each run issues exactly one invocation per format with identical review instructions, decision schema and model selection. It saves requests before dispatch and retains results from unsuccessful arms. Inspect the findings for every criterion alongside the verdict. A failed feedback check can also mean a reviewer expressed a fact in language outside the fixture scorer.

The scorer checks the reported values for `observed_attempts` and `max_attempts` when retry evidence satisfies the criterion. For a header mismatch it checks `observed_prefix` against the receipt and `expected_prefix` against the required header.

```sh
npm run benchmark:review:live -- --run release-pass --scenario pass --model gpt-5-mini
npm run benchmark:review:live -- --run release-header --scenario wrong-header --model gpt-5-mini
```

These commands use `REVIEW_OPENAI_API_KEY` and the production Responses endpoint. Each successful native comparison requires both expected findings, the same provider-reported model in both arms, fewer input tokens, and fewer total input-plus-output tokens. Cached input and reasoning output are subsets of those totals. An unchanged packet skips admission before a provider call. Run both cases when evaluating a format change. Each report describes one pair.

To evaluate the same evidence with an authenticated Codex CLI, add `--client codex --codex-bin ABSOLUTE_PATH --model MODEL --effort high`. This opens two ephemeral read-only sessions and checks the trace for unexpected tool use. The client supplies its own system context and output settings. This route records a Codex result with `native_responses_gate_passed: false`.

Artifacts are under `.local/review-benchmarks/RUN/`. They include the fixture expectations, request hashes, responses or JSONL traces, elapsed time, provider usage and per-criterion scoring errors. Missing usage keeps the result inconclusive. Billing and unreported provider retries remain unknown.

## Measured Codex comparison

On November 24, 2026, four isolated Codex invocations requested `gpt-6.2-astra` at high effort. Each reviewer received the same five synthetic criteria. Both formats produced the expected decision and cited the correct observations for every criterion.

| Fixture        | Decision from both formats | Full input + output | Compact input + output |
| -------------- | -------------------------- | ------------------: | ---------------------: |
| Valid receipts | Approve                    |        39,226 + 238 |           25,565 + 203 |
| Wrong header   | Request changes            |        39,230 + 256 |           25,564 + 250 |

The two compact reviews used 51,582 reported tokens in total, down from 78,950 for the two full reviews. Both reviewers of the damaged receipt cited the observed prefix `e37d5cd68b3d10f2` and the required `53594e5448524354`. All four invocations reported zero cached input. These observations cover this client, model selection and pair of fixtures.

## On-demand retrieval trial

The wrong-header control hides the observed header inside a hash-pinned raw value. Run it on Node 24 with an absolute Codex CLI path and a new local output directory. This command sends the synthetic fixture to the requested model in two isolated sessions and may incur provider charges.

```sh
node scripts/review-on-demand-control.mjs --out .local/header-trial --codex-bin /absolute/path/to/codex --model gpt-6.2-astra --effort high
```

`scored-result.json` checks each arm against the five original evidence requirements. The on-demand reviewer also has to request the specific cache receipt value, receive bytes matching its SHA-256, and cite the observed and required headers. `tokensSaved` includes all reported turns and can be negative. An unknown total or failed quality check leaves it null.

To compare a captured submission, supply its archived full Responses request. Keep private captures and reports in a local ignored directory. Freeze the expected evidence findings separately before the run. Score both final decisions against those findings.

```sh
node scripts/review-on-demand-trial.mjs --request /path/to/full.request.json --out .local/retained-trial --codex-bin /absolute/path/to/codex --effort high --mode both --max-reads 2
```

The full arm uses the archived decision prompt and schema. In the on-demand arm each read starts a fresh Codex invocation with the previous request and retrieved text. The report sums provider-reported usage across those invocations. The production dispatcher uses native Responses function calls. Its latency and billed cost require a separate measurement.

In one `gpt-6.2-astra` high-effort wrong-header trial, both arms correctly rejected the receipt and cited `e37d5cd68b3d10f2` as the observed header and `53594e5448524354` as required. The full arm used 38,196 reported tokens. The on-demand arm made one verified read and used 40,608 tokens across two invocations, an increase of 2,412 (6.3%). An earlier discarded pair used another 55,695 reported tokens during harness setup. The successful pair reused its recorded initial responses after verifying their prompts, schemas, CLI arguments, and usage. Offline rescoring recognized “failed” as a valid finding while continuing to require both header values.

## Chunk calibration and ticket lifecycle

`npm run benchmark:review:chunks` compares 32-, 64- and 256-character chunks on fifteen packets and verifies exact reconstruction for every candidate. The compact encoder scans the eligible values once, tries those three sizes and selects the useful candidate with the fewest reference tokens. The calibration reports median encoding time so operators can see the CPU cost.

`npm run benchmark:review:lifecycle` measures reference tokens per ticket reaching the correct final approval. Its four scenarios exercise missing receipts, an incomplete posted comment, an incorrect binary header and a simulated rate limit. Each arm opens worker and reviewer MCP sessions, discovers their tools, submits deficient work, records the rejection, repairs and checkpoints the evidence, and submits it again. It counts the MCP messages and every simulated model request and response through a verifier's approval in SQLite.

The baseline uses full packets with preflight disabled. The candidate uses compact packets with preflight enabled. Each report includes model calls, retries, local repair bytes and wall-clock time. Model verdicts and worker repairs are deterministic fixtures. Live repair cost, provider latency, billing and uncached provider usage remain unknown. The dispatcher tests cover production leases, retry scheduling and advisory approval handoff.

## Independent review with GitHub disabled

```sh
npm run benchmark:review:no-github -- --output .local/no-github-review.json
```

Run on Node 24 with the repository dependencies installed. The benchmark provisions isolated SQLite tickets. It counts discovery, worker and reviewer MCP messages, and simulated model requests and responses. The project has GitHub disabled even though the host has a configured test provider. Any GitHub refresh, provider call, stored GitHub evidence or GitHub evidence in the model packet fails the run.

| Scenario              | Required outcome                                                                                                      |
| --------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Inline observation    | The reviewer approves from the submitted operation, observed retry counts and final status, with zero attachments.    |
| Complete receipts     | Local cache, access-scope and retry receipts support first-pass approval.                                             |
| Missing receipt       | Review requests changes. The worker reads the feedback, supplies the missing receipt, checkpoints and resubmits.      |
| Contradictory receipt | The submitted pass claim conflicts with the raw header. Review rejects it and approves only the corrected submission. |

Each full/compact pair starts from the same ticket. The benchmark checks criterion identity, the independent verifier's persisted decision and the exact approved submission. Read the per-workflow token totals and the worker, reviewer and mock-model round trips separately. The short inline case reports overhead even when preflight costs tokens. The three receipt cases retain the per-workflow savings check. Each arm reports the original wire count and a separate `matched_reference_tokens` count. The matched count uses the protocol benchmark's canonical MCP metadata and keeps the simulated model messages verbatim. `no_workflow_token_regression` compares matched counts, so generated review IDs cannot hide a small regression.

CI publishes the JSON as `no-github-review`. The comparison measures packet and preflight settings with GitHub off in both arms. It cannot assign a token cost to enabling GitHub. Live model quality, billing, HTTP framing and background dispatcher latency remain unmeasured.

## Review outcome scorecard

The dispatcher appends metadata-only observations to `review_observations` in its existing durable ledger. Rows identify the exact submission, requirements revision and attempt, with the configured route's binding flag, enrollment generation and reviewer. The scorecard reports the actual persisted outcome authority separately. Rows record the first verified eligible observation, attempts and interrupted leases, provider invocation boundaries, reported token usage, recommendations and successful review IDs. They contain no prompt, evidence, verdict feedback or provider diagnostics. Existing dispatch ledger decisions and opt-in raw protocol captures retain their existing sensitivity; the metadata table does not sanitize those separate artifacts.

From a Node 24+ checkout, inspect real persisted outcomes without launching a provider:

```sh
npm run review:scorecard -- --ledger /private/reviews.sqlite --sqlite /private/tickets.sqlite --output /private/review-scorecard.json
```

SQLite tickets, submissions and reviews are read in one transaction. An approval counts as the current accepted revision only when the persisted review and ticket's approved submission match that exact requirements revision. An advisory recommendation is never a recorded review. Every review actually persisted by a dispatcher has binding outcome authority, including a legacy request for changes when `bindingReviews` was false; `configured_binding` reports that route separately. A dispatcher acknowledgement missing from the metadata ledger does not erase the actual persisted review; its recording mode remains unknown until supported by observations. Repeated observations and review receipts are counted once by their IDs. Counts include failed and interrupted attempts, and usage from failures when the provider actually reports it.

For a PostgreSQL-backed host, use one or more existing backend protocol captures instead of `--sqlite`: `--capture /private/token-profiles/RUN`. This source also supports intervention logging against an exact captured submission or review receipt, without SQLite; a sign-off still requires the exact captured review ID. The existing capture analyzer exports only the submission/review/ticket metadata from matched successful `ticket_submit`, `ticket_review` and `ticket_get` replies. Current accepted state follows server ticket revision and the highest known requirements revision, never cross-host capture timestamps. The raw capture remains private. A capture is a partial state observation, so absence of a captured review is not proof that no review exists. Ordinary profile reports continue to omit these identifiers; only the scorecard requests the metadata export.

Human activity cannot be inferred from actor kind or from the absence of events. Record each actual operator intervention with a stable event ID. `sign_off` requires the exact persisted review; `--accepts-advice` explicitly links that sign-off to a prior matching recommendation. Without it, the scorecard does not claim that an operator accepted advice.

```sh
npm run review:scorecard -- --ledger /private/reviews.sqlite --sqlite /private/tickets.sqlite --submission SUBMISSION_UUID --requirements-revision 2 --event-id EVENT_UUID --intervention manual_launch
npm run review:scorecard -- --ledger /private/reviews.sqlite --sqlite /private/tickets.sqlite --submission SUBMISSION_UUID --requirements-revision 2 --event-id OTHER_EVENT_UUID --intervention sign_off --review REVIEW_UUID --accepts-advice
```

`other` records another intervention without storing its contents. Retrying the same event ID preserves the first observation and rejects different action metadata. Observed launches/sign-offs/other counts are lower bounds; their total remains unknown. An operator who actually observed the whole submission-to-recorded interval can attest a complete, elapsed window using `--intervention-from ISO_TIMESTAMP --intervention-through ISO_TIMESTAMP` with the same submission/revision and a new event ID. Only a window covering the authoritative submission creation, recorded outcome and all declared interventions makes that outcome's intervention total known, including a supported zero. A pending recommendation's intervention total remains unknown.

Elapsed time compares the first dispatcher observation that the submission is eligible with the persisted review timestamp; earlier eligibility and cross-host clock alignment are unknown. An expired attempt lease identifies interrupted dispatcher ownership, not proof that the native provider process terminated. Provider invocations and repeat invocations are observed local boundaries, while unreported provider-internal retries remain unknown. Cached-input and reasoning-output fields are subsets, not extra billable tokens. Per-field usage summaries keep reported totals alongside the number of invocations with missing data. Missing usage and billed cost remain unknown; reference-token estimates are not substituted for them. The offline `tests/review-scorecard.test.ts` fixture exercises a failed attempt, restart, advisory handoff and explicit operator sign-off with an actual persisted review, without paid calls.
