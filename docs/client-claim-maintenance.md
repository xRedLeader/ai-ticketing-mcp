# SDK claim maintenance

Use the public client helpers in a worker host with an already connected official MCP SDK `Client`. The `worker` or `full` profile provides both `work_heartbeat` and `changes_since`; an executor-only connection needs a separate maintenance connection with the same actor and worker profile.

```ts
import { createContextManifest, startClaimMaintenance } from 'ai-ticketing-mcp/client';
import type { Claim } from 'ai-ticketing-mcp/contracts';

const result = await client.callTool({
  name: 'work_claim',
  arguments: { project_id, ticket_id, idempotency_key: crypto.randomUUID() },
});
const envelope = result.structuredContent as { ok: boolean; data: { claim: Claim }; error?: unknown };
if (!envelope?.ok) throw new Error(JSON.stringify(envelope?.error));
const manifest = createContextManifest(client);
let ownershipLost = false;
const stop = startClaimMaintenance(client, envelope.data.claim, {
  onStop(error) {
    ownershipLost = true;
    // Pause the worker's next mutation and report error.code/error.details to its coordinator.
    console.error(error.code, error.details);
  },
});
try {
  const packet = await manifest.context({ project_id, ticket_id }, 'execution');
  // Present packet.context and every packet.retrieved body to the worker.
  // Complete packet.pending evidence before its dependent action.
  // Subsequent manifest.context calls revalidate retained packets automatically.
  if (ownershipLost) throw new Error('Recover ownership before continuing.');
  // Run model turns and submit or release using the current token and revision.
} finally {
  stop();
}
```

Maintenance runs outside model turns. The first heartbeat occurs after the smaller of 120 seconds and half the remaining `claim.expires_at` duration. Every acknowledged heartbeat replaces that deadline with its returned `expires_at`; the next heartbeat uses the same calculation. An independent deadline timer aborts pending maintenance I/O at the last known expiration. Call `stop()` immediately after submit, release, cancellation or host shutdown; late results cannot restart it.

An ambiguous heartbeat is retried with identical arguments and the original idempotency key, at most three total attempts, with each retry delayed by the smaller of one second and a quarter of the remaining lease. RPC timeouts never exceed 30 seconds or the remaining lease. An acknowledged heartbeat uses a new key on its next renewal. The helper stops on malformed or expired receipts, changed identity, ownership loss, authorization/validation errors, or exhausted heartbeat retries. `onStop` receives a `DomainError` for those failures; an explicit `stop()` does not call it. Do not continue mutations merely because model work finished successfully.

Change polling runs independently so a slow or paginated poll cannot delay renewal. It checks current ownership after relevant events, preserving its cursor until both the page and ownership check succeed. Historical completion events therefore cannot stop a newly reclaimed live lease. Transient read failures retry on the next poll; malformed pages stop maintenance.

## Recover an expired mutation

`CLAIM_EXPIRED` never authorizes replaying stale progress. The server supplies `error.details.project_id`, `ticket_id`, `requirements_revision`, and `recovery`:

```json
{
  "read": "ticket_context",
  "reclaim": "work_claim",
  "compare": "requirements_revision",
  "retry": "new_mutation_with_fresh_claim_token_expected_revision_and_idempotency_key"
}
```

Research claims name `spike_claim` as their reclaim operation. New research receipts include `work_kind: "research"`, which the SDK uses even when it detects expiration locally. For a research receipt from an older server, pass `{ ...claim, work_kind: "research" }` to the helper. Use a `worker` or `full` maintenance connection for research as well.

Read fresh `ticket_context` and all required follow-ups, reclaim with a new idempotency key, and compare the returned current requirements with the work you intended to save. Reconcile any differences before creating a new mutation with the new claim token and current expected revision where required. Use a new mutation idempotency key; preserve the old key only while resolving an ambiguous response to that exact old request. Reclaiming can fail when another worker owns the ticket, its status changed, or its requirements no longer admit the work; stop and report that result.

Raw MCP hosts must implement the same returned-expiration scheduling, bounded identical-request retries and recovery sequence. These helpers renew leases and read state; they do not grant ownership, change authorization, or reconcile model work automatically.

Run deterministic scheduling and guard tests with Node 24:

```sh
node --import tsx --test tests/maintenance.test.ts tests/context-manifest.test.ts
```
