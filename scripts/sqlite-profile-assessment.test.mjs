import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createSqliteAdapters } from '../dist/adapters/sqlite.js';
import { PostgresSearch, PostgresStorage } from '../dist/adapters/postgres.js';
import { DomainError } from '../dist/contracts.js';
import { createHttpServer } from '../dist/http.js';
import { analyzeProfile } from '../dist/profile-report.js';
import { rollupProfiles } from '../dist/profile-rollup.js';
import { createProfileRecorder } from '../dist/profiling.js';
import { fixture } from '../dist/testing/contracts.js';
import { countReferenceTokens } from '../dist/tokens.js';
import { measureCatalog } from './profile-catalog-transport.mjs';

// Use only to replay this probe against the release before these features shipped.
const legacy = process.env.PROFILE_ASSESSMENT_LEGACY === '1';

// Opt-in assessment. Each run keeps its own synthetic database and captures for inspection.
async function serve(f, directory, work) {
  const profiler = await createProfileRecorder({ directory, build: process.env.PROFILE_ASSESSMENT_BUILD });
  const bearer = 'Bearer ' + randomUUID();
  const server = createHttpServer(f.app, {
    publicUrl: 'http://127.0.0.1',
    issuer: 'http://127.0.0.1',
    profiler,
    authenticate: async (authorization) => {
      if (authorization !== bearer) throw new DomainError('UNAUTHENTICATED', 'Missing test identity.');
      return { actorId: f.worker.id, scopes: new Set(['ticketing:read', 'ticketing:write']) };
    },
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = new URL('/mcp', 'http://127.0.0.1:' + server.address().port);
    assert.equal((await fetch(new URL('/readyz', url))).status, 200);
    const connect = async (use) => {
      const client = new Client({ name: 'sqlite-profile-assessment', version: '1' });
      try {
        await client.connect(
          new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: bearer } } }),
        );
        await use(client);
      } finally {
        await client.close();
      }
    };
    await work({ connect, url, bearer, profiler });
  } finally {
    if (server.listening) {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    }
    await profiler.close();
  }
  return profiler.runDirectory;
}

async function call(client, name, args, expectedError) {
  const result = await client.callTool({ name, arguments: args });
  const envelope = result.structuredContent;
  assert.equal(envelope?.ok, !expectedError, name + ': ' + JSON.stringify(envelope?.error));
  assert.equal(envelope.error?.code, expectedError);
  assert.equal(result.content.length, 1);
  assert.deepEqual(JSON.parse(result.content[0].text), envelope);
  return { data: envelope.data, error: envelope.error, tokens: countReferenceTokens(result.content[0].text) };
}

