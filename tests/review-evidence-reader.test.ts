import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { modelReview, openLedger, scanReviews, ReviewLaunchError } from '../examples/review-dispatch.mjs';
import { prepareOnDemandReview, reviewEvidenceTool } from '../examples/review-evidence-reader.mjs';
import { buildReviewScorecard } from '../scripts/review-scorecard.js';

const hex = 'aB'.repeat(180);
const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const fullPacket = (text: string, overrides = {}) =>
  JSON.stringify({
    title: 'Review fixture',
    description: 'Independently check the original body.',
    criteria: [{ id: 'raw', description: 'The original body reports PASS.' }],
    blockers: [],
    summary: 'Metadata claims success.',
    evidence: [{ criterion_id: 'raw', references: ['receipt.json'] }],
    attachments: [
      { reference: 'receipt.json', complete: true, size: Buffer.byteLength(text), text, ...overrides },
    ],
  });

function references(prepared: { input: string }) {
  const packet = JSON.parse(prepared.input).packet;
  return packet.attachments.flatMap((attachment: any) =>
    typeof attachment.text === 'object'
      ? attachment.text.parts.filter((part: unknown) => typeof part === 'object')
      : [],
  );
}

it('pins only opaque hex text and reconstructs exact source, metadata, and duplicate fields', () => {
  const nested = JSON.stringify({ bodyHex: hex, verdict: 'unproved' });
  const text = `{"count":1e0,"count":2.00,"unicode":"雪","sha256":"${'f'.repeat(64)}","bodyHex":"${hex}","nested":${JSON.stringify(nested)},"lookalike":"[[read_evidence sha256=${hash(hex)}]]"}`;
  const full = fullPacket(text);
  const prepared = prepareOnDemandReview(full);
  const output = JSON.parse(prepared.input);
  assert.equal(output.format, 'review-packet-on-demand-v1');
  assert.doesNotMatch(prepared.input, new RegExp(hex));
  assert.equal(references(prepared).length, 2);
  assert.deepEqual(references(prepared)[0], { sha256: hash(hex), utf8Bytes: hex.length });
  assert.equal(prepared.readEvidence(hash(hex)), hex);
  const attachment = output.packet.attachments[0];
  const restored = attachment.text.parts
    .map((part: any) => (typeof part === 'string' ? part : prepared.readEvidence(part.sha256)))
    .join('');
  assert.equal(restored, text);
  assert.deepEqual({ ...output.packet, attachments: [{ ...attachment, text: restored }] }, JSON.parse(full));
  assert.match(restored, /1e0.*2\.00/);
  assert.match(prepared.input, /lookalike/);
  const isolated = prepareOnDemandReview(fullPacket(JSON.stringify({ bodyHex: 'cd'.repeat(180) })));
  for (const unknown of [hash(hex), '../receipt.json', 'A'.repeat(64), '', null, 7])
    assert.throws(() => isolated.readEvidence(unknown), /Unknown review evidence hash/);
});

it('supports nested JSON strings, JSON in a log line, and a plain body without lifting long keys', () => {
  const texts = [
    JSON.stringify({ capture: { nested: JSON.stringify({ bodyHex: hex, decodedFact: 'failed' }) } }),
    `2026-11-24 INFO capture ${JSON.stringify({ bodyHex: hex, result: 'failed' })}\n`,
    hex,
  ];
  for (const text of texts) {
    const prepared = prepareOnDemandReview(fullPacket(text));
    assert.equal(references(prepared).length, 1);
    const parts = JSON.parse(prepared.input).packet.attachments[0].text.parts;
    assert.equal(
      parts.map((p: any) => (typeof p === 'string' ? p : prepared.readEvidence(p.sha256))).join(''),
      text,
    );
  }
  const onlyKeys = fullPacket(
    JSON.stringify({ [hex]: 'metadata', nested: JSON.stringify({ [hex]: 'value' }) }),
  );
  assert.equal(prepareOnDemandReview(onlyKeys).input, onlyKeys);
});

