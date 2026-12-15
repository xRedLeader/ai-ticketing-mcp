import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { checkCodex, codexReview, ReviewLaunchError, runCodex } from '../examples/codex-review.mjs';
import { modelReview, openLedger, scanReviews } from '../examples/review-dispatch.mjs';

const config = { codexPath: process.execPath, reviewModel: 'fixture-model', reviewTransport: 'codex-cli' };
const verdict = { decision: 'approve', feedback: 'fixture covered' };
const message = { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(verdict) } };
const start = { type: 'turn.started' };
const end = { type: 'turn.completed' };

// Codex 0.172.0 exec --json, local Responses fixture with two commentary messages and a final_answer.
// The CLI omitted all three phases. The text, usage and thread are synthetic.
const progressStream = new URL('./fixtures/codex-review-progress.jsonl', import.meta.url);

it('selects the single terminal structured call in a native phase-less Codex stream', async () => {
  const stdout = await readFile(progressStream, 'utf8');
  const observations: any[] = [];
  const result = await codexReview(
    {
      ...config,
      bindingReviews: true,
      observeReview: (type: string, data: unknown) => observations.push({ type, data }),
    },
    'review',
    'private input',
    async () => ({ stdout }),
  );
  assert.deepEqual(result, { decision: 'request_changes', feedback: 'Missing receipt.' });
  assert.deepEqual(
    observations.map((row) => row.type),
    ['provider_started', 'provider_usage'],
  );
  assert.equal(observations[1].data.usage.input_tokens, 44);
  assert.deepEqual(observations[1].data.codex_validation, {
    messages: 3,
    phases: { missing: 3, null: 0, commentary: 0, final_answer: 0, other: 0 },
    outcome: 'accepted',
  });
  assert.doesNotMatch(JSON.stringify(observations), /private input|receipt|observations|thread_id|item_1/);
});

it('distinguishes progress from ambiguous or incomplete decisions and only observes fixed categories', async () => {
  const msg = (text: unknown, phase?: unknown) => ({
    type: 'item.completed',
    item: { type: 'agent_message', text, phase },
  });
  const progress = msg('Checking private-sentinel.');
  const commentary = msg('Checking private-sentinel.', 'commentary');
  const final = msg(JSON.stringify(verdict), 'final_answer');
  const conflict = JSON.stringify({ decision: 'request_changes', feedback: 'private-sentinel' });
  const run = async (events: unknown[], outcome: string, code?: string) => {
    const observations: any[] = [];
    const review = codexReview(
      { ...config, observeReview: (_type: string, data: unknown) => observations.push(data) },
      'review',
      'private-sentinel',
      async () => ({ stdout: events.map((event) => JSON.stringify(event)).join('\n') }),
    );
    if (code) await assert.rejects(review, { code });
    else assert.deepEqual(await review, verdict);
    assert.doesNotMatch(JSON.stringify(observations), /private-sentinel|fixture covered/);
    const diagnostic = observations[1].codex_validation;
    assert.equal(diagnostic.outcome, outcome);
    return diagnostic.phases;
  };
  assert.deepEqual(await run([start, commentary, progress, final, end], 'accepted'), {
    missing: 1,
    null: 0,
    commentary: 1,
    final_answer: 1,
    other: 0,
  });
  await run([start, progress, msg(message.item.text, null), end], 'accepted');
  const count = 'CODEX_MESSAGE_COUNT';
  await run([start, commentary, end], 'no_final', count);
  await run([start, final, final, end], 'multiple_finals', count);
  await run([start, final, commentary, end], 'nonterminal_final', count);
  await run([start, msg(null), final, end], 'invalid_message', count);
  assert.equal(
    (await run([start, msg('Checking.', 'private-sentinel'), final, end], 'unknown_phase', count)).other,
    1,
  );
  for (const prior of [
    message,
    msg(conflict),
    msg(conflict, 'commentary'),
    msg('Result: ' + conflict),
    msg('{"decision":"approve"'),
    msg('I request changes.'),
    msg('ticket_review'),
  ])
    await run([start, prior, final, end], 'ambiguous_progress', count);
  await run([start, progress, final], 'incomplete_turn', 'CODEX_TURN_SEQUENCE');
  const partial = { type: 'item.started', item: { type: 'agent_message', id: 'item_2' } };
  await run([start, partial, final, end], 'incomplete_turn', 'CODEX_TURN_SEQUENCE');
  await run([start, final, partial, end], 'incomplete_turn', 'CODEX_TURN_SEQUENCE');
  await run([start, partial, { ...final, item: { ...final.item, id: 'item_2' } }, end], 'accepted');
  await run(
    [start, message, { type: 'item.completed', item: { type: 'reasoning' } }, end],
    'nonterminal_final',
    count,
  );
  await run([start, progress, final, start, end], 'unexpected_event', 'CODEX_UNEXPECTED_EVENT');
  for (const type of ['mcp_tool_call', 'command_execution', 'web_search']) {
    await run(
      [start, progress, { type: 'item.started', item: { type } }, final, end],
      'unexpected_event',
      'CODEX_UNEXPECTED_EVENT',
    );
  }
  await run([start, progress, msg('private-sentinel'), end], 'invalid_json', 'CODEX_DECISION_JSON');
  await run([start, progress, msg('{"decision":"approve"}'), end], 'invalid_schema', 'CODEX_DECISION_SCHEMA');
});

