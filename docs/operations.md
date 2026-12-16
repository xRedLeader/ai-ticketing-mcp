# Operations

## Schema and roles

`migrate` applies numbered SQL files atomically and records them in `schema_migrations`. PostgreSQL uses a database advisory lock to serialize migration runners. Compose uses `ticketing_owner` for migrations and `ticketing_app` for normal work. The runtime role can read/write application tables but cannot create schema objects. The initial PostgreSQL container script creates roles only on an empty volume; changing `.env` later does not rotate existing database passwords.

Do not run automatic migrations from every HTTP process. Compose runs an explicit migration job before application and worker startup. For another backend, use its adapter-owned migration operation.

The durable execution stack requires a controlled migration and restart/reconnect of all runtimes and companions; see [execution recovery upgrades](execution-companion.md#controlled-upgrade). Migration identity is the full filename: preserve both accepted project-memory/execution filenames and main's independent review-fixes filenames even when numeric prefixes coincide. Backups and restore verification include runs, continuations, controller ownership, immutable attempts and observations.

### Recovering oversized PostgreSQL milestone outcomes

Older PostgreSQL adapters JSON-encoded the text in `milestones.outcome` on every write, including membership changes. Large values can cause reads or assignments to fail. The corrected adapter prevents further growth and leaves existing text untouched because quoted strings can be intentional. SQLite stores and decodes its own representation and needs no repair.

Before retrying assignments, pause writers for the affected milestone, back up PostgreSQL and upgrade all writers. Check the size and revision without fetching the outcome into an MCP response. In `psql`, set `project_id` and `milestone_id` to the two UUIDs.

```sql
SELECT revision, completed_at, octet_length(outcome) AS bytes,
       encode(sha256(convert_to(outcome, 'UTF8')), 'hex') AS outcome_sha256
FROM milestones
WHERE project_id = :'project_id' AND id = :'milestone_id';
```

1. Verify the last intentional outcome against the original create or update request or a trusted backup. Preserve literal quotes and escapes. Do not recursively decode all rows or infer the number of layers from the revision.
2. For an open milestone, submit just the verified outcome with `milestone_update`, the current `expected_revision` and a fresh idempotency key. An update reopens a completed milestone, so coordinate renewed exit confirmation before editing one. Verify the stored size and digest before reading the full milestone.
3. Check each ticket's current membership with `ticket_get`. Skip already attached tickets and reconcile any changed membership. Replay only missing `ticket_milestone_set` requests with their original arguments and keys. Stop on a conflict. Check all pages of `milestone_get` against the intended membership and confirm the outcome is unchanged.

## SQLite local operation

Select `STORAGE_ADAPTER=sqlite` and `SQLITE_PATH` for the persistent file, or use the CLI's `--sqlite PATH` convenience flag. SQLite stdio bootstraps its schema automatically. `EMBEDDING_PROVIDER=none` avoids external inference; SQLite search always uses FTS5 and explicitly reports full-text-only capability. SQLite stdio drains its durable indexing queue with one in-flight background indexOnce call and awaits it during shutdown; no separate worker is needed. PostgreSQL and HTTP deployments keep the existing worker command.

With Node 24 and dependencies installed, run `npm run build`, then start local MCP stdio with the full tool profile for initial project setup:

```sh
node dist/cli.js stdio --sqlite .local/ticketing.sqlite --profile full
```

Without `--actor` or `ACTOR_ID`, this local stdio command creates or reuses a stable agent identity with administrator access in that database. This identity trusts the local operator and does not enable automatic HTTP authentication.

After setup, use the default worker tool profile for execution on the same database:

```sh
node dist/cli.js stdio --sqlite .local/ticketing.sqlite
```

Profiles change the exposed tools; the trusted local identity and its permissions remain unchanged.

Keep the database on a local filesystem. WAL mode allows coherent read snapshots alongside a writer, but only one write transaction can commit at a time across all projects. Long-lived snapshots retain WAL pages. Synchronous SQLite statements run on the Node event loop; use PostgreSQL for workloads requiring greater write concurrency or a shared database service.

The database, `-wal`, and `-shm` files contain trusted local state, including claim credentials. Protect them with operating-system permissions. New database files use owner-only permissions where supported; existing permissions are preserved. A local operator who can access the file can administer its contents. Close both storage and search handles before copying the database alone for an offline backup; copying a live main file without its WAL can omit committed work. Restore into a separate file and verify reads before switching clients. Existing files, receipts, and audit history are never reset by startup.

## Search and model changes

Writes enqueue durable indexing jobs in the same storage transaction. The worker updates text first, then generates vectors. Provider failures leave text available and retry with exponential delay, capped at one hour. Worker leases expire after five minutes. Completion checks the job token and source revision, preventing a superseded job from deleting new work.

Set `EMBEDDING_PROVIDER=ollama` for `/api/embed`, or `openai` for a provider's `/v1/embeddings`-compatible endpoint. Configure the model, URL, dimensions, and optional API key. Remote endpoints require HTTPS and requests reject redirects. Literal loopback and Compose's explicitly enabled, keyless Ollama service can use HTTP. Hosted mode requires explicit URL/model/dimensions. Vector dimensions must be 1–2000 for the supplied HNSW adapter.

Only one embedding profile is active per process. Its identity covers provider, effective endpoint (or explicit shared-space ID), model, dimensions, revision, and chunking. Endpoint identity changes existing profile IDs: run `migrate` with schema-owner privileges, restart app/worker with matching configuration, then `reindex --actor ADMIN_ID --project PROJECT_ID` before expecting semantic readiness. Reindex also prepares the profile and needs migration credentials. Old indexes/vectors remain for operator-managed rollback; generations never mix. Nullable input hashes alone do not trigger a full backfill.

Use `docker compose exec ollama ollama pull nomic-embed-text` to retry model installation. Raw artifact URLs are never fetched, and the server does not execute agent commands.

## Durable signed notifications

Webhooks are disabled by default. An operator can set both `TICKETING_WEBHOOK_URL` and a private `TICKETING_WEBHOOK_SECRET` of at least 32 bytes. Configure the same destination on mutation processes and workers. URLs require HTTPS, except literal `http://127.0.0.1` or `http://[::1]` for a local receiver; embedded credentials and fragments are rejected. The destination comes only from operator configuration. Redirects are never followed.

Selected committed events enqueue an immutable delivery in the same transaction: `ticket.created`, `ticket.updated`, `ticket.transitioned`, `ticket.invalidated`, `ticket.linked`, `ticket.checkpointed`, `ticket.note_added`, `ticket.submitted`, `ticket.reviewed`, `ticket.github_evidence_refreshed`, `work.claimed`, and `work.released`. Payloads contain only `schema_version:1`, `delivery_id`, `event_id`, `project_id`, `entity_id`, `event_type`, `seq`, `ticket_revision`, `requirements_revision`, and `occurred_at`. Titles, notes, event data, actor content, claim tokens, receiver URLs, and signing secrets are excluded. Receivers use authenticated tools to fetch current details.

Each POST has `X-Ticketing-Delivery` (the stable delivery UUID), `X-Ticketing-Timestamp` (attempt time in Unix seconds), and `X-Ticketing-Signature` (`sha256=` followed by hex HMAC-SHA256 of `timestamp + '.' + exact request body`). Verify the signature with the shared secret using constant-time comparison, apply a receiver-side timestamp tolerance, and deduplicate by delivery UUID. A crash after receiver acceptance can produce a second delivery with the same ID and body. A secret rotation for the same URL signs pending bodies with the new secret; coordinate receiver acceptance during rotation.

The worker runs indexing and delivery loops independently. Configured stdio also drains notifications with one in-flight delivery. Each attempt times out after five seconds, accepts only 2xx as success, and stores only safe failure codes such as `HTTP_503`, `TIMEOUT`, or `NETWORK_ERROR`. Retries continue with exponential delay from two seconds, capped at one hour; there is no attempt limit. Expiring leases recover interrupted work and stale acknowledgements cannot mark a newly leased row complete. Shutdown waits for in-flight bounded work. Receiver failures cannot roll back committed ticket operations or stall indexing.

The SHA256 fingerprint of the canonical URL binds queued rows to their original destination. Changing the URL leaves old rows pending; it never forwards them to the new URL. Restoring the old URL resumes those deliveries. Retain `changes_since` polling as the recovery source: notifications are hints, and claim expiry itself does not emit an event. PostgreSQL migration 011 and SQLite migration 003 preserve existing data and history. Delivery rows are retained after success; include them in backups.

See the [controlled SQLite upgrade procedure](controlled-sqlite-upgrades.md) for release fencing, reviewer and capture gates, and rollback after writes.

## Automatic local independent review

Use [shared review onboarding](shared-review-onboarding.md) for target discovery, generation-bound readiness, managed project directories and role-specific recovery through MCP.

### Enroll projects on a shared review host

Run one `ai-ticketing-review-host` service against the same ticket database as the MCP. An administrator can then enroll projects through MCP while the service is running. The host discovers enrolled projects and checks their existing `in_review` queues on each pass. Each eligible review uses the assigned verifier's identity and the host account's signed-in Codex allowance.

1. Apply PostgreSQL migrations through 034 or SQLite migrations through 026. For SQLite use the [controlled upgrade procedure](controlled-sqlite-upgrades.md). Existing explicit enrollment keeps its previously authorized scope; unregistered projects stay manual.
2. Prepare a private config like the following. For PostgreSQL set `storageAdapter` to `postgres`, omit `sqlite`, and supply `DATABASE_URL` to the host process. Keep the config, executable, database and durable ledger outside the evidence workspaces.

   ```json
   {
     "storageAdapter": "sqlite",
     "sqlite": "/srv/ticketing/data/tickets.sqlite",
     "ledger": "/srv/ticketing/state/automatic-reviews.sqlite",
     "codexPath": "/opt/codex/bin/codex",
     "reviewModel": "gpt-6.2-astra",
     "reviewEffort": "high",
     "targets": {
       "astra": {
         "workspaceRoot": "/srv/ticketing/review-projects",
         "reviewerId": "11111111-1111-4111-8111-111111111111"
       }
     }
   }
   ```

3. Replace the example paths and reviewer UUID. The operator controls each target's workspace root and project-key directories. For project `PILOT`, create `/srv/ticketing/review-projects/PILOT/.review-evidence/` and place only evidence approved for OpenAI there. Cite files as `.review-evidence/receipt.txt` in submissions. Reserve each directory for its matching project. When changing the recipient or evidence mapping, provision a new target alias and explicitly register it.
4. Run `ai-ticketing-review-host --config /srv/ticketing/host.json --check` under the service account. This checks local sign-in and migrated storage. Start that command without `--check` under your service manager or Windows Task Scheduler. From a built checkout, `node examples/review-dispatch-host.mjs` is the equivalent executable. Use one instance and retain its ledger across restarts. Stop a project's existing standalone watcher before switching it to the shared host.
5. Use the full MCP profile and [preview explicit review consent](review-consent.md) before creating or changing a route. Choose its assigned verifier, advisory/binding authority, submission trigger, OpenAI packet/evidence scope and `future_only` or `include_pending`. Review the returned pending counts, then apply its `preview_token` through `project_create`, `project_update` or `project_dispatcher_register` with an idempotency key. Advisory routes record neither approvals nor rejections; human policy always retains human final sign-off.

Check `project_get.review_dispatch` after enrollment. A null heartbeat means the host has yet to acknowledge it. A heartbeat at least 60 seconds old sets `stale`. A fresh heartbeat and an `issue` code indicate the host is running but encountered a problem. Check the target mapping, assigned reviewer, evidence directory or pending submission as indicated. Use `ticket_history` with `kind: "reviews"` to verify the recorded actor, submission ID, decision and feedback. For scheduled diagnostics, `--once` scans enrolled projects and exits nonzero when a project reports an issue.

To disable automatic review, call `project_dispatcher_register` with `review_dispatch: "manual"`, the project ID and a fresh idempotency key. Changing the project reviewer or review policy also clears enrollment. The host rechecks enrollment before sending evidence, and the server checks it again before committing a decision. Once a provider request has been sent, disabling enrollment can still prevent its decision from being recorded.

On Windows, the following PowerShell example registers the shared host once for the current signed-in user. Use absolute paths to the Node 24+ executable, the built release and the private host config. The task starts immediately and at later logons.

```powershell
$reviewNode = 'C:\Tools\node24\node.exe'
$reviewScript = 'C:\Ticketing\release\examples\review-dispatch-host.mjs'
$reviewConfig = 'C:\Ticketing\private\host.json'
& $reviewNode $reviewScript --config $reviewConfig --check
if ($LASTEXITCODE) { throw 'Dispatcher preflight failed.' }
$action = New-ScheduledTaskAction -Execute $reviewNode -Argument ('"{0}" --config "{1}"' -f $reviewScript, $reviewConfig)
$account = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $account
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName 'AI Ticketing Shared Review Host' -Action $action -Trigger $trigger -Settings $settings -User $account
Start-ScheduledTask -TaskName 'AI Ticketing Shared Review Host'
```

### Standalone project watcher

The `review_dispatch` field in `project_get` reports shared-host enrollment. Use the standalone launcher's own process and ledger to check a project still configured that way.

### Shared Caddy edge and private Headroom proxy

The `deploy/shared-edge/compose.yaml` overlay applies after `compose.yaml` and `deploy/compose.production.yaml`. Set `RELEASE` to the source revision, `WEBSITE_EDGE_NETWORK` to the existing Caddy network, and `TICKETING_STATE` to a private absolute directory containing `realm.json`, `review-host.json` and `review-projects/`. Configure one public hostname: set both `TICKETING_DOMAIN` and `LOGIN_DOMAIN` to it, both `PUBLIC_URL` and `KEYCLOAK_PUBLIC_URL` to its HTTPS origin, and the OAuth audience, issuer and JWKS URL to that origin's `/mcp`, `/realms/ticketing` and `/realms/ticketing/protocol/openid-connect/certs` respectively. Set `ALLOWED_ORIGIN_HOSTS` to the hostname. Add the supplied Caddy site block to the existing proxy with its hostname substituted. Only the MCP resource, its discovery document, the ticketing realm and login assets are routed. Database credentials and the private coordinator client secret belong on the server or in the authorized client's secret store.

The dedicated-proxy `scripts/check-production.mjs` command requires separate hostnames and does not load this overlay. For a new shared-edge realm, prepare the audience through its exported helper instead, from the repository root with the private environment file. This creates the public import without starting services; an existing realm still needs its live issuer, audience and client scopes updated as described in [production HTTPS](production-https.md).

```sh
node --env-file=/srv/ticketing/private/.env --input-type=module -e 'import { prepareProductionRealm } from "./scripts/check-production.mjs"; await prepareProductionRealm(process.env.TICKETING_STATE + "/realm.json", process.env.OAUTH_AUDIENCE);'
```

For a shared-edge deployment that supports Google Antigravity, use this command each time you generate the import. For an existing realm, also [register the callback and optional offline scope on the live client](production-https.md#antigravity-callback).

```sh
node --env-file=/srv/ticketing/private/.env --input-type=module -e 'import { prepareProductionRealm } from "./scripts/check-production.mjs"; await prepareProductionRealm(process.env.TICKETING_STATE + "/realm.json", process.env.OAUTH_AUDIENCE, { antigravity: true });'
```

Build the application image first, then the reviewer and Headroom images. Set `"reviewProxy": "headroom"` in the private host config. Set its ledger to `/var/lib/ticketing-review/ledger.sqlite`, workspace root to `/srv/review-projects`, and executable to `/usr/local/bin/codex`. Make the config and approved evidence readable by container UID 1000 while keeping host access restricted. The reviewer and Headroom share a network namespace. Headroom listens on loopback and uses passthrough mode to preserve review evidence. Its port is private. The Codex credential volume is separate from ticket and evidence storage.

Use the same Compose project, environment file and overlays for every command. For example, from the repository root, replace the private environment path below and retain the deployment's existing project name. Add `--profile local-ai` to the function if using the bundled Ollama embedding service.

```sh
ticketing() {
  docker compose --project-name ai-ticketing-mcp --env-file /srv/ticketing/private/.env \
    -f compose.yaml -f deploy/compose.production.yaml -f deploy/shared-edge/compose.yaml \
    --profile auth "$@"
}
ticketing build app
ticketing build reviewer headroom
ticketing up -d --no-build
```

With the database migrated and Headroom healthy, use `ticketing run --rm --no-deps --entrypoint codex reviewer --no-daemon login --device-auth` as the deployment operator. Complete the login in your browser. Run `ticketing run --rm --no-deps reviewer --config /etc/ticketing-review.json --check` to verify local readiness. Verify the public endpoint through an authenticated MCP client and verify that anonymous requests get HTTP 401.

The supervised reviewer can also start before device login. It reports unhealthy until the operator signs in and the dispatcher starts. For a read-only client smoke test, run `ticketing exec -T app node deploy/shared-edge/check-client.mjs < /private/path/coordinator.json`. The input must contain the registered confidential client's `issuer`, `client_id` and `client_secret`. The check tests anonymous rejection, HTTPS resource discovery, token issuance, MCP initialization, tool discovery and a real project list without printing credentials.

`node examples/review-dispatch.mjs --config PATH` checks one project's `in_review` queue every five seconds, including submissions already waiting at startup. Use Node 24+ and the matching built SQLite runtime. The private JSON configuration has absolute paths `runtime` (the built `runtime.js`), `sqlite` (the live store), `ledger` (a private local SQLite file), `workspace` (the checkout), and `evidenceRoot` (a dedicated directory containing only publishable review evidence), plus `projectId` and `reviewerId` UUIDs. Set the project's `reviewer_actor_id` to the registered agent with verifier access.

Both transports send the bounded review packet to OpenAI. Enable dispatch only for projects authorized to send that evidence. Choose the transport in the watcher's private configuration.

- `openai-responses` (default) uses the dedicated project key in `REVIEW_OPENAI_API_KEY`. Requests disable model tools and response storage. The optional `reviewModel` defaults to `gpt-5-mini` and must support structured outputs.
- `codex-cli` runs a native Codex executable signed in with ChatGPT and uses that account's allowance. Set `codexPath` to its absolute path, `reviewModel` to a model available to the account, and optionally `reviewEffort` to `low`, `medium`, `high` (default) or `xhigh`. On Windows, resolve the path with `(Get-Command codex.exe).Source` and update the pin after an application update moves the binary. The dispatcher sends the same instructions and packet over stdin in an ephemeral read-only session with a fresh working directory. It ignores user configuration, disables host integrations, and rejects decisions from turns reporting tool use.

Run `node examples/review-dispatch.mjs --config PATH --project PROJECT_UUID --check` as the account that will run the watcher. This verifies the project and transport credentials locally. The first actual review exercises provider access to the configured model. Remove `--check` to resume polling or use `--once` for one pass.

By default the dispatcher records requests for changes and logs approval recommendations as `approval_required`. An authorized verifier can sign off through the normal review tool.

To authorize binding decisions for a project's signed-in Codex watcher, set `"bindingReviews": true` in its private configuration. The verifier returns one explicit `ticket_review` call containing its decision and feedback. The dispatcher executes it through an in-process MCP session scoped to that reviewer, project, submission and reviewed ticket revision. The transaction rechecks assignment, independence and the latest submission. Approval also requires passing evidence, resolved blockers and completed children. A recorded approval moves the ticket to `done`; a request for changes returns it to `ready`.

Keep the same ledger on restart. Enabling binding review reruns pending submissions with old advisory decisions. A changed ticket revision or reviewer also requires a fresh decision. A retry of a binding decision for the same reviewer and revision reuses the receipt key. Stop older dispatcher processes before upgrading the ledger, run `--check` to verify the effective mode, and verify both the submission ID and recorded decision in `ticket_history`.

Each active review renews a 30-second lease every five seconds. After an interruption, the first scan after expiry can retry the current submission. A previous attempt loses permission to save its decision when its lease expires or its reviewer is replaced. Interrupted attempts, launch failures and explicit initial rate-limit rejections share a three-attempt limit. Transient retries wait at least five then ten seconds. The dispatcher logs `review_failed` with `REVIEW_INTERRUPTED` when the final attempt expires. Older failed entries still get one recovery attempt if their submission is current. A new submission gets its own attempt.

HTTP 502, 503 and 504 can arrive after provider acceptance, even with an empty body. Both transports leave these attempts for operator inspection. For `REVIEW_ACCEPTANCE_UNKNOWN`, check the provider for completed or running work before authorizing another attempt. Evidence follow-up failures and ambiguous model output also require inspection. If the first progress write failed, the dispatcher can reconcile the settled ledger attempt on a later scan without another provider call. Live leases, saved verdicts, consent and revision checks still apply.

Upgrade the MCP and shared host together and retain the ledger. The shared host logs `failure_code`, `attempt` and `retry_at` on failure. A null retry time means no automatic retry is scheduled. Inspect the fixed code for a process exit, timeout, output limit, invalid event stream, unexpected event, message count or invalid decision. Raw provider output stays private. After addressing the cause, an admin can [retry the existing binding submission](review-progress.md#retry-a-failed-binding-review). Never clear the ledger to restart a review.

Codex CLI 0.172.0 can omit the phase on both progress updates and the final answer. The dispatcher accepts plain progress before one terminal, schema-valid decision in a complete, tool-free turn. It treats a missing or null phase as unlabeled. An explicit final answer must come last. Competing calls, ambiguous progress, unknown phases and unfinished items leave the submission pending for inspection.

Run `npm run review:scorecard -- --ledger PATH` on the private review host or a consistent copy of its ledger. For each new Codex attempt, inspect `rows[].attempts[].codex_validation` for the completed message count, phase counts (`missing`, `null`, `commentary`, `final_answer`, `other`) and the parser outcome. For example, `ambiguous_progress` means an earlier message could contain a second decision. Diagnostics omit message text, raw phase values and native event IDs. An `accepted` outcome only confirms parsing. Check `ticket_history` for the recorded verdict. Earlier attempts may lack these diagnostics.

The packet includes up to 16 KiB from each of the first eight readable, distinct text attachments under `evidenceRoot`. Truncated reads count toward the cap. URLs, excluded paths and missing files leave slots available for later receipts. Packets over 512 KiB and submissions that cite native execution artifacts stay available for manual review. Reviewers can use `artifact_read` to verify complete bytes and hashes.

Evidence preflight admits a criterion with a complete attachment. It also admits a criterion with a submitted observation in its evidence summary when all its citations are external identifiers, such as a run ID, commit, or PR URL. The reviewer judges the observation against the criterion. The dispatcher does not fetch external citations. A label or link alone cannot establish an outcome.

For criteria with no citations or only confirmed missing receipts, advisory mode requests changes and binding mode sends the finding to the assigned reviewer. Only the reviewer's explicit request for changes can be recorded while evidence is confirmed missing. Ambiguous file evidence (truncated, inaccessible or deferred past the cap) still requires manual review when the criterion has no complete attachment. Mixed coverage is reported by criterion. Set `"reviewEvidencePreflight": false` to use the model for the evidence-completeness decision.

The dispatcher defaults to `"reviewPacketFormat": "full"`. Set `"reviewPacketFormat": "compact"` in its local configuration to share repeated hexadecimal chunks inside complete JSON attachments. The single request carries a dictionary and ordered parts that reconstruct the original attachment text exactly. The dispatcher uses the full representation whenever the candidate fails to reduce both UTF-8 input bytes and reference tokens. See the [review benchmark](review-benchmark.md).

For advisory `openai-responses` reviews, set `"reviewPacketFormat": "on_demand"` to let the reviewer fetch long hexadecimal values from complete attachments. Codex CLI and binding reviews require full or compact packets. The initial packet retains the surrounding text and a SHA-256 reference for each deferred value. `read_evidence` returns the exact original UTF-8 text from the submission snapshot. A reviewer checking a raw value must fetch its reference. Each follow-up rechecks authorization, retains the original provider admission, and sends the review history again; the ledger counts each request and its reported usage. The dispatcher allows up to eight follow-up batches and 32 reads within a shared two-minute deadline. A failure following an accepted tool call goes to manual reconciliation.

## Health and metrics

- `/healthz`: process liveness.
- `/readyz`: storage and search schema connectivity.
- `/metrics`: authenticated system-administrator-only Prometheus metrics for requests/errors/time, indexing, active/expired claims, review backlog, pending jobs, and lag. Numeric embedding counters report provider `embed` invocations, document/query reuse, provider failures, and cache saturation. Reference-token metric accounting is off by default; opt in with `REFERENCE_TOKEN_METRICS=true` to count validated tool inputs (SDK defaults may be materialized), canonical-envelope results, and accounting failures. Context budgets and excerpt limits always remain enforced. These are local reference counts, not billed tokens or exact wire/client costs. No content labels are collected.

Readiness does not imply the embedding provider or identity provider is available; alert on authentication failures, indexing error increases, and growing job lag. Ordinary HTTP logs include only method, recognized route, status, and duration. Tokens, database URLs, ticket bodies, and evidence are excluded from those logs. Raw MCP profiling below has a separate content-bearing capture directory.

Built-in adapters also expose `webhook_pending` (all unsent rows, including old destinations), `webhook_failed` (unsent rows with a failure code), and `webhook_attempts` (safely bounded total attempt count) through authenticated `/metrics` and administrator CLI `inspect`. These metrics contain no destination or content labels.

## MCP profiling

Run `npm run benchmark:profile:sqlite` with Node 24+ to test capture rollup, tool discovery, conditional context, ticket listing, and lease renewal locally. It builds the server, starts it on loopback HTTP, and writes a fresh synthetic SQLite database, captures, and `measurements.json` under the printed `.local/sqlite-profile-assessment-*` directory. The test compares clients completing the same tasks, uses a controlled clock for lease expiry, and closes the server when finished. Catalog projections and canonical results use reference tokens. HTTP entity sizes count bytes before decoding. No provider account is required.

For a PostgreSQL rehearsal, supply `PROFILE_ASSESSMENT_POSTGRES_URL` for a new disposable database named `ticketing_profile_canary`. The probe requires an empty public schema. Use the same probe against an older build with `PROFILE_ASSESSMENT_LEGACY=1` and `PROFILE_ASSESSMENT_LEGACY_CLIENT_FILE` set to that release's original claim-maintenance example.

Clients can negotiate gzip on HTTP `tools/list`. For queue scans, pass `view: "queue"` to `ticket_list` with a status filter and page with `offset`. The compact rows contain ticket ID, key, status, ticket revision and requirements revision. Omit `view` for the existing summary.

### Incremental offline report

Run the rollup as a separate local process. Use a fresh output filename for each run and keep the same SQLite checkpoint. The CLI lowers its CPU scheduling priority. It checks digests of closed captures and tokenizes only new or changed runs. A resumed report describes the retained capture directories at scan time.

```sh
node dist/cli.js profile-rollup --input .local/token-profiles --checkpoint .local/profile-checkpoint.sqlite --output .local/profile-rollup-01.json
```

The report distinguishes intact event data from complete call delivery. It counts open and unreadable manifests, duplicate or conflicting copies, and observable dropped, evicted, and missing records. Discovery, canonical result, projected catalog, and serialized RPC token counts overlap. Latency percentiles use paired server snapshots. Repeated context requests and omission follow-ups are candidates observed within one connection. Stateless HTTP captures can miss cross-request relationships.

`MCP_PROFILE_BUILD_SHA` optionally records a hex build identifier. A client can annotate traffic it already classifies using request metadata `ticketing/traffic-class` with `model` or `maintenance`. Historical and unmarked traffic report as unknown. Reports and checkpoints contain measurements and hashed identifiers, so keep them in the local diagnostics directory.

### Usage per accepted revision

Use a trusted read-only ticket SQLite snapshot and local usage-budget ledgers. An optional rollup adds MCP reference counts for responses that explicitly identify the matching project, ticket, and requirements revision. Provider usage comes from ledger settlements. Unreported usage remains unknown. Ledger settlements may include exact `submission_id` or `review_id` links when a trusted dispatcher observes the receipts. The report checks any provided links against the snapshot and attributes revision-level activity to the first independent approval of the current approved submission.

```sh
node dist/cli.js workflow-usage-report --sqlite .local/ticket-snapshot.sqlite --ledger .local/usage.sqlite --input .local/profile-rollup-01.json --output .local/workflow-usage-01.json
```

For archived real-client benchmark results, run `node --import tsx scripts/workflow-usage-replay.ts --input REPORT.json --output NEW_FILE.json`. It verifies the fixture and reported usage against retained data. Attempts split by a requirement change report as unknown where the original record does not identify usage by revision.

### Server timings

Set `MCP_TIMING_DIRECTORY` for stdio, HTTP, or a worker to collect content-free timing independently of raw capture. The asynchronous file writer queues up to 1,024 fixed-shape records and records peak backlog, lag, drops and sink failures. HTTP exposes these counters on the existing metrics endpoint. Graceful shutdown writes the final counters to each process's timing file. Include the directory in local diagnostics retention.

SQLite reports time waiting for its writer gate and database lock. PostgreSQL reports project advisory-lock wait. SQL time and count cover adapter repository statements, while context time includes collection and packing. Serialization covers the canonical tool envelope. The transport observation includes outgoing send completion. These phases overlap. Third-party adapters can omit storage timing. Index-dispatch age starts at the currently eligible job timestamp.

Run `node --import tsx scripts/server-timing-benchmark.ts NEW_FILE.json` for paired SQLite trials with discovery, context, contending claims, and a slow-writer stress case. Compare per-operation p50/p95/p99, CPU, sampled process RSS, throughput and dropped rows.

Raw MCP capture is opt-in for CLI stdio and HTTP server processes. For development, configure a private local directory in the server environment and restart the server:

```env
MCP_PROFILE_CAPTURE=true
MCP_PROFILE_DIRECTORY=.local/token-profiles
REFERENCE_TOKEN_METRICS=false
```

An unset `MCP_PROFILE_CAPTURE` defaults to `false` and creates no capture directory or files. Only literal `true` and `false` are accepted. Existing local settings are preserved by `scripts/setup.mjs`. Capture records requests, responses and notifications behind the MCP transport for both stdio and HTTP. Tokenization happens in the offline report command.

`REFERENCE_TOKEN_METRICS=true` independently enables aggregate accounting in one background worker per application. Its queue accepts up to 1,024 distinct pending inputs totaling at most 8 MiB of UTF-8 text. Identical pending requests or results share work and receive credit for every call. The tokenizer keeps at most 256 SHA-256 digests and counts for long repeated pieces per isolate. It retains no source text in this lookup. The CLI drains pending work on orderly shutdown.

Before comparing totals, check `ai_ticketing_token_accounting_pending` (samples) and `ai_ticketing_token_accounting_pending_bytes` (distinct payloads) have drained. An increase in `ai_ticketing_token_accounting_dropped` (overload or oversized input) or `ai_ticketing_token_accounting_failures` means the totals are incomplete. Requests still complete when accounting falls behind. Use the offline report on a complete capture for a full recount.

Each server process creates a unique run directory under `MCP_PROFILE_DIRECTORY` and prints its location to stderr. Numbered `events-*.jsonl` files store the parsed JSON-RPC messages as serialized JSON strings, with sequence numbers, connection IDs, timestamps, transport and profile. Each HTTP POST gets its own connection ID, so repeated numeric request IDs from different clients cannot collide. Outgoing snapshots have separate send outcomes; a snapshot alone does not prove successful delivery. Authorization headers, environment variables and SDK connection extras are never captured. Requests rejected before the authenticated HTTP MCP transport, and malformed input that the transport cannot parse, have no captured raw body. Existing HTTP status logs and transport diagnostics cover those boundaries without retaining credentials from headers.

Raw payloads preserve exact ticket text and can contain claim credentials or secrets supplied as tool arguments. Use a private local directory; default `.local/` and directories named `token-profiles` are Git-ignored. New files use mode `0600` and directories `0700` where the operating system supports these modes; restrict Windows directory ACLs as appropriate. Reports omit raw message bodies. Do not publish raw captures as CI artifacts or ordinary application logs.

Stop the server gracefully to flush the capture, then run:

```sh
node dist/cli.js profile-report --input .local/token-profiles/RUN_DIRECTORY --output .local/token-report.json
# From a source checkout with development dependencies installed:
npm run profile:report -- --input .local/token-profiles/RUN_DIRECTORY --output .local/token-report.json
```

The command needs no database or provider connection and refuses to overwrite an existing output file. It writes the diagnostic report even when incomplete, returning exit code 0 for a complete report, 2 for an incomplete capture/call history, and 1 if analysis or output writing fails. Reports account for every retained message and correlate individual calls within each connection, keeping discovery, notifications, retries, unmatched requests and orphan responses visible. Counts distinguish serialized JSON-RPC messages, SDK result payloads, and canonical tool-response text. Per-operation totals and server-observed timing support comparisons without loading capture content into an agent's context. The tokenizer is `js-tiktoken/o200k_base`, including ordinary handling of special-token-looking user text. These are reference counts for the captured serialization, not original network framing, client-rendered prompts, provider billing or model comprehension.

Capture performs JSON serialization and asynchronous file I/O, so it has host CPU and disk cost even though it adds no AI input/output tokens. The hot path never waits for disk writes or calls a tokenizer. The defaults bound each process run to eight retained 8 MiB segments and a 16 MiB queue:

```env
MCP_PROFILE_MAX_FILE_BYTES=8388608
MCP_PROFILE_MAX_FILES=8
MCP_PROFILE_MAX_QUEUE_BYTES=16777216
MCP_PROFILE_MAX_RETAINED_BYTES=536870912
```

The recorder batches up to 64 queued records per write and rotates only between records. Check `profile_records_dropped` for records lost before they reached disk and `profile_records_evicted` for records removed by rotation. Both must stay at zero for a complete run. In a local five-client test, two recoveries of a 320-checkpoint ticket wrote about 91 MiB. The default eight segments rotated out older records. For that workload, `MCP_PROFILE_MAX_FILES=16` retained the full run. Check shared quota and free space before increasing the window.

For a development directory whose retention you manage separately, set `MCP_PROFILE_MAX_RETAINED_BYTES=unlimited` and `MCP_PROFILE_CAPTURE=true`. File rotation and queue limits still apply to each run. The directory can grow across restarts. Keep the numeric shared quota in environments that need a total disk budget.

Oversized records, full queues, write failures and rotated-out segments are recorded as losses. Sequence gaps, pending sends, unmatched messages and an unclosed run keep an incomplete capture from looking complete. Capture failures do not turn a successful ticket operation into a failure; inspect `run.json` status/counters and content-free stderr diagnostics before trusting totals. HTTP `/metrics` also exports `ai_ticketing_profile_*` numeric counters. Rotation bounds one run, not the number of runs across restarts. Archive or remove closed run directories according to your retention policy; there is no cross-process cleanup service. Analyze closed runs for reproducible totals. Metadata and sequence checks detect inconsistent captures; analysis-time hashes are fingerprints, not authenticated evidence against deliberate edits.

Compose retains opted-in runs in the `token_profiles` volume at `/app/.local/token-profiles`. Production requires a separate `PRODUCTION_MCP_PROFILE_CAPTURE=true` opt-in. An older `.env` setting for local capture cannot enable it in production. Each open or interrupted run reserves its configured maximum. After shutdown, a run marked `closed` or `error` with a valid `ended_at` is charged its retained segment bytes plus space for two manifests. A capture with errors still counts as incomplete for analysis.

Run `node dist/cli.js profile-capacity` with the backend environment to inspect reservations, file bytes, headroom and admission status. Simultaneous startups retry admission-lock contention for up to two seconds, then start without a new recorder if admission remains busy. When the directory quota is full, the service starts without a new recorder and logs `mcp_profile_capture_unavailable`. Archive or remove individual closed captures according to your retention policy. If setup was interrupted and left `.capture-admission`, verify no process is initializing capture before removing that empty lock directory. The service never removes another process's lock. Existing dumps remain sensitive. Analyze with `node dist/cli.js profile-report` or copy a closed run to a private local directory.

Library consumers can create a recorder with `createProfileRecorder`, supply it as `HttpConfig.profiler`, or wrap a stdio transport before `createMcpServer(...).connect(...)`. The caller owns `recorder.close()` after transports stop. `analyzeProfile(runDirectory)` provides the same offline analysis as the CLI.

## Hot reload for local stdio

To publish new worker advice to an open session, including one pinned by a subscription, configure [live worker guidance](catalog-hot-reload.md#update-worker-guidance-on-an-open-connection).

Build each candidate in a separate, immutable checkout with `npm run build`. Keep the launcher, active build, and previous build available. Publish the initial server selection using an absolute path to the built CLI:

```powershell
node C:/ticketing/launcher/dist/stdio-hot-reload.js --pointer C:/ticketing/local/mcp-active --select C:/ticketing/build-a/dist/cli.js
```

To move an existing SQLite installation onto releases built from `main`, first rehearse `node dist/cli.js migrate --sqlite PATH_TO_COPY` on a consistent SQLite backup. Compare existing rows, confirm the expected migration filenames, and exercise the client using its actual capture and assignment settings. If the pending SQL requires a controlled upgrade, drain clients and companions, take a fresh backup, migrate the live database, and configure the migrated release as both the selected build and the trusted `--sqlite-base`. Reconnect the clients and verify a project read and capture counters. Keep the pre-upgrade configuration, build and backup together. Rolling back a schema change from a backup requires reconciling any later writes.

Set the MCP server command to `node` and its arguments to `C:/ticketing/launcher/dist/stdio-hot-reload.js`, `--pointer`, `C:/ticketing/local/mcp-active`, `--profile`, `worker`. With `STORAGE_ADAPTER=sqlite`, also pass `--sqlite-base C:/ticketing/build-a/dist/cli.js`. Keep the existing actor, database, working directory, and profiling environment. Reconnect the client once to install the launcher. Protect the pointer and builds with the same local account permissions as the MCP configuration: selecting a build authorizes local code execution with the server's environment.

To roll forward or back, repeat the `--select` command with another built CLI. Selection is atomic. Each existing launcher checks for the change on the next request it receives while idle. It replays only the observed MCP handshake and discovery against the candidate. Outstanding requests finish on their original backend. The launcher does not retry calls across a disconnect. Clients must retry uncertain mutations with the original idempotency key.

Look for `mcp_relay_switched` in stderr to verify the new PID and entry. `mcp_relay_rejected` gives the reason and indicates whether the old process remains active. After a transient rejection, run `--select` again for the same build to retry it. `mcp_relay_pinned` gives the reason a session must reconnect before it can switch. Selecting a path stages the switch; it does not prove a connected client has picked it up. MCP requests, results and profiling still come from the actual backend.

Requests wait while a selected build is validated. For SQLite expansion this includes the database copy, shadow startup and discovery, live schema transaction, and final startup and discovery. The default deadline is 15 seconds per startup and discovery probe. Pass `--probe-timeout-ms` to the launcher to tune that deadline from 100 to 120,000 milliseconds. Backup and live apply time are outside the probe deadline. Schedule large schema expansions during a quiet period and allow enough time in the MCP client's request timeout.

An established legacy MCP session can accept added tools when the server advertised `tools.listChanged`. Existing tool definitions and other discovered surfaces must match. The launcher sends `notifications/tools/list_changed` after activation so the client can re-list. A removal, incompatible definition, or capability change requires a reconnect. Confirm re-discovery in the client you use.

New SQLite sessions start the trusted `--sqlite-base` build and validate the selected build after initial tool discovery. Append-only SQL is checked against a private consistent database copy. The actual candidate must start and pass discovery on that copy before the launcher can commit the live changes. The transaction records both the migration names and their SHA-256 checksums. Applied forward migrations remain on disk if you roll the binary back. See [SQLite reload limits](sqlite-hot-reload.md) before writing a migration.

This launcher targets the current stateless ticketing stdio interface. Completion requests flow through normally. The launcher restores the last acknowledged logging level on a replacement, and an unsupported setting does not pin the session. Overlapping logging writes and other unknown or stateful methods pin the session. A cancelled request without a terminal MCP response can defer replacement until reconnect. HTTP deployments use their existing server lifecycle.

## Backup and restore

Use PostgreSQL custom-format backups and protect them as sensitive project data. With the default Compose deployment:

```sh
docker compose exec -T db pg_dump -U ticketing_owner -d ticketing -Fc -f /tmp/ticketing.dump
docker compose cp db:/tmp/ticketing.dump .local/ticketing.dump
```

Restore into a **new, empty database**, never over the live database:

```sh
docker compose exec -T db createdb -U ticketing_owner ticketing_restore
docker compose cp .local/ticketing.dump db:/tmp/ticketing-restore.dump
docker compose exec -T db pg_restore -U ticketing_owner -d ticketing_restore --no-owner --no-privileges /tmp/ticketing-restore.dump
```

Recreate least-privilege runtime grants for the restored database before connecting the application. Check ticket, criterion, submission, review, knowledge, immutable knowledge revision, and event counts; run application reads against it before any cutover. Back up the Keycloak database separately, along with encrypted operator configuration and the identities' issuer URL. Search indexes are reconstructible, but audit history, receipts, and primary records are not.

Use `scripts/verify-restore.ts` to compare a source and restored database with `SOURCE_DATABASE_URL` and `RESTORE_DATABASE_URL`; it performs read-only checks. On each connection, it resolves the application schema through the `schema_migrations` table visible on `search_path` and requires the core ticketing tables in that same schema. A missing migration table or incomplete application schema fails verification, even when both databases are identically incomplete. It discovers all ordinary and partitioned tables in that schema, rejects missing or extra tables and column mismatches, and compares canonical row counts/hashes through repeatable-read cursors. Newly migrated durable tables and composite keys are included automatically, along with search tables. Set both connection search paths to expose the intended migration table and its application tables. Verification rejects a path that shadows an inventoried table. Compare a quiescent source matching the backup point: the two database snapshots are independent and legitimate newer source writes differ from an older backup. Retention and restoration scheduling belong to the operator. No destructive restore or automatic deletion command is exposed over MCP.

### Verify a SQLite to PostgreSQL copy

Keep writers stopped. Use a consistent SQLite backup and an isolated PostgreSQL target at matching schema versions. Run the check after copying and before switching any clients. Supply the target connection through `DATABASE_URL`.

```sh
node dist/cli.js verify-copy --sqlite /backups/ticketing.sqlite
```

Require exit 0 and `verified: true`. The command opens read-only snapshots, compares columns and primary-key-ordered rows, and reports the first mismatch without row contents. It compares logical values across the adapter tables and five review tables. For example, SQLite stores a milestone outcome as a JSON string and PostgreSQL stores its decoded text. Preserve intentional quotes. The check excludes migration metadata, derived search indexes and external files such as the review ledger. Verify those separately. On failure, keep the original database authoritative, correct the copy procedure and repeat verification against a fresh target. The command does not import or repair data.

### Monitor stored values

The persistent worker scans mapped text and JSON fields at startup and one hour after each scan finishes. Each table uses one aggregate query. PostgreSQL limits each statement to five seconds and lock waits to 500 ms. Schedule a single worker where scan load matters. HTTP requests, stdio and `worker --once` do not start scans.

Watch stderr for `storage_health` warnings or `storage_health_failed`. Reports contain field names, maximum byte counts and suspicious counts. Warnings flag values of at least 1 MiB, a maximum that at least doubled to 64 KiB or more since the previous scan, repeated outer escaping, and unexpected JSON strings. PostgreSQL uses stored JSONB size, which can reflect compression. Treat warnings as leads. Inspect a consistent backup before considering any repair. Valid quoted text and large evidence can trigger warnings.

Run `node dist/cli.js storage-check` with the runtime database configuration or add `--sqlite PATH` for a migrated SQLite database. Exit 0 means clean, 2 means warnings and 1 means the check failed. A one-off scan has no prior growth sample.

## Benchmarks

Set `BENCHMARK_DATABASE_URL` to a disposable database and run `npm run benchmark`. Default: 100,000 tickets and 32 concurrent clients, testing reads, writes, claims, and hybrid retrieval. The benchmark deliberately uses synthetic 768-dimensional embeddings and excludes provider inference; it is a coordination benchmark, not proof of production model retrieval quality. It reports actual host characteristics and writes ignored `benchmark-results.json`.

The design targets p95 below 300 ms for ordinary operations and one second for retrieval on a 4-vCPU/8-GB application/database machine. Treat those as targets until reproduced on your hardware and vector workload. Project mutations serialize for correctness; high write contention in one project is the first reason to revisit the PostgreSQL adapter's locking strategy.

## Claim contention and receipt capacity

Run `npm run benchmark:claims` with Node 24 and a disposable `BENCHMARK_DATABASE_URL` or `TEST_DATABASE_URL`. It creates and removes its own schema, leaving other schemas alone. The JSON report is written to `.local/claim-benchmark-results.json`; CI uploads it as the `claim-benchmark` artifact for the exact tested commit.

Each case runs three bursts of eight claims plus eight heartbeats in one project (24 samples of each operation). It compares claim-only and embedded-context requests on both modest prose requirements and a large, high-entropy criteria fixture. The large embedded-context responses must contain at least 20,000 reference tokens. Timings include database/pool/lock waits and packing, excluding setup, assertions, retries, transport, and inference. Budget, live ownership, lease renewal, receipt count, and byte-stable retry assertions fail the run on a correctness regression. Latency targets are reported separately and do not gate CI on shared-runner speed. This is a small burst test, not a sustained-load or SQLite result; reproduce it on deployment hardware before setting capacity.

Keep the ordinary-operation target of 300 ms p95. Investigate claims or heartbeats above that target in three consecutive five-minute production windows (or three identical benchmark runs). A failed heartbeat or heartbeat taking over 30 seconds needs immediate investigation, well before the ten-minute lease expires. First reduce simultaneous work in the affected project and inspect database waits/CPU. Clients that already retrieved all required context may use `include_context:false`; otherwise retrieve current context and follow mandatory omission references before execution. Do not move packing after commit as a quick fix: combined-claim failure must still roll back ownership, revisions, events, jobs, and receipts. Any change to that guarantee needs explicit API/retry design and regression tests.

Receipts have **no automatic expiry**. Deleting one can turn a delayed retry into a second mutation, so capacity planning must retain them. Run these read-only PostgreSQL checks off peak and record daily results externally; the size queries inspect stored results and can be expensive on a large table:

```sql
SELECT pg_total_relation_size('receipts') AS receipt_table_index_toast_bytes;

SELECT operation, count(*) AS receipts_last_24h,
       round(avg(octet_length(result::text))) AS mean_logical_result_bytes,
       round(avg(pg_column_size(result))) AS mean_stored_result_bytes,
       max(pg_column_size(result)) AS max_stored_result_bytes
FROM receipts
WHERE created_at >= now() - interval '24 hours'
GROUP BY operation;
```

Estimate annual result growth as `daily_receipts * mean_stored_result_bytes * 365`; separately budget row/index overhead, other operations, WAL, backups, and replicas. The benchmark reports a 10,000-claims/day illustration, not a traffic forecast. Logical JSON size and PostgreSQL stored size differ with compression, so use your own content mix and measured total table growth. SQLite operators should record database plus WAL file size daily instead of using PostgreSQL size estimates.

Use the larger of recent daily growth and the planned workload estimate to calculate remaining days of disk headroom. Investigate at 70% disk use or fewer than 30 days of headroom; expand capacity or reduce incoming work before 85% use or seven days of headroom. These are starting operator thresholds, not installed alerts. Backups and read-only archives do not replace online idempotency records. A future retention mechanism must preserve retry fencing (for example, durable tombstones and an explicit retry horizon); there is no safe receipt-pruning command today.

## Known operating limits

This is one team per deployment with project grants, not multi-tenant SaaS. Local DB credentials confer operator trust. Audit records and idempotency receipts are retained indefinitely by default. Set `RECEIPT_RETENTION_DAYS` to opt in to receipt pruning and reconcile operations before retrying them past that window. Heartbeats renew claims without writing audit events. Indexing is eventual; a source whose searchable content changed is omitted from search until its new revision is indexed. Index jobs stop retrying after 12 failures and are reported as `ai_ticketing_indexing_failed`. Changing the indexed revision or running `reindex` queues the job again. Mean-pooled document embeddings trade passage precision for a compact index. A reviewer must validate evidence; the server verifies its presence and attribution, not its truth.

Exact query embeddings coalesce in a 256-entry total pending/resolved cache per immutable profile instance, keyed by query text. Successes live ten minutes from completion; capacity pressure evicts expired resolved entries before live resolved LRU entries. Pending entries are never evicted. If every entry is pending, new distinct queries use full-text fallback and report degradation. Documents reuse only exact input hashes within an immutable profile. `EMBEDDING_SPACE_ID` is optional; Compose passes it through without imposing a hosted-service identity. The local example matches Docker/localhost aliases of its single Ollama service.

Run `npm run benchmark:protocol` with disposable `PROTOCOL_DATABASE_URL` or `TEST_DATABASE_URL`. It creates isolated schemas and uses the pinned six-workflow baseline, counting actual SDK catalogs/results/calls and separate canonical-envelope references. It checks per-role delivered requirements/checkpoint/evidence and fails below 40% aggregate savings, above 5,000 worker-catalog tokens, or on any workflow regression. Fixture setup is excluded; workflow retries and reconciliation are counted. Reports default to ignored `.local/protocol-benchmark-results.json`.

Coverage reports include `observed_at` and may lag other workers by up to five seconds. Index writes invalidate the local coverage cache immediately. During upgrades, stop app/worker processes before applying migrations, then start the new versions together.