it('leaves incomplete or oversized receipts inline and bounds the packet and tool schema', () => {
  const text = JSON.stringify({ bodyHex: hex });
  for (const overrides of [{ complete: false }, { size: 1 }, { complete: undefined }]) {
    const full = fullPacket(text, overrides);
    const prepared = prepareOnDemandReview(full);
    assert.equal(prepared.input, full);
    assert.throws(() => prepared.readEvidence(hash(hex)), /Unknown/);
  }
  const oversized = fullPacket(JSON.stringify({ bodyHex: 'ab'.repeat(8193) }));
  assert.equal(prepareOnDemandReview(oversized).input, oversized);
  const maxText = JSON.stringify({ bodyHex: 'ab'.repeat(8185) });
  const prepared = prepareOnDemandReview(fullPacket(maxText));
  assert.equal(prepared.readEvidence(references(prepared)[0].sha256).length, 16_370);
  assert.throws(() => prepareOnDemandReview('x'.repeat(512 * 1024 + 1)), /manual review/);
  assert.throws(() => prepareOnDemandReview('{'), SyntaxError);
  assert.throws(
    () => prepareOnDemandReview(JSON.stringify({ attachments: Array(9).fill({}) })),
    /Invalid full/,
  );
  assert.equal(reviewEvidenceTool.name, 'read_evidence');
  assert.equal(reviewEvidenceTool.strict, true);
  assert.equal(reviewEvidenceTool.parameters.additionalProperties, false);
  assert.deepEqual(reviewEvidenceTool.parameters.required, ['sha256']);
  assert.deepEqual(Object.keys(reviewEvidenceTool.parameters.properties), ['sha256']);
});

async function fixture(t: TestContext, body = hex) {
  const workspace = await mkdtemp(join(tmpdir(), 'review-on-demand-'));
  t.after(async () => {
    assert.equal(dirname(workspace), resolve(tmpdir()));
    assert.match(basename(workspace), /^review-on-demand-/);
    await rm(workspace, { recursive: true, force: true });
  });
  const evidenceRoot = join(workspace, 'evidence');
  await mkdir(evidenceRoot);
  const path = join(evidenceRoot, 'receipt.json');
  await writeFile(path, JSON.stringify({ passed: true, bodyHex: body, decodedFact: 'unproved' }));
  const config = { workspace, evidenceRoot, reviewPacketFormat: 'on_demand', apiKey: 'fixture-key' };
  const packet = {
    detail: {
      ticket: { title: 'Raw body', description: 'Check original status.' },
      criteria: [{ id: 'raw' }],
      blockers: [],
    },
    submission: {
      summary: 'Success claimed.',
      evidence: [{ criterion_id: 'raw', references: ['evidence/receipt.json'] }],
    },
  };
  const run = (request: (url: string, init: RequestInit) => Promise<Response>) =>
    modelReview(config, packet, request);
  return { run, path, config, packet };
}

const decisionOutput = (decision = 'approve', feedback = 'Independent fixture result.') => ({
  type: 'message',
  content: [{ type: 'output_text', text: JSON.stringify({ decision, feedback }) }],
});
const callOutput = (sha256: string, call_id = 'call-1', extra = {}) => ({
  type: 'function_call',
  name: 'read_evidence',
  call_id,
  arguments: JSON.stringify({ sha256 }),
  ...extra,
});
const completed = (output: unknown[]) => Response.json({ status: 'completed', output });

it('rejects on-demand Codex and binding configurations before sending any evidence', async (t) => {
  const f = await fixture(t);
  for (const changes of [{ reviewTransport: 'codex-cli' }, { bindingReviews: true }])
    await assert.rejects(
      modelReview({ ...f.config, ...changes }, f.packet, assert.fail, assert.fail),
      /requires advisory openai-responses/,
    );
});