it('rejects overwritten decision fields and inconsistent native message lifecycles', async () => {
  const call = { name: 'ticket_review', arguments: { ...verdict, feedback: 'Checked "a": "b" and C:\\' } };
  const text = JSON.stringify(call);
  const part = (type: string, fields: Record<string, unknown> = {}) => ({
    type,
    item: { type: 'agent_message', id: 'item_1', ...fields },
  });
  const complete = part('item.completed', { text });
  const begin = part('item.started');
  const invoke = (items: unknown[]) =>
    codexReview({ ...config, bindingReviews: true }, 'fixture', 'fixture', async () => ({
      stdout: [start, ...items, end].map((event) => JSON.stringify(event)).join('\n'),
    }));
  assert.deepEqual(
    await invoke([begin, part('item.updated', { text: text.slice(0, 12) }), complete]),
    call.arguments,
  );
  for (const duplicate of [
    text.replace('"decision"', '"decision":"request_changes","dec\\u0069sion"'),
    text.replace(
      '"arguments"',
      '"arguments":{"decision":"request_changes","feedback":"earlier"},"arguments"',
    ),
    text.replace('"name"', '"name":"ticket_update","name"'),
  ]) {
    await assert.rejects(invoke([part('item.completed', { text: duplicate })]), {
      code: 'CODEX_DECISION_SCHEMA',
    });
  }
  for (const items of [
    [begin, begin, complete],
    [part('item.completed', { text: 'Checking.' }), complete],
    [part('item.started', { phase: 'commentary' }), complete],
    [part('item.updated', { text: text.replace('approve', 'request_changes') }), complete],
  ])
    await assert.rejects(invoke(items), { code: 'CODEX_UNEXPECTED_EVENT' });
});