test('assess production profiling findings on the compiled MCP', async (t) => {
  const local = resolve('.local');
  await mkdir(local, { recursive: true });
  const root = await mkdtemp(join(local, 'sqlite-profile-assessment-'));
  t.diagnostic('Isolated deployment and measurements: ' + root);
  const pgUrl = process.env.PROFILE_ASSESSMENT_POSTGRES_URL;
  if (pgUrl)
    assert.equal(
      new URL(pgUrl).pathname,
      '/ticketing_profile_canary',
      'Use a fresh dedicated canary database.',
    );
  const storage = pgUrl ? new PostgresStorage(pgUrl) : undefined;
  const adapters = storage
    ? { storage, search: new PostgresSearch(storage.pool) }
    : createSqliteAdapters(join(root, 'ticketing.sqlite'));
  const measurements = {};
  try {
    if (storage)
      assert.equal(
        (await storage.pool.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'"))
          .rows[0].n,
        0,
        'Refusing a nonempty database',
      );
    await adapters.storage.migrate();
    const f = await fixture(adapters);
    const project = { project_id: f.project.id };
    const receipts = [];
    // Put ready tickets on both sides of the broad page boundary.
    for (const batchSize of [5, 50, 50]) {
      const base = receipts.length;
      const tickets = Array.from({ length: batchSize }, (_, i) => ({
        title: 'Fixture ticket ' + (base + i),
        description: 'Record the measured outcome.',
        criteria: ['The measurement is recorded.'],
        status: (base + i) % 9 === 0 ? 'ready' : 'backlog',
      }));
      f.clock.now = new Date(f.clock.now.getTime() + 1000);
      const created = await f.call(f.worker.id, 'tickets_create', { tickets });
      receipts.push(...created.tickets);
    }
    const readyIds = receipts.filter((row) => row.status === 'ready').map((row) => row.id);
    assert.equal(readyIds.length, 12);
    const ticket = { ...project, ticket_id: readyIds[0] };

    await t.test('compare rollup coverage with and without a transport error', async () => {
      const trials = {};
      for (const mode of ['clean', 'transport-error']) {
        const directory = join(root, mode);
        const checkpoint = join(directory, 'checkpoint.sqlite');
        let live;
        const run = await serve(f, directory, async ({ connect, url, bearer, profiler }) => {
          await connect(async (client) => {
            const read = () => call(client, 'ticket_get', ticket);
            const before = await read();
            if (mode === 'transport-error') {
              // A valid read with an unsupported response format exercises the SDK error callback.
              const rejected = await fetch(url, {
                method: 'POST',
                headers: {
                  authorization: bearer,
                  'content-type': 'application/json',
                  accept: 'application/json',
                },
                body: JSON.stringify({ jsonrpc: '2.0', id: 900, method: 'tools/list' }),
              });
              assert.equal(rejected.status, 406);
              await rejected.arrayBuffer();
            }
            assert.deepEqual(await read(), before);
            assert.equal(before.data.ticket.id, ticket.ticket_id);
          });
          // The offline reader promises only records committed in the published manifest.
          const written = profiler.metrics.profile_records_seen;
          const until = Date.now() + 5_000;
          for (;;) {
            const published = JSON.parse(await readFile(join(profiler.runDirectory, 'run.json'), 'utf8'));
            if (published.counters.profile_records_written === written) break;
            assert.ok(Date.now() < until, 'Capture writer did not publish the fixture requests');
            await delay(10);
          }
          live = await rollupProfiles(directory, checkpoint);
        });
        const report = await analyzeProfile(run);
        const manifest = JSON.parse(await readFile(join(run, 'run.json'), 'utf8'));
        const rollup = await rollupProfiles(directory, checkpoint);
        assert.equal(report.run.missing_sequences, 0);
        assert.equal(report.run.duplicate_sequences, 0);
        assert.equal(report.run.malformed_records, 0);
        assert.equal(report.run.counters.profile_records_dropped, 0);
        assert.equal(report.run.counters.profile_records_evicted, 0);
        const reads = report.calls.filter((c) => c.operation === 'ticket_get');
        assert.equal(reads.length, 2);
        assert.ok(
          reads.every(
            (c) =>
              c.status === 'matched' &&
              c.response_send_status === 'sent' &&
              !c.protocol_error &&
              !c.tool_error,
          ),
        );
        const countReads = (result) =>
          result.groups.filter((g) => g.operation === 'ticket_get').reduce((sum, g) => sum + g.matched, 0);
        const counted = countReads(rollup);
        const diagnostics = (result) =>
          result.diagnostics?.groups
            .filter((g) => g.operation === 'ticket_get')
            .reduce((sum, g) => sum + g.verified_matched_sent_pairs, 0) ?? 0;
        if (mode === 'clean') {
          assert.equal(report.complete, true);
          assert.equal(counted, 2);
        } else if (counted !== reads.length) {
          assert.deepEqual(manifest.error_codes, ['TRANSPORT_ERROR']);
          assert.equal(rollup.runs.error, 1);
          assert.equal(counted, 0, 'The two clean reads were in the same excluded capture.');
        }
        trials[mode] = {
          http_reads_delivered: reads.length,
          live_rollup_reads_counted: countReads(live),
          rollup_reads_counted: counted,
          omitted_after_close: reads.length - counted,
          live_verified_diagnostic_reads: diagnostics(live),
          closed_verified_diagnostic_reads: diagnostics(rollup),
          manifest_status: manifest.status,
          error_codes: manifest.error_codes ?? [],
        };
        if (!legacy) {
          assert.equal(diagnostics(live), 2);
          assert.equal(diagnostics(rollup), mode === 'clean' ? 0 : 2);
        }
      }
      measurements.rollup = trials;
    });

    await t.test('measure discovery for three identical reads across new and reused clients', async () => {
      const trials = {};
      let expectedCatalog, expectedRead;
      for (const mode of ['reconnected', 'reused', 'known_tool_reconnect']) {
        const run = await serve(f, join(root, mode), async ({ connect }) => {
          const session = async (client, reads) => {
            if (mode !== 'known_tool_reconnect') {
              const catalog = await client.listTools();
              assert.ok(catalog.tools.some((tool) => tool.name === 'ticket_get'));
              expectedCatalog ??= catalog;
              assert.deepEqual(catalog, expectedCatalog);
            }
            for (let i = 0; i < reads; i++) {
              const read = await call(client, 'ticket_get', ticket);
              expectedRead ??= read;
              assert.deepEqual(read, expectedRead);
            }
          };
          if (mode === 'reused') await connect((client) => session(client, 3));
          else for (let i = 0; i < 3; i++) await connect((client) => session(client, 1));
        });
        const report = await analyzeProfile(run);
        assert.equal(report.complete, true);
        assert.equal(report.calls.filter((c) => c.operation === 'ticket_get').length, 3);
        const discovery = report.operations.find((op) => op.method === 'tools/list');
        trials[mode] = {
          initializations: report.calls.filter((c) => c.method === 'initialize').length,
          catalogs: discovery?.matched ?? 0,
          rpc_bytes: discovery?.serialized_rpc_responses.bytes ?? 0,
          projected_tokens: discovery?.input_catalog_projection.reference_tokens ?? 0,
        };
      }
      assert.ok(trials.reconnected.catalogs > trials.reused.catalogs);
      assert.ok(trials.reconnected.projected_tokens > trials.reused.projected_tokens);
      measurements.discovery = trials;
    });

    const workflows = await serve(f, join(root, 'workflows'), async ({ connect, url, bearer }) =>
      connect(async (client) => {
        measurements.discovery.transfer = await measureCatalog(url, bearer);
        if (!legacy)
          assert.ok(
            measurements.discovery.transfer.negotiated_bytes < measurements.discovery.transfer.identity_bytes,
          );
        await t.test('a retained context shrinks the repeat and invalidates after an edit', async () => {
          const read = (extra = {}) => call(client, 'ticket_context', { ...ticket, ...extra });
          const first = await read();
          assert.equal(first.data.ticket.id, ticket.ticket_id);
          assert.equal(first.data.criteria[0].text, 'The measurement is recorded.');
          assert.deepEqual(await read(), first);
          const packet = legacy
            ? null
            : (await import('ai-ticketing-mcp/client')).createContextManifest(client);
          const retainedRead = async () => {
            if (packet) {
              const result = await packet.context(ticket, 'execution');
              assert.ok(result.complete);
              return result.context;
            }
            const result = await client.callTool({
              name: 'ticket_context',
              arguments: ticket,
              _meta: { 'ticketing/context-manifest': true },
            });
            assert.equal(result.structuredContent.ok, true);
            return result.structuredContent.data;
          };
          const held = await retainedRead();
          assert.deepEqual(await retainedRead(), held);
          assert.equal(held.ticket.id, first.data.ticket.id);
          const condition = { if_none_match: first.data.fingerprint };
          const warm = await read(condition);
          assert.equal(warm.data.not_modified, true);
          assert.equal(warm.data.fingerprint, first.data.fingerprint);
          assert.ok(warm.tokens < first.tokens);
          await call(client, 'profile_tool', {
            name: 'planner.ticket_update',
            args: {
              ...ticket,
              expected_revision: first.data.ticket.revision,
              idempotency_key: randomUUID(),
              title: 'Updated measurement',
            },
          });
          const refreshed = await read(condition);
          assert.equal(refreshed.data.not_modified, false);
          assert.equal(refreshed.data.ticket.title, 'Updated measurement');
          assert.notEqual(refreshed.data.fingerprint, first.data.fingerprint);
          assert.deepEqual(refreshed, await read());
          assert.equal((await retainedRead()).ticket.title, refreshed.data.ticket.title);
          measurements.context = {
            full_result_tokens: first.tokens,
            unchanged_result_tokens: warm.tokens,
            changed_read_returned_full_view: true,
          };
        });

        await t.test('broad and filtered pagination find every ready ticket', async () => {
          const list = (args) => call(client, 'ticket_list', { ...project, ...args });
          const broad = await list({ limit: 100 });
          const tail = await list({ limit: 100, offset: 100 });
          const narrow = await list({ status: 'ready' });
          const narrowTail = await list({ status: 'ready', offset: 10 });
          assert.deepEqual(
            [broad, tail, narrow, narrowTail].map((r) => r.data.tickets.length),
            [100, 5, 10, 2],
          );
          const all = [...broad.data.tickets, ...tail.data.tickets];
          assert.ok(tail.data.tickets.some((r) => r.status === 'ready'));
          assert.deepEqual(all.map((r) => r.id).sort(), receipts.map((r) => r.id).sort());
          const desired = all.filter((r) => r.status === 'ready');
          assert.deepEqual(desired, [...narrow.data.tickets, ...narrowTail.data.tickets]);
          assert.deepEqual(desired.map((r) => r.id).sort(), [...readyIds].sort());
          assert.ok(narrow.tokens + narrowTail.tokens < broad.tokens + tail.tokens);
          const queueOptions = { status: 'ready', ...(legacy ? {} : { view: 'queue' }) };
          const queue = [await list(queueOptions), await list({ ...queueOptions, offset: 10 })];
          const identity = ({ id, key, status, revision, requirements_revision }) => ({
            id,
            key,
            status,
            revision,
            requirements_revision,
          });
          const queueRows = queue.flatMap((page) => page.data.tickets);
          assert.deepEqual(queueRows.map(identity), desired.map(identity));
          if (!legacy) assert.deepEqual(queueRows, desired.map(identity));
          measurements.list = {
            matching_tickets: desired.length,
            broad_rows: all.length,
            broad_result_tokens: broad.tokens + tail.tokens,
            filtered_result_tokens: narrow.tokens + narrowTail.tokens,
            shipped_queue_result_tokens: queue.reduce((sum, page) => sum + page.tokens, 0),
          };
        });

        await t.test(
          'check expiry, timely renewal and recovery through the same MCP operations',
          async (leaseTest) => {
            const mutate = (name, args, code) =>
              call(client, name, { ...project, ...args, idempotency_key: randomUUID() }, code);
            const claim = async (id) => (await mutate('work_claim', { ticket_id: id })).data;
            const skipped = await claim(readyIds[1]);
            const kept = await claim(readyIds[2]);
            const handle = (c) => ({ ticket_id: c.claim.ticket_id, claim_token: c.claim.token });
            const submission = (c, revision) => ({
              ...handle(c),
              expected_revision: revision,
              summary: 'Measured.',
              evidence: [
                {
                  criterion_id: c.context.criteria[0].id,
                  result: 'pass',
                  summary: 'Measurement recorded.',
                  references: ['fixture:measurement'],
                },
              ],
            });
            const expiry = Date.parse(skipped.claim.expires_at);
            assert.equal(Date.parse(kept.claim.expires_at), expiry);
            f.clock.now = new Date(expiry - 60_000);
            const renewal = await mutate('work_heartbeat', handle(kept));
            f.clock.now = new Date(expiry + 1);
            assert.ok(Date.parse(renewal.data.expires_at) > f.clock.now.getTime());
            await mutate('work_heartbeat', handle(skipped), 'CLAIM_EXPIRED');
            await mutate(
              'ticket_checkpoint',
              { ...handle(skipped), progress: 'Expired attempt.' },
              'CLAIM_EXPIRED',
            );
            const refusal = await mutate(
              'ticket_submit',
              submission(skipped, skipped.ticket.revision),
              'CLAIM_EXPIRED',
            );
            const state = (await call(client, 'ticket_get', { ...project, ticket_id: skipped.ticket.id }))
              .data;
            assert.equal(state.ticket.revision, skipped.ticket.revision);
            assert.equal(state.ticket.status, 'in_progress');
            const checkpoint = await mutate('ticket_checkpoint', { ...handle(kept), progress: 'Measured.' });
            const successful = await mutate(
              'ticket_submit',
              submission(kept, checkpoint.data.ticket.revision),
            );
            assert.equal(successful.data.ticket.status, 'in_review');
            const recovered = await claim(skipped.ticket.id);
            assert.notEqual(recovered.claim.token, skipped.claim.token);
            assert.equal(
              (await mutate('ticket_submit', submission(recovered, recovered.ticket.revision))).data.ticket
                .status,
              'in_review',
            );
            // Resume maintenance with 30 seconds left. Advance only the fixture clock and timers.
            const almostExpired = await claim(readyIds[3]);
            const originalDeadline = Date.parse(almostExpired.claim.expires_at);
            const start = originalDeadline - 30_000;
            f.clock.now = new Date(start);
            const { startClaimMaintenance } = legacy
              ? await import(pathToFileURL(resolve(process.env.PROFILE_ASSESSMENT_LEGACY_CLIENT_FILE)).href)
              : await import('ai-ticketing-mcp/client');
            let renewalCall;
            const endpoint = {
              callTool(...args) {
                const response = client.callTool(...args);
                if (args[0].name === 'work_heartbeat') renewalCall = response;
                return response;
              },
            };
            leaseTest.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
            const stop = startClaimMaintenance(endpoint, almostExpired.claim);
            let renewedBeforeExpiry = false;
            try {
              f.clock.now = new Date(start + 15_001);
              leaseTest.mock.timers.tick(15_001);
              if (renewalCall) {
                const reply = (await renewalCall).structuredContent;
                renewedBeforeExpiry = reply.ok && Date.parse(reply.data.expires_at) > originalDeadline;
              }
            } finally {
              stop();
              leaseTest.mock.timers.reset();
            }
            assert.equal(renewedBeforeExpiry, !legacy);
            const recovery = refusal.error.details.recovery;
            if (!legacy)
              assert.deepEqual(
                [recovery.read, recovery.reclaim, recovery.compare],
                ['ticket_context', 'work_claim', 'requirements_revision'],
              );
            measurements.leases = {
              recovery: recovery ?? null,
              resumed_with_30s_remaining_renewed_before_expiry: renewedBeforeExpiry,
              expired_heartbeat_checkpoint_submit_rejected: true,
              renewed_submission: 'in_review',
              reclaimed_submission: 'in_review',
            };
          },
        );
      }),
    );
    const retainedResponses = [];
    await analyzeProfile(workflows, {
      observe(_call, request, response) {
        if (
          request?.params?._meta?.['ticketing/context-manifest'] &&
          request.params.name === 'ticket_context'
        ) {
          const result = response.result;
          retainedResponses.push({
            not_modified: result.structuredContent.data.not_modified,
            tokens: countReferenceTokens(result.content[0].text),
          });
        }
      },
    });
    assert.deepEqual(
      retainedResponses.map((r) => r.not_modified),
      [false, !legacy, false],
    );
    measurements.context.client_repeat_result_tokens = retainedResponses[1].tokens;
    assert.equal(
      Object.keys(measurements).length,
      5,
      'Only publish a measurement file when every comparison passed.',
    );
    measurements.provenance = {
      release: process.env.PROFILE_ASSESSMENT_BUILD ?? null,
      backend: pgUrl ? 'postgres' : 'sqlite',
      node: process.version,
      sdk: JSON.parse(
        await readFile(
          new URL('../package.json', import.meta.resolve('@modelcontextprotocol/client')),
          'utf8',
        ),
      ).version,
      harness_sha256: createHash('sha256')
        .update(await readFile(new URL(import.meta.url)))
        .digest('hex'),
      client_mode: legacy ? 'baseline' : 'candidate',
    };
    await writeFile(join(root, 'measurements.json'), JSON.stringify(measurements, null, 2) + '\n', {
      flag: 'wx',
    });
  } finally {
    await adapters.search.close();
    await adapters.storage.close();
  }
});