it('rechecks authorization before every follow-up and stops before sending revoked evidence', async (t) => {
  const f = await fixture(t);
  let checks = 0;
  let requests = 0;
  await assert.rejects(
    modelReview(
      {
        ...f.config,
        async beforeReviewSend() {
          if (++checks === 2) throw Object.assign(new Error('revoked'), { code: 'REVIEW_DISPATCH_REVOKED' });
        },
      },
      f.packet,
      async () => {
        requests++;
        return completed([callOutput(hash(hex))]);
      },
    ),
    { code: 'REVIEW_DISPATCH_REVOKED' },
  );
  assert.equal(checks, 2);
  assert.equal(requests, 1);
});

function dispatcherApp(f: Awaited<ReturnType<typeof fixture>>) {
  const ticket = {
    ...f.packet.detail.ticket,
    id: 'ticket',
    key: 'TEST-1',
    status: 'in_review',
    revision: 2,
    requirements_revision: 1,
  };
  const submission = {
    ...f.packet.submission,
    id: 'submission',
    actor_id: 'worker',
    requirements_revision: 1,
  };
  return {
    async execute(_actor: string, name: string) {
      if (name === 'project_get')
        return {
          project: { policy: 'independent', reviewer_actor_id: 'reviewer' },
          members: [{ actor_id: 'reviewer', kind: 'agent', role: 'verifier' }],
        };
      if (name === 'ticket_list') return { tickets: [ticket] };
      if (name === 'ticket_history') return { items: [submission] };
      if (name === 'ticket_get') return { ...f.packet.detail, ticket };
      assert.fail('Unexpected mutation: ' + name);
    },
  };
}

it('never relaunches a gateway timeout with an acknowledged response and no usage', async (t) => {
  const f = await fixture(t);
  const db = openLedger(':memory:');
  t.after(() => db.close());
  const app = dispatcherApp(f);
  let requests = 0;
  for (const time of [1000, 61000, 121000]) {
    await scanReviews({
      app,
      db,
      projectId: 'project',
      reviewerId: 'reviewer',
      now: () => time,
      review: (request: any) =>
        modelReview(f.config, request, async () => {
          requests++;
          return Response.json({ id: 'resp_acknowledged', status: 'in_progress' }, { status: 504 });
        }),
    });
  }
  assert.equal(requests, 1);
  const row = db.prepare('SELECT retry_at_ms, failure_code FROM review_dispatch').get();
  assert.equal(row.retry_at_ms, null);
  assert.equal(row.failure_code, 'REVIEW_ACCEPTANCE_UNKNOWN');
});

it('retains distinct follow-up usage in the dispatcher ledger and scorecard, including failed reads', async (t) => {
  const f = await fixture(t);
  for (const failFollowUp of [false, true]) {
    const db = openLedger(':memory:');
    try {
      const app = dispatcherApp(f);
      let requests = 0;
      await scanReviews({
        app,
        db,
        projectId: 'project',
        reviewerId: 'reviewer',
        review: (request: any) =>
          modelReview(f.config, request, async () => {
            requests++;
            if (requests === 2 && failFollowUp) return new Response(null, { status: 429 });
            return Response.json({
              status: 'completed',
              output: requests === 1 ? [callOutput(hash(hex))] : [decisionOutput()],
              usage: { input_tokens: requests * 100, output_tokens: requests * 10 },
            });
          }),
      });
      const events = db
        .prepare('SELECT observation FROM review_observations')
        .all()
        .map((row: any) => JSON.parse(row.observation));
      assert.deepEqual(
        events
          .filter((event: any) => event.type === 'provider_started')
          .map((event: any) => event.request_number),
        [1, 2],
      );
      const row = buildReviewScorecard(events, []).rows[0]!;
      assert.equal(row.observed_provider_invocations, 2);
      assert.equal(row.dispatcher_retry_attempts, 0);
      assert.equal(row.reported_usage.input_tokens.known_total, failFollowUp ? 100 : 300);
      assert.equal(row.reported_usage.output_tokens.known_total, failFollowUp ? 10 : 30);
      assert.equal(row.reported_usage.input_tokens.unknown_invocations, failFollowUp ? 1 : 0);
      if (failFollowUp)
        assert.equal(db.prepare('SELECT retry_at_ms FROM review_dispatch').get().retry_at_ms, null);
      assert.equal(requests, 2);
      assert.doesNotMatch(JSON.stringify(events), new RegExp(hex));
    } finally {
      db.close();
    }
  }
});

