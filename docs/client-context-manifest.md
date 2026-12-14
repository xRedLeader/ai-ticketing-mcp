# Client context manifest

The public `ai-ticketing-mcp/client` SDK entry point retains exact canonical context packets and artifact byte ranges in one client's memory. It uses the existing `ticket_context` fingerprint and stable success-envelope serialization; the server keeps no context cache or delta state. The source examples re-export this implementation for existing callers.

Use an already connected official SDK `Client`:

```ts
import { createContextManifest } from 'ai-ticketing-mcp/client';

const manifest = createContextManifest(client);
const packet = await manifest.context({ project_id, ticket_id, max_tokens: 4096 }, 'execution');
// Present packet.context and packet.retrieved to this worker before continuing.

// Executor/full profiles can also retrieve exact evidence bytes.
const pages = await manifest.artifact({ project_id, artifact_id, offset: 0, length: 4096 });
// Present every page; inspect status, truncation and unavailable_reason before treating it as evidence.
```

Use `review` for an independent reviewer's required omissions. The packet includes current requirements and the required checkpoint and history pages. If artifact reads are required, `packet.complete` is `false` and `packet.pending` contains their exact arguments. Obtain and check that evidence separately using `manifest.artifact` before review. The helper retains only complete context packets. Optional omissions remain in `packet.context.omitted`.

A warm context read still calls `ticket_context` and rechecks current server authorization. The helper opts into bound recovery through MCP request metadata `_meta['ticketing/context-manifest']:true`; ordinary reads retain their existing bodies and fingerprints. Bound context, checkpoint and history responses carry an opaque authorization binding from the same authorized snapshot as their data. Every required page must match the initial actor, project role and actual profile, including when credentials switch away and back on one transport. After any required follow-up, a final conditional context read verifies the requirements and authorization again before returning or retaining the packet.

Only an exact locally retained complete packet supplies `if_none_match`. A matching response returns a fresh copy of that entire packet, including checkpoint identities, revisions and required follow-up bodies. Changed fingerprints trigger full context and required follow-up reads. A change during recovery fails closed and clears retained material; call again to obtain the current complete packet. A caller-supplied fingerprint cannot replace retained material.

Artifact reuse first calls authorized `artifact_read` with `length:0`. Available status, SHA-256, size and all capture metadata must match the locally retained version. Every response includes an opaque `authorization_binding` computed after access checks from the authenticated actor, current project role and actual MCP profile; its bytes count toward the response budget. Any mismatch, including a bearer, role or profile change on the same SDK transport, forces full reads. Budget-limited responses are followed with advancing ranges until that request is satisfied or the server explicitly reports a capture gap or end of file. Each page's identity, authorization binding, offset, byte count and SHA-256 are checked; pages from different actors or artifact versions cannot be combined. The helper requires binding-enabled responses and fails closed when the binding is absent. Unavailable artifacts never fall back to old bytes.

The manifest is private to the actual SDK `Client` and current transport, session ID and profile instructions. Another client, a fresh process, a changed session ID on the same transport, or reconnecting starts with no retained material, including when credentials are the same. A failed read also discards retained material. Nothing is written to disk or exported for another role. Call `manifest.forget()` when dropping local material, before reinitializing a transport without a session ID, or to bound memory in a long-lived client. Current authorization, live claims, expected revisions, and independent review rules continue to control mutations. Use [claim maintenance](client-claim-maintenance.md) beside model turns in a worker host.

By default one manifest retains up to 4 MiB across both context and artifact entries. Set `createContextManifest(client, { maxRetainedBytes })` to change this per-client limit, or use zero to disable retention. It counts UTF-8 bytes of canonical keys and serialized responses. A verified reuse or a new admission makes an entry most recently used. An entry larger than the limit is returned to its caller and left out of the cache. An evicted read fetches fresh authorized content. This limit covers retained payloads only. Caller-owned packets, in-flight work, serialization, and runtime overhead consume additional memory.

## Raw MCP callers

Prior checkpoint recovery requests up to ten rows per call. Follow `has_more` and advance to `next_offset` even on a short page. The server targets 256 KiB per checkpoint page and returns an oversized checkpoint alone. The manifest handles this automatically and verifies the final fingerprint after all required reads.

Keep the exact complete context body together with every required checkpoint/history follow-up in the current worker's memory. Before using that packet again, call `ticket_context` with the same arguments plus `if_none_match: packet.fingerprint`. Treat `not_modified:true` as permission to reuse those retained bodies only after this authorized check; the response does not contain the bodies. Without the complete packet, omit `if_none_match` and recover the full response and all required follow-ups. If the fingerprint changes, discard the old packet and read its new required omissions. Discard retained material after reconnecting, session loss, authorization failure or profile change. Always present the resulting packet to the current model. A prior read by another actor or role cannot supply it.

The helper makes retained material available to its caller; the caller must actually present it to the relevant worker or reviewer before recording information-delivery proof. A fingerprint, metadata result, another role's prior read, or this helper's return alone does not establish model delivery. Count every actual `Client.callTool` invocation, including metadata checks, required omissions, pagination, final context verification, fallback reads and failed attempts. Re-presenting a retained packet to a model still consumes that model's input budget.

Execution fingerprints cover all runs for the ticket, including required history beyond the packed preview, through a status summary and the current claim owner's authority. Reservation, start, settlement and cancellation invalidate retained history. Built-in stores aggregate statuses in SQL; execution adapters without the optional summary use bounded history pages. Terminal execution projections must remain immutable for this summary to remain valid.

## Verification

Run with Node 24 and installed project dependencies:

```sh
node --import tsx --test tests/context-manifest.test.ts
```

The real HTTP SDK tests instrument every tool request and complete SDK result, check canonical delivered bodies, and print cold/warm protocol reference-token counts. One local run read context, all required history and final verification in five calls (25,020 reference tokens), then reused the exact packet after one authorized check (347 tokens). A 1,300-byte artifact under a 512-token response budget took nine calls (8,462 tokens), then one authorized metadata check (675 tokens). UUIDs and packing boundaries vary between runs. These are synthetic transport measurements, exclude connection/discovery overhead, and do not establish billed or model-input savings. Fresh clients and reconnects repeat all required reads. Tests also cover same-transport bearer/profile/role changes, transient identity changes during required context retrieval, requirements changing during recovery, a bearer switch during artifact pagination, changed checkpoints, stale mutation rejection, revoked/restored membership, missing local material, and changed/missing artifact captures.

The existing frozen protocol workflow fixtures and worker catalog remain unchanged. Run `node --import tsx scripts/protocol-benchmark.ts` with `PROTOCOL_DATABASE_URL` pointing to a disposable PostgreSQL database to check their existing gates.
