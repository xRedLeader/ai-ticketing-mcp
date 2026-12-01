import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createSqliteAdapters } from '../src/adapters/sqlite.js';
import { createApplication } from '../src/application.js';
import { createMcpServer } from '../src/mcp.js';
import { createTimingRecorder, TimingRecorder } from '../src/server-timing.js';
import { timingPercentiles } from '../src/profile-rollup.js';
import { fixture } from '../src/testing/contracts.js';

const lanes = 6;
const warmup = 4;
const rounds = 32;
type TrialMode = 'off' | 'on' | 'stress';
type Fixture = { project: string; actor: string; ids: string[] };

async function trial(root: string, mode: TrialMode, { project, actor, ids }: Fixture) {
  const source = join(root, 'seed.sqlite');
  const dir = await mkdtemp(join(root, 'trial-'));
  const file = join(dir, 'work.sqlite');
  await copyFile(source, file);
  const adapters = createSqliteAdapters(file);
  const app = createApplication(adapters);
  let stressBytes = 0;
  const timing =
    mode === 'on'
      ? await createTimingRecorder(dir)
      : mode === 'stress'
        ? new TimingRecorder(async (body) => {
            await delay(75);
            stressBytes += Buffer.byteLength(body);
          }, 8)
        : undefined;
  const clients: Client[] = [];
  try {
    for (let lane = 0; lane < lanes; lane++) {
      const [clientWire, serverWire] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'timing-benchmark', version: '1.0.0' });
      const server = createMcpServer(app, {
        actorId: actor,
        scopes: new Set(['ticketing:read', 'ticketing:write']),
      });
      await server.connect(timing?.wrapTransport(serverWire, 'stdio', 'worker') ?? serverWire);
      await client.connect(clientWire);
      clients.push(client);
    }
    const samples = {
      ticket_context: [] as number[],
      work_claim: [] as number[],
      tools_list: [] as number[],
    };
    const measure = async <T>(key: keyof typeof samples, round: number, fn: () => Promise<T>) => {
      const started = performance.now();
      const value = await fn();
      if (round >= warmup) samples[key].push(performance.now() - started);
      return value;
    };
    let cpu = process.cpuUsage();
    let peakRss = process.memoryUsage.rss();
    let start = performance.now();
    let checksum = 0;
    for (let round = 0; round < warmup + rounds; round++) {
      if (round === warmup) {
        cpu = process.cpuUsage();
        start = performance.now();
        peakRss = process.memoryUsage.rss();
      }
      let entered!: () => void;
      const ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const hold = adapters.storage.transaction(project, async () => {
        entered();
        await delay(3);
      });
      await ready;
      await Promise.all([
        hold,
        ...clients.flatMap((client, lane) => {
          const ticket_id = ids[round * lanes + lane]!;
          const args = { project_id: project, ticket_id };
          const invoke = async (name: 'ticket_context' | 'work_claim', extra = {}) => {
            const response = await measure(name, round, () =>
              client.callTool({ name, arguments: { ...args, ...extra } }),
            );
            assert.equal(response.structuredContent?.ok, true);
            const { data } = response.structuredContent as {
              data: { ticket: { id: string }; claim?: { token: string } };
            };
            assert.equal(data.ticket.id, ticket_id);
            if (name === 'work_claim') {
              assert.equal((await adapters.storage.get('claims', ticket_id))?.token, data.claim?.token);
              checksum++;
            }
          };
          return [
            invoke('ticket_context'),
            invoke('work_claim', { idempotency_key: randomUUID() }),
            measure('tools_list', round, () => client.listTools()).then((result) =>
              assert.ok(result.tools.length),
            ),
          ];
        }),
      ]);
      if (round >= warmup) peakRss = Math.max(peakRss, process.memoryUsage.rss());
    }
    const elapsedMs = performance.now() - start;
    const use = process.cpuUsage(cpu);
    await Promise.all(clients.map((client) => client.close()));
    await timing?.close();
    const counts = timing?.metrics;
    const rows =
      mode === 'on'
        ? (
            await readFile(
              join(
                dir,
                (await readdir(dir)).find((n) => n.startsWith('timing-'))!,
              ),
              'utf8',
            )
          )
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line))
        : [];
    const elapsed = Object.fromEntries(Object.entries(samples).map(([k, v]) => [k, timingPercentiles(v)]));
    const phases = Object.fromEntries(
      ['lock_ms', 'storage_ms', 'storage_queries', 'context_ms', 'serialization_ms'].map((phase) => [
        phase,
        timingPercentiles(
          rows.filter((r) => r.type === 'timing' && typeof r[phase] === 'number').map((r) => r[phase]),
        ),
      ]),
    );
    if (mode === 'on') {
      assert.ok(rows.some((r) => r.operation === 'tools/list'));
      assert.ok(
        rows.some((r) => r.operation === 'ticket_context' && r.storage_queries > 0 && r.context_ms > 0),
      );
      assert.ok(rows.some((r) => r.operation === 'work_claim' && r.lock_ms > 0 && r.serialization_ms > 0));
      assert.equal(counts?.timing_writer_failures, 0);
    }
    if (mode === 'stress') {
      assert.ok(stressBytes > 0 && counts!.timing_dropped > 0 && counts!.timing_peak_pending <= 8);
    }
    assert.equal(checksum, lanes * (rounds + warmup));
    return {
      mode,
      elapsed_ms: elapsedMs,
      elapsed_by_operation_ms: elapsed,
      phase_samples: phases,
      cpu_ms: (use.user + use.system) / 1000,
      observed_peak_rss_bytes: peakRss,
      calls_per_second: (1000 * rounds * lanes * 3) / elapsedMs,
      timing: counts ?? null,
    };
  } finally {
    await Promise.allSettled(clients.map((client) => client.close()));
    await timing?.close();
    await adapters.search.close();
    await adapters.storage.close();
  }
}