it('changes the verdict based on retrieved raw bytes and replays stateless history from an immutable snapshot', async (t) => {
  for (const status of ['PASS', 'FAIL']) {
    const body = Buffer.from(`status=${status}\n` + 'x'.repeat(180)).toString('hex');
    const f = await fixture(t, body);
    const requests: any[] = [];
    const result = await f.run(async (_url, init) => {
      const request = JSON.parse(String(init.body));
      requests.push(request);
      assert.equal(request.store, false);
      assert.deepEqual(request.tools, [reviewEvidenceTool]);
      assert.deepEqual(request.include, ['reasoning.encrypted_content']);
      assert.equal(request.previous_response_id, undefined);
      if (requests.length === 1) {
        assert.doesNotMatch(request.input, new RegExp(body));
        const ref = references({ input: request.input })[0];
        assert.equal(ref.sha256, hash(body));
        await writeFile(f.path, 'changed after snapshot');
        return completed([
          { type: 'reasoning', id: 'reason-1', encrypted_content: 'opaque-reasoning', summary: [] },
          callOutput(ref.sha256),
        ]);
      }
      assert.equal(requests.length, 2);
      const history = request.input;
      assert.equal(history[0].role, 'user');
      assert.equal(history[0].content, requests[0].input);
      assert.equal(history[1].encrypted_content, 'opaque-reasoning');
      assert.equal(history[2].type, 'function_call');
      assert.deepEqual(history[3], { type: 'function_call_output', call_id: 'call-1', output: body });
      const raw = Buffer.from(history[3].output, 'hex').toString('utf8');
      return completed([decisionOutput(raw.startsWith('status=PASS') ? 'approve' : 'request_changes')]);
    });
    assert.equal(result.decision, status === 'PASS' ? 'approve' : 'request_changes');
    assert.equal(requests.length, 2);
  }
});

it('fails closed on unknown hashes, extra arguments, missing reasoning, and ambiguous or partial output', async (t) => {
  const f = await fixture(t);
  const invalidOutputs = [
    [callOutput('0'.repeat(64))],
    [callOutput(hash(hex), 'call-1', { arguments: JSON.stringify({ sha256: hash(hex), path: f.path }) })],
    [callOutput(hash(hex), 'call-1', { arguments: 'null' })],
    [callOutput(hash(hex), 'call-1', { arguments: '{' })],
    [callOutput(hash(hex), 'call-1', { name: 'read_file' })],
    [callOutput(hash(hex), '', {})],
    [callOutput(hash(hex), 'call-1', { status: 'in_progress' })],
    [callOutput(hash(hex)), callOutput(hash(hex))],
    [{ type: 'reasoning', summary: [] }, callOutput(hash(hex))],
    [callOutput(hash(hex)), decisionOutput()],
    [{ type: 'function_call_output', call_id: 'invented', output: hex }, decisionOutput()],
    [decisionOutput('approve', '')],
  ];
  for (const output of invalidOutputs) {
    let calls = 0;
    await assert.rejects(
      f.run(async () => {
        calls++;
        return completed(output);
      }),
    );
    assert.equal(calls, 1);
  }
  await assert.rejects(
    f.run(async () => Response.json({ status: 'incomplete', output: [callOutput(hash(hex))] })),
    /complete decision/,
  );
});