it('observes only reported usage metadata on successful and failed native turns', async () => {
  const observations: any[] = [];
  const options = {
    ...config,
    observeReview: (type: string, data: unknown) => observations.push({ type, data }),
  };
  await codexReview(options, 'PRIVATE_INSTRUCTIONS', 'PRIVATE_EVIDENCE', async () => ({
    stdout: [
      start,
      message,
      {
        ...end,
        usage: {
          input_tokens: 20,
          output_tokens: 4,
          cached_input_tokens: 3,
          reasoning_output_tokens: 2,
          prompt: 'PRIVATE_PROMPT',
        },
      },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n'),
  }));
  assert.equal(observations[0].type, 'provider_started');
  assert.equal(observations[1].data.usage.input_tokens, 20);
  assert.equal(observations[1].data.usage.cached_input_tokens, 3);
  assert.equal(observations[1].data.usage.cache_write_input_tokens, null);
  assert.doesNotMatch(JSON.stringify(observations), /PRIVATE_/);
  observations.length = 0;
  await assert.rejects(
    codexReview(options, 'PRIVATE_INSTRUCTIONS', 'PRIVATE_EVIDENCE', async () => ({
      stdout: [
        start,
        {
          type: 'turn.failed',
          usage: { input_tokens: 9, output_tokens: 1 },
          error: { message: 'PRIVATE_ERROR' },
        },
      ]
        .map((event) => JSON.stringify(event))
        .join('\n'),
    })),
  );
  assert.equal(observations[1].data.usage.input_tokens, 9);
  assert.doesNotMatch(JSON.stringify(observations), /PRIVATE_/);
  observations.length = 0;
  await assert.rejects(
    codexReview(options, 'PRIVATE_INSTRUCTIONS', 'PRIVATE_EVIDENCE', (_binary, _args, cwd, input) =>
      runCodex(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import {readFileSync} from 'node:fs'; readFileSync(0); console.log(${JSON.stringify(
            [
              start,
              {
                type: 'turn.failed',
                usage: { input_tokens: 14, output_tokens: 3 },
                error: { message: 'PRIVATE_NATIVE_ERROR' },
              },
            ]
              .map((event) => JSON.stringify(event))
              .join('\n'),
          )}); process.exitCode=1;`,
        ],
        cwd,
        input,
      ),
    ),
  );
  assert.equal(observations[1].data.usage.input_tokens, 14);
  assert.equal(observations[1].data.codex_validation.outcome, 'process_failed');
  assert.doesNotMatch(JSON.stringify(observations), /PRIVATE_/);
  observations.length = 0;
  await assert.rejects(
    codexReview(options, 'review', 'fixture', async () => ({ stdout: '{"text":"PRIVATE_PARTIAL' })),
    { code: 'CODEX_INVALID_STREAM' },
  );
  assert.equal(observations[1].data.codex_validation.outcome, 'invalid_stream');
  assert.doesNotMatch(JSON.stringify(observations), /PRIVATE_/);
});
it('pins the optional signed-in Headroom route to the private loopback proxy', async () => {
  await assert.rejects(checkCodex({ ...config, reviewProxy: 'remote' }, assert.fail), /reviewProxy/);
  const result = await codexReview(
    { ...config, reviewProxy: 'headroom' },
    'review',
    'fixture',
    async (_binary, args) => {
      assert.ok(args.includes('model_provider="headroom"'));
      assert.ok(args.includes('model_providers.headroom.base_url="http://127.0.0.1:8787/v1"'));
      assert.ok(args.includes('model_providers.headroom.requires_openai_auth=true'));
      assert.ok(!args.includes('model_provider="openai"'));
      return { stdout: [start, message, end].map((e) => JSON.stringify(e)).join('\n') };
    },
  );
  assert.deepEqual(result, verdict);
});
const disabledHost = {
  type: 'item.completed',
  item: {
    type: 'error',
    message:
      'Code Mode is unavailable because code-mode host is disabled. Code mode will fail closed; enable `features.code_mode_host` and install `codex-code-mode-host`.',
  },
};

const rateLimitMessage = 'exceeded retry limit, last status: 429 Too Many Requests';
const rateLimitFailure = { type: 'turn.failed', error: { message: rateLimitMessage } };

it('classifies only complete native HTTP 429 failures and redacts provider diagnostics', async () => {
  for (const diagnostic of [rateLimitMessage, rateLimitMessage + ', request id: req_fixture-429']) {
    await assert.rejects(
      codexReview(config, 'review', 'private-evidence-sentinel', async () => ({
        stdout: [
          { type: 'thread.started', thread_id: 'fixture' },
          disabledHost,
          start,
          { type: 'error', message: diagnostic },
          { type: 'turn.failed', error: { message: diagnostic } },
        ]
          .map((event) => JSON.stringify(event))
          .join('\n'),
      })),
      (error: unknown) => {
        assert.ok(error instanceof ReviewLaunchError);
        assert.equal(error.code, 'RATE_LIMITED');
        assert.equal(error.message, 'Review request was rate-limited.');
        assert.ok(!JSON.stringify(error).includes('req_fixture'));
        return true;
      },
    );
  }
  for (const events of [
    [start, { type: 'turn.failed', error: { message: 'Rate limit exceeded. Try again later.' } }],
    [start, { type: 'turn.failed', error: { message: 'Private input: ' + rateLimitMessage } }],
    [start, { type: 'turn.failed', error: { message: rateLimitMessage + ' private-evidence-sentinel' } }],
    [start, { type: 'turn.failed', error: { message: 'Unknown failure', code: 'rate_limit_exceeded' } }],
    [start, { ...message, item: { type: 'agent_message', text: rateLimitMessage } }, end],
    [start, message, rateLimitFailure],
    [start, { type: 'item.started', item: { type: 'mcp_tool_call' } }, rateLimitFailure],
    [start, { type: 'error', message: 'private-evidence-sentinel' }, rateLimitFailure],
    [rateLimitFailure],
    [start, { type: 'error', message: rateLimitMessage }],
    [start, rateLimitFailure, end],
    [start, rateLimitFailure, rateLimitFailure],
  ])
    await assert.rejects(
      codexReview(config, 'review', 'private-evidence-sentinel', async () => ({
        stdout: events.map((event) => JSON.stringify(event)).join('\n'),
      })),
      (error: unknown) => {
        assert.ok(!(error instanceof ReviewLaunchError));
        assert.equal(
          (error as Error).message,
          'Codex did not return one complete tool-free review decision.',
        );
        return true;
      },
    );
});

it('parks gateway failures and acknowledged rate limits and reports content-free validation codes', async () => {
  const invoke = (events: unknown[]) =>
    codexReview(config, 'review', 'private-sentinel', async () => ({
      stdout: events.map((e) => JSON.stringify(e)).join('\n'),
    }));
  for (const status of ['502 Bad Gateway', '503 Service Unavailable', '504 Gateway Timeout']) {
    const text = 'exceeded retry limit, last status: ' + status;
    const failure = { type: 'turn.failed', error: { message: text } };
    for (const terminal of [
      failure,
      { ...failure, usage: { input_tokens: 21 } },
      { ...failure, response_id: 'resp_1' },
    ])
      await assert.rejects(
        invoke([start, { type: 'error', message: text }, terminal]),
        (error: any) => !(error instanceof ReviewLaunchError) && error.code === 'REVIEW_ACCEPTANCE_UNKNOWN',
      );
    for (const events of [
      [start, message, failure],
      [start, { ...failure, error: { message: text + ' private-sentinel' } }],
    ]) {
      await assert.rejects(invoke(events), { code: 'CODEX_TURN_SEQUENCE' });
    }
  }
  await assert.rejects(invoke([start, { ...rateLimitFailure, response_id: 'resp_1' }]), {
    code: 'REVIEW_ACCEPTANCE_UNKNOWN',
  });
  await assert.rejects(invoke([start, end]), { code: 'CODEX_MESSAGE_COUNT' });
  await assert.rejects(
    invoke([start, { type: 'item.completed', item: { type: 'command_execution' } }, message, end]),
    { code: 'CODEX_UNEXPECTED_EVENT' },
  );
  await assert.rejects(
    invoke([start, { ...message, item: { type: 'agent_message', text: 'private-sentinel' } }, end]),
    { code: 'CODEX_DECISION_JSON' },
  );
});

it('retries native nonzero HTTP 429 exits within the durable budget and leaves ambiguous exits terminal', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'review-codex-retry-'));
  const db = openLedger(join(directory, 'ledger.sqlite'));
  t.after(async () => {
    db.close();
    await rm(directory, { recursive: true, force: true });
  });
  const native = join(directory, 'native-failure.mjs');
  const script = (events: unknown[]) => `import { readFileSync } from 'node:fs';
readFileSync(0, 'utf8');
console.error('private-evidence-sentinel');
console.log(${JSON.stringify(events.map((event) => JSON.stringify(event)).join('\n'))});
process.exitCode = 1;`;
  await writeFile(native, script([start, { type: 'error', message: rateLimitMessage }, rateLimitFailure]));
  let clock = 100_000;
  let launches = 0;
  const ticket = { id: 'ticket', key: 'TEST-1', status: 'in_review', requirements_revision: 1, revision: 2 };
  const submission = { id: 'rate-limited', actor_id: 'worker', requirements_revision: 1, evidence: [] };
  const scan = () =>
    scanReviews({
      app: {
        async execute(_actor: string, operation: string) {
          if (operation === 'project_get')
            return {
              project: { policy: 'independent', reviewer_actor_id: 'reviewer' },
              members: [{ actor_id: 'reviewer', kind: 'agent', role: 'verifier' }],
            };
          if (operation === 'ticket_list') return { tickets: [ticket] };
          if (operation === 'ticket_history') return { items: [submission] };
          if (operation === 'ticket_get') return { ticket };
          assert.fail('Unexpected mutation: ' + operation);
        },
      },
      db,
      projectId: 'project',
      reviewerId: 'reviewer',
      now: () => clock,
      review: () =>
        codexReview(config, 'review', 'private-evidence-sentinel', (binary, args, cwd, input) => {
          launches++;
          return runCodex(binary, [native, ...args], cwd, input);
        }),
      report(_event: string, fields: unknown) {
        assert.ok(!JSON.stringify(fields).includes('private-evidence-sentinel'));
      },
    });
  for (let attempt = 0; attempt < 4; attempt++) {
    await scan();
    clock += 60_000;
  }
  assert.equal(launches, 3);
  const row = db
    .prepare('SELECT attempts, retry_at_ms, failure_code FROM review_dispatch WHERE submission_id=?')
    .get(submission.id);
  assert.equal(row?.attempts, 3);
  assert.equal(row?.retry_at_ms, null);
  assert.equal(row?.failure_code, 'RATE_LIMITED');

  submission.id = 'ambiguous';
  await writeFile(native, script([start, message, rateLimitFailure]));
  await scan();
  clock += 60_000;
  await scan();
  assert.equal(launches, 4);
  await assert.rejects(
    runCodex(
      process.execPath,
      [
        '-e',
        `process.stdout.write(${JSON.stringify([start, rateLimitFailure].map((event) => JSON.stringify(event)).join('\n'))} + ' '.repeat(3 * 1024 * 1024))`,
      ],
      tmpdir(),
      'fixture',
    ),
    (error: unknown) => {
      assert.ok(!(error instanceof ReviewLaunchError));
      assert.match((error as Error).message, /exceeded its output limit/);
      return true;
    },
  );
});

it('checks ChatGPT sign-in without launching a review and rejects an unusable CLI configuration', async () => {
  await checkCodex(config, async (binary, args, _cwd, input) => {
    assert.equal(binary, process.execPath);
    assert.deepEqual(args, ['--no-daemon', 'login', 'status']);
    assert.equal(input, undefined);
    return { stdout: '', stderr: 'Logged in using ChatGPT\n' };
  });
  await assert.rejects(
    checkCodex(config, async () => ({ stdout: 'Logged in using an API key', stderr: '' })),
    /Sign in/,
  );
  for (const override of [{ codexPath: 'codex' }, { reviewModel: '' }, { reviewEffort: 'typo' }])
    await assert.rejects(
      checkCodex({ ...config, ...override }, assert.fail),
      /codexPath|reviewModel|reviewEffort/,
    );
});

it('sends the same bounded instructions and evidence to a native child over stdin', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'review-codex-test-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const evidenceRoot = join(workspace, 'evidence');
  await mkdir(evidenceRoot);
  await writeFile(join(evidenceRoot, 'receipt.txt'), 'expected evidence');
  const records = {
    detail: { ticket: { title: 'test', description: 'read receipt' }, criteria: [{ id: 'c' }], blockers: [] },
    submission: {
      summary: 'test',
      evidence: [
        { criterion_id: 'c', references: ['evidence/receipt.txt', 'https://example.test/deferred'] },
      ],
    },
  };
  let packet;
  await modelReview({ workspace, evidenceRoot }, records, async (_url, init) => {
    packet = JSON.parse(init.body);
    return Response.json({
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(verdict) }] }],
    });
  });
  const fake = join(workspace, 'native-client.mjs');
  await writeFile(
    fake,
    `import assert from 'node:assert/strict';
    import { readFileSync, readdirSync } from 'node:fs';
    const args = process.argv.slice(2);
    const value = key => args[args.indexOf(key) + 1];
    assert.equal(value('-m'), 'fixture-model');
    assert.equal(value('--sandbox'), 'read-only');
    assert.equal(value('-C'), process.cwd());
    assert.deepEqual(readdirSync(process.cwd()), []);
    assert.equal(JSON.parse(readFileSync(value('--output-schema'))).additionalProperties, false);
    assert(args.includes('--ignore-user-config') && args.includes('--ephemeral'));
    assert(args.includes('forced_login_method="chatgpt"') && args.includes('mcp_servers={}'));
    assert(args.includes('suppress_unstable_features_warning=true'));
    assert.equal(process.env.REVIEW_OPENAI_API_KEY, undefined);
    assert.equal(args.at(-1), '-');
    assert.equal(readFileSync(0, 'utf8'), ${JSON.stringify(packet.instructions + '\n\n' + packet.input)});
    console.log(${JSON.stringify(JSON.stringify(disabledHost))});
    console.log('{"type":"turn.started"}');
    console.log('{"type":"item.completed","item":{"type":"agent_message","phase":"commentary","text":"Checking the receipt."}}');
    console.log(${JSON.stringify(JSON.stringify(message))});
    console.log(${JSON.stringify(JSON.stringify(end))});`,
  );
  const prior = process.env.REVIEW_OPENAI_API_KEY;
  process.env.REVIEW_OPENAI_API_KEY = 'private-test-sentinel';
  t.after(() => {
    if (prior === undefined) delete process.env.REVIEW_OPENAI_API_KEY;
    else process.env.REVIEW_OPENAI_API_KEY = prior;
  });
  let launchedFrom;
  const result = await modelReview(
    { ...config, workspace, evidenceRoot },
    records,
    assert.fail,
    (binary, args, cwd, input) => {
      launchedFrom = cwd;
      return runCodex(binary, [fake, ...args], cwd, input);
    },
  );
  assert.deepEqual(result, verdict);
  await assert.rejects(access(launchedFrom), { code: 'ENOENT' });
  await assert.rejects(modelReview({ reviewTransport: 'typo' }, records, assert.fail), /reviewTransport/);
  records.submission.evidence = [];
  assert.equal(
    (await modelReview({ ...config, workspace, evidenceRoot }, records, assert.fail, assert.fail)).decision,
    'request_changes',
  );
});

it('rejects partial turns, tool use, extra decisions, and untrusted diagnostics without logging their content', async () => {
  const bad = 'private-evidence-sentinel';
  for (const events of [
    [start, disabledHost, message, end],
    [{ ...disabledHost, item: { type: 'error', message: 'Other startup failure' } }, start, message, end],
    [message, end],
    [message, start, end],
    [start, message],
    [start, message, start, end],
    [start, message, end, end],
    [start, message, message, end],
    [start, { ...message, item: { ...message.item, phase: 'commentary' } }, end],
    [start, { ...message, item: { type: 'command_execution' } }, message, end],
    [start, { type: 'item.started', item: { type: 'mcp_tool_call' } }, message, end],
    [start, { type: 'error', message: bad }, message, end],
    [start, { ...message, item: { type: 'agent_message', text: bad } }, end],
  ]) {
    await assert.rejects(
      codexReview(config, 'instructions', bad, async () => ({
        stdout: events.map((event) => JSON.stringify(event)).join('\n'),
      })),
      { message: 'Codex did not return one complete tool-free review decision.' },
    );
  }
  await assert.rejects(
    runCodex(process.execPath, ['-e', 'console.error(process.argv[1]);process.exit(1)', bad], tmpdir(), bad),
    { message: 'Codex process failed.' },
  );
  await assert.rejects(
    runCodex(process.execPath, ['-e', 'process.stdout.write("x".repeat(3 * 1024 * 1024))'], tmpdir(), bad),
    /exceeded its output limit/,
  );
  await assert.rejects(
    runCodex(process.execPath, ['-e', 'process.exit(0)'], tmpdir(), 'x'.repeat(8 * 1024 * 1024)),
    /closed before the review packet was written/,
  );
});

it('accepts only an explicit ticket_review with verdict and feedback in binding mode', async () => {
  const invoke = (value: unknown) => async (_binary, args) => {
    assert(args.includes('mcp_servers={}'));
    const schema = JSON.parse(await readFile(args[args.indexOf('--output-schema') + 1], 'utf8'));
    assert.deepEqual(schema.required, ['name', 'arguments']);
    assert.equal(schema.properties.arguments.additionalProperties, false);
    return {
      stdout: [start, { ...message, item: { ...message.item, text: JSON.stringify(value) } }, end]
        .map((e) => JSON.stringify(e))
        .join('\n'),
    };
  };
  const options = { ...config, bindingReviews: true };
  const call = { name: 'ticket_review', arguments: verdict };
  assert.deepEqual(await codexReview(options, 'review', 'fixture', invoke(call)), verdict);
  for (const invalid of [
    verdict,
    { ...call, name: 'ticket_update' },
    { ...call, arguments: { ...verdict, ticket_id: 'other' } },
    { ...call, submission_id: 'different' },
  ])
    await assert.rejects(codexReview(options, 'review', 'fixture', invoke(invalid)), /scoped ticket_review/);
});
