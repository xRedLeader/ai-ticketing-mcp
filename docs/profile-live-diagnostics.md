# Live capture diagnostics

`profile-rollup` reports active and transport-error captures under `diagnostics`. The existing top-level `totals`, `groups`, and `revisions` remain the frozen capture measurements used for promotion. Diagnostic counts never enter those fields or the SQLite checkpoint.

```json
{
  "diagnostics": {
    "runs": { "scanned": 1, "included": 1, "excluded": 0, "duplicate_copies": 0, "conflicting_copies": 0 },
    "reasons": {},
    "omissions": { "pending_sends": 1 },
    "totals": { "verified_matched_sent_pairs": 2 },
    "groups": [
      {
        "build": "unknown",
        "transport": "http",
        "profile": "worker",
        "method": "tools/call",
        "operation": "ticket_get",
        "response_kind": "result",
        "verified_matched_sent_pairs": 2
      }
    ]
  }
}
```

One pair means an incoming JSON-RPC request, one unambiguous outgoing response on the same connection and typed request ID, and exactly one recorded `sent` receipt for that response. `sent` means the transport send returned; it does not prove exactly-once client receipt. Groups distinguish `result`, `rpc_error`, and `tool_error`; `result` identifies the RPC surface and does not establish semantic success. Failed sends, pending sends, and unanswered incoming requests are omitted with separate counts. Outgoing server requests are outside this diagnostic unit.

The scanner reads only complete records in a manifest-declared prefix, streams and hashes that prefix, rereads it to reject changed bytes, and checks file identity and a later manifest before returning counts. Normal append is allowed; uncommitted bytes, including a partial line or a new send receipt beyond the prefix, are excluded. The next rollup scans afresh. A concurrent close or rotation can exclude a scan; retry the offline command against the new state.

Only `open` captures without capture errors and `error` captures whose sole error code is `TRANSPORT_ERROR` qualify. Invalid metadata or UTF-8, malformed records/RPC messages, declared partial lines, inconsistent counters, missing records/files, gaps, eviction, invalid timing or send receipts, and ambiguous correlation exclude the capture. Identical copies count once; conflicting snapshots of one run ID exclude all copies. Exclusion reasons count directories; `conflicting_copies` counts conflicting run identities. `scanned = included + excluded + duplicate_copies` for recognized open/error directories. Invalid or unreadable manifests remain visible in the existing `runs.unreadable` count.

Bounds are 256 KiB per manifest, 128 segments, 512 MiB of declared capture bytes, 32 MiB per JSONL record, one million records, and 250,000 requests, correlation keys, or outgoing message snapshots. Reaching a bound excludes the capture with `diagnostic_limit_exceeded`; it never emits a partial aggregate. The scanner retains correlation metadata, never captured payloads, and does not tokenize the payloads. These are local delivery diagnostics, with no model-input, provider-usage, billing, token-saving, latency, or promotion claim.

Run locally, outside the HTTP request path:

```sh
node dist/cli.js profile-rollup --input .local/token-profiles --checkpoint .local/profile-checkpoint.sqlite --output .local/profile-rollup-new.json
```

Focused verification: `npx tsx --test tests/profile-live-diagnostics.test.ts tests/profile-report.test.ts`. The suite includes a capture exceeding 165 MiB scanned in a child process with a 128 MiB V8 heap, concurrent append/rewrite/eviction checks, typed and reused IDs, delivery-error labels, checkpoint independence, and unchanged frozen totals.