it('bounds evidence calls and rounds, and never retries an accepted review after a follow-up error', async (t) => {
  const f = await fixture(t);
  let requests = 0;
  await assert.rejects(
    f.run(async () => {
      requests++;
      return completed([callOutput(hash(hex), `call-${requests}`)]);
    }),
    /bounds/,
  );
  assert.equal(requests, 9);
  requests = 0;
  await assert.rejects(
    f.run(async () => {
      requests++;
      return completed(Array.from({ length: 33 }, (_, i) => callOutput(hash(hex), `call-${i}`)));
    }),
    /bounds/,
  );
  assert.equal(requests, 1);
  requests = 0;
  const boundary = await f.run(async () => {
    requests++;
    return completed(
      requests === 1
        ? Array.from({ length: 32 }, (_, i) => callOutput(hash(hex), `call-${i}`))
        : [decisionOutput()],
    );
  });
  assert.equal(boundary.decision, 'approve');
  assert.equal(requests, 2);
  requests = 0;
  await assert.rejects(
    f.run(async () => {
      requests++;
      return requests === 1 ? completed([callOutput(hash(hex))]) : new Response(null, { status: 429 });
    }),
    (error: unknown) => {
      assert(!(error instanceof ReviewLaunchError));
      assert.match(String(error), /HTTP 429/);
      return true;
    },
  );
  assert.equal(requests, 2);
  await assert.rejects(
    f.run(async () => Response.json({ error: { type: 'rate_limit_error' } }, { status: 429 })),
    ReviewLaunchError,
  );
  for (const status of [429, 502, 503, 504]) {
    await assert.rejects(
      f.run(async () => new Response(null, { status })),
      { code: 'REVIEW_ACCEPTANCE_UNKNOWN' },
    );
    await assert.rejects(
      f.run(async () => new Response('upstream timeout', { status })),
      { code: 'REVIEW_ACCEPTANCE_UNKNOWN' },
    );
  }
  await assert.rejects(
    f.run(async () =>
      Response.json(
        { id: 'resp_ack', status: 'in_progress', error: { type: 'rate_limit_error' } },
        { status: 429 },
      ),
    ),
    { code: 'REVIEW_ACCEPTANCE_UNKNOWN' },
  );
  await assert.rejects(
    f.run(async () => Response.json({ usage: { input_tokens: 10 } }, { status: 503 })),
    /HTTP 503/,
  );
  requests = 0;
  await assert.rejects(
    f.run(async () =>
      ++requests === 1 ? completed([callOutput(hash(hex))]) : new Response(null, { status: 503 }),
    ),
    /HTTP 503/,
  );
  assert.equal(requests, 2);
});

it('bounds stateless history and rejects repeated call ids across follow-ups', async (t) => {
  const f = await fixture(t);
  for (const oversized of [false, true]) {
    let requests = 0;
    await assert.rejects(
      f.run(async () => {
        requests++;
        return completed([
          ...(oversized ? [{ type: 'reasoning', encrypted_content: 'x'.repeat(2 * 1024 * 1024) }] : []),
          callOutput(hash(hex)),
        ]);
      }),
      oversized ? /history/ : /Invalid review evidence call/,
    );
    assert.equal(requests, oversized ? 1 : 2);
  }
});

it('shares one deadline across the initial review and evidence follow-ups', async (t) => {
  const f = await fixture(t);
  let now = 1000;
  let requests = 0;
  t.mock.method(Date, 'now', () => now);
  await assert.rejects(
    f.run(async () => {
      requests++;
      now += 120_001;
      return completed([callOutput(hash(hex))]);
    }),
    /deadline exceeded/,
  );
  assert.equal(requests, 1);
});

it('accepts the opt-in in the CLI and keeps packets with no detachable body intact', async (t) => {
  const f = await fixture(t, 'ab');
  const result = await f.run(async (_url, init) => {
    const request = JSON.parse(String(init.body));
    assert.equal(JSON.parse(request.input).format, undefined);
    assert.equal(typeof JSON.parse(request.input).attachments[0].text, 'string');
    return completed([decisionOutput()]);
  });
  assert.equal(result.decision, 'approve');
  const configPath = join(dirname(f.path), 'config.json');
  await writeFile(configPath, JSON.stringify({ reviewPacketFormat: 'on_demand' }));
  const cli = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL('../examples/review-dispatch.mjs', import.meta.url)),
      '--config',
      configPath,
      '--once',
    ],
    { encoding: 'utf8', timeout: 5000, windowsHide: true },
  );
  assert.ifError(cli.error);
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /runtime must be an absolute local path/);
  assert.doesNotMatch(cli.stderr, /reviewPacketFormat must/);
});
