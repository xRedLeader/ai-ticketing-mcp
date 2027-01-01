# Shared reviewer onboarding

One operator installs the shared review host against the MCP ticket database, configures its native Codex executable and sign-in, retains its private ledger, and grants it access to a trusted workspace root. Apply the release's PostgreSQL migrations through `037_review_readiness.sql` or SQLite through `029_review_readiness.sql` in order using the controlled upgrade procedure, then restart the matching runtimes and host. Include the preceding consent, watcher and review-progress migrations when combining these features. No migration starts a host, enrolls a project or sends evidence.

The operator assigns each target a registered agent reviewer and an absolute workspace root. Host configuration, executable, runtime, ticket database and ledger stay outside that root. To accept fresh projects without later filesystem work by a coordinator, opt into managed directories once:

```json
{
  "targets": {
    "shared": {
      "workspaceRoot": "/srv/ticketing/review-projects",
      "reviewerId": "11111111-1111-4111-8111-111111111111",
      "provisionWorkspaces": true
    }
  }
}
```

The existing root must be operator owned and writable by the host account. Only explicitly enrolled projects get new `<PROJECT_KEY>/.review-evidence` directories. Creation and lookup enforce the same validated key, canonical root, containment and symlink checks. Existing manually provisioned targets remain supported with `provisionWorkspaces` omitted or false; their project/evidence directories must already exist. The host never repairs a redirect, replaces a file with a directory, moves evidence, or creates a per-project watcher config. Filesystem permissions still determine who can supply evidence; MCP does not upload files or grant filesystem access.

## Project-specific reviewer models

The operator can set `projectModels` at the top level of the private host configuration. Use the immutable project UUID from `project_get`. Each entry requires both a Codex model ID and an effort level. Projects without an entry keep the host defaults.

```json
{
  "projectModels": {
    "22222222-2222-4222-8222-222222222222": {
      "reviewModel": "gpt-6.3-astra",
      "reviewEffort": "xhigh"
    }
  }
}
```

Check model availability on the host account. Run the host with `--check` to validate configuration and sign-in without sending evidence. Restart the host between reviews to apply changes. The setting preserves the existing verifier, proxy, evidence scope and consent. It does not enroll a project or retry past attempts. Remove the entry and restart to restore the defaults.

## Coordinator workflow

Use the normal full MCP profile. A system administrator creates a project and grants its coordinator project-admin access. Select the registered agent reviewer through `project_create` or `project_update`; it must have verifier/admin membership. Human-policy projects permit shared advisory automation only.

1. Call `project_dispatcher_status` with `project_id`. `targets` contains usable, recently advertised choices matching the selected reviewer. Each includes its public `target`, reviewer ID, supported authorities and observation time. Local roots, config paths, private host IDs and scope hashes are omitted. No alias supplied out of band is needed.
2. Choose a returned target and call `project_dispatcher_preview` with explicit authority, submission trigger, OpenAI/evidence scope and backlog choice. Apply its preview token through the existing `project_dispatcher_register`.
3. Read `project_dispatcher_status` again. `HOST_ACK_PENDING` means the host has not validated this enrollment generation. Wait for a host pass and repeat the read; registration or heartbeat alone is never readiness.
4. When `readiness.status` is `ready`, use the returned `evidence_destination: ".review-evidence/"` within the project's workspace and cite approved evidence with relative references such as `.review-evidence/receipt.txt`. An empty usable directory is ready to receive evidence; no submission has been validated merely because its location is ready.

The status tool adds no worker-catalog entry. Project members can read status through the full profile; target choices are disclosed only to project administrators. Non-admin recovery is `contact_project_admin`; admins get `configure_review_route`, `contact_operator` or `wait_for_host_ack` as appropriate. Readers cannot enroll or change consent.

## Pending and blocked states

| Reason                                           | Recovery for a project administrator                                                                                                           |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `HOST_UNKNOWN`                                   | Ask the operator to install/start a migrated host and publish targets.                                                                         |
| `HOST_OFFLINE`                                   | Ask the operator to restore the host; explicit shutdown or expired advertisements cannot acknowledge readiness.                                |
| `TARGET_UNKNOWN`                                 | Rediscover a usable target and preview/register that choice.                                                                                   |
| `REVIEWER_MISMATCH` / `REVIEWER_NOT_AUTHORIZED`  | Select the registered agent verifier and grant the required project role, then preview/register the intended route.                            |
| `WORKSPACE_UNAVAILABLE` / `EVIDENCE_UNAVAILABLE` | Ask the operator to repair the trusted root/directory permissions or unsafe path. The host never follows redirects or replaces existing files. |
| `HOST_ACK_PENDING` / `READINESS_STALE`           | Wait for a fresh validated host pass; investigate host operation if none arrives.                                                              |
| `REVIEW_DISPATCH_ERROR`                          | Ask the operator to inspect private host diagnostics.                                                                                          |

The content-free acknowledgement binds the exact enrollment generation, current target owner and private scope fingerprint (reviewer, canonical workspace root and provisioning policy). Re-enrollment, a new host instance or changed scope makes an old acknowledgement unusable. Both target liveness and path acknowledgement expire after 60 seconds; timestamps beyond five seconds in the future are not current. A heartbeat cannot extend the acknowledgement's checked time.

Host `preflight()` performs only target publication, authorization, directory validation/provisioning and acknowledgement. It never invokes a review model or reads/sends submission evidence. Normal host runs do this before scanning opted-in queues, so the installed service discovers projects without per-project watcher files. `--check` remains an installation/sign-in/storage check that writes no target or watcher observations. Actual review runs still revalidate live consent and paths before sends and use the watcher ownership fence. Readiness does not bypass provider failures, evidence checks or human sign-off.
