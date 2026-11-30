# Controlled SQLite upgrades

Use a controlled maintenance window for releases that add constraints, indexes or other SQL outside the relay's live expansion grammar. An existing stdio database with pending controlled SQL needs an explicit `migrate`. A new database can still bootstrap at first connection. Controlled migration validates an existing checksum ledger, commits both histories together and records the newest incompatible migration as the minimum trusted build. Legacy installations retain their filename history until a trusted relay expansion establishes checksums. Preserve the previous immutable build and its original migration bytes.

## Rehearse with both built releases

```powershell
node scripts/rehearse-sqlite-upgrade.mjs $PreviousRelease $CandidateRelease
node --import tsx --test tests/sqlite-cutover.test.ts tests/hot-reload-sqlite.test.ts
```

The first command creates its own temporary database. The previous build creates claims, pending handoffs and an independent submission. The candidate accepts a surviving handoff, rejects an expired offer and fences the former owner. A fake review receiver records one external effect. The previous binary then opens a restored pre-upgrade backup. Its old claim and pending submission demonstrate exactly what a restore would lose. Recovery on the retained upgraded file must return the identical acknowledgement and keep the external effect count at one. Use two different builds that implement handoff. Also rehearse on a consistent private backup of the actual installation and compare migration filenames, foreign keys, existing records, reviewer routes and receipt counts.

## Fence every writer

Use a private operator-owned ES module for the installation's service controls. Its default export supplies the absolute SQLite `database` path, `baseline` and `candidate` CLI paths, the absolute `pointer` path and the following idempotent functions. A rejected promise or thrown error stops the cutover.

| Function         | Required behavior                                                                                                                                                                                                                                                                 |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fence()`        | Put the supervisor in persistent maintenance mode. Disable automatic restarts and scheduled companions, stop client admission, then drain and stop existing writers. The fence must survive operator-shell exit and machine restart.                                              |
| `assertFenced()` | Independently check supervisor state, every replica/launcher, open clients, worker and review/execution leases. Reject an unknown process or an active external attempt.                                                                                                          |
| `publish()`      | Publish the candidate's immutable runtime, relay, trusted SQLite base and companion settings. Compare the saved and desired settings for each target before replacing it atomically. Accept an already-published target when retrying. Preserve the original settings separately. |
| `verify()`       | Verify effective config and selected release, read the intended project through a restricted operator canary, verify the expected reviewer route and a fresh backend capture when enabled. Keep external dispatch off. This check must also work on the completed release.        |
| `resume()`       | Re-enable the verified clients and only the companions explicitly enabled for this installation. A partial resume failure must support fencing again.                                                                                                                             |

Run from the candidate checkout with private storage for the checkpoint. Keep the plan and both releases immutable until recovery is complete.

```powershell
node scripts/sqlite-cutover.mjs $PrivateSupervisorPlan $PrivateCheckpoint
```

The command obtains an exclusive operator lock and binds the database to this checkpoint. It checks for active claims and runs, takes a consistent SQLite backup, records its digest, migrates, checks integrity and foreign keys, publishes settings, selects the build, verifies it and finally reopens admission. The operator lock coordinates cutover processes. The supervisor fence blocks application clients. A supervisor that cannot enforce the fence requires an offline maintenance window.

On failure keep writers stopped. Read `state.json`, fix the failed prerequisite and rerun the same command. The journal records the last completed phase. The command rechecks the backup and repeats idempotent steps because an operation may have succeeded just before its acknowledgement was lost. After forced process termination, verify that the cutover and its children have exited and that the supervisor fence remains active before removing the empty `.cutover-lock` directory beside the database. Keep `.cutover-owner` and the checkpoint.

## Rollback decision

1. Fence and drain again. Preserve a fresh consistent copy of the upgraded database, the dispatch ledger, queued deliveries, the selector, configurations and external receiver acknowledgements.
2. Restore the recorded pre-upgrade backup **to a different private path**. Verify its digest, integrity and foreign keys. Exercise the previous immutable build there with external effects disabled.
3. Compare all post-checkpoint writes, including claim renewals, project events, receipts, reviews, jobs and external deliveries. Event sequence alone misses heartbeats. If anything changed or an acknowledgement is uncertain, keep the restored copy fenced. Prefer repairing forward on the preserved upgraded database, replaying only identical idempotent requests. Reconcile external acknowledgements by identity before enabling dispatch.
4. If zero subsequent writes and effects are established, publish the restored file path, original configuration, trusted baseline, previous selector and matching companions under the same fence. Verify those effective settings and read the restored state before resuming. The cutover command never overwrites a database with a backup.

## Reviewer and capture gates

For each project authorized for automatic external review, resolve the dispatcher relative to its immutable runtime and check the expected project explicitly. This checks local paths, project identity, the selected registered agent, verifier/admin access and the configured transport's credentials (Responses key presence or the native Codex client's ChatGPT login status). Run it under the watcher's operating-system account. The check opens neither a model request nor the dispatch ledger.

```powershell
$runtime = (Get-Content -Raw -LiteralPath $WatcherConfig | ConvertFrom-Json).runtime
$release = Split-Path (Split-Path $runtime -Parent) -Parent
node (Join-Path $release 'examples/review-dispatch.mjs') --config $WatcherConfig --project $ExpectedProjectId --check
node (Join-Path $release 'dist/cli.js') profile-capacity
```

Use that same dispatcher path for the actual watcher. A deliberately manual project can name a human or agent reviewer without a watcher or provider key. Keep old dispatch ledgers and inspect unfinished attempts before replacing a watcher. Verify the expected `bindingReviews` setting in the preflight output. Advisory approvals require separate sign-off. Enabling binding mode sends waiting advisory submissions through fresh independent review.

Run the capacity command with the exact backend environment. Exit 0 means the next recorder fits the shared quota and current free space. Exit 2 identifies disabled capture, a busy admission lock, insufficient space or quota exhaustion. A filesystem/manifest inspection failure also blocks the gate. The report separates file bytes, charged reservations, the next run and available disk bytes. Reserve additional headroom for all active writers, the database, backups and other applications on the volume.

To move an unlimited installation to a finite allowance, preflight a new private directory, stop unlimited writers or drain their current generation, and point **all** new backends at the same bounded directory. Keep the old directory intact. Verify a successful call and send result in a fresh backend's `run.json` and that its error/drop counters are zero. A healthy ticket response can still come from a backend whose recorder is unavailable. Monitor both generations while any old process is draining. Archive closed captures under your existing private retention policy. Verify the archived files before retiring a source copy. Repeatedly changing directories without including the retained archives in disk monitoring defeats an aggregate disk budget.