async function main() {
  const [output, ...params] = process.argv.slice(2);
  assert.ok(output, 'Supply a new output path.');
  if (output === '--trial') {
    const [root, mode] = params;
    assert.ok(root && (mode === 'off' || mode === 'on' || mode === 'stress'));
    const fixture = JSON.parse(await readFile(join(root, 'seed.json'), 'utf8'));
    process.stdout.write(JSON.stringify(await trial(root, mode, fixture)));
    return;
  }
  const root = await mkdtemp(join(tmpdir(), 'mcp-timing-'));
  const source = join(root, 'seed.sqlite');
  const seed = createSqliteAdapters(source);
  let project: string;
  let actor: string;
  let ids: string[];
  try {
    try {
      await seed.storage.migrate();
      const f = await fixture(seed);
      project = f.project.id;
      actor = f.worker.id;
      ids = [];
      for (let n = 0; n < (warmup + rounds) * lanes; n++) {
        ids.push(
          (await f.ticket({ description: 'Atomic work. Preserve evidence and context. '.repeat(16) })).id,
        );
      }
    } finally {
      await seed.search.close();
      await seed.storage.close();
    }
    await writeFile(join(root, 'seed.json'), JSON.stringify({ project, actor, ids }));
    const trials = [];
    for (const mode of ['off', 'on', 'on', 'off', 'stress'] as const) {
      const child = spawnSync(
        process.execPath,
        [...process.execArgv, fileURLToPath(import.meta.url), '--trial', root, mode],
        { encoding: 'utf8', windowsHide: true },
      );
      assert.equal(child.status, 0, child.stderr || String(child.error));
      trials.push(JSON.parse(child.stdout));
    }
    await writeFile(
      output,
      JSON.stringify(
        {
          v: 1,
          node: process.version,
          lanes,
          rounds,
          warmup,
          transport:
            'In-memory MCP client and server with SQLite. Each trial starts a fresh process. RSS sampled after each round.',
          workload:
            'Same seeded snapshot and request mix per trial. Schedules contending claims behind a held write lock.',
          trials,
        },
        null,
        2,
      ) + '\n',
      { flag: 'wx', mode: 0o600 },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
await main();
