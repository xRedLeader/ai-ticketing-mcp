import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { bindingCall, bindingCallSchema, reviewDecision } from './scoped-review-tool.mjs';
import { codexEvents, codexUsage } from './review-observations.mjs';

const schemaPath = fileURLToPath(new URL('./review-decision.schema.json', import.meta.url));
// The pinned CLI reports its disabled code-mode host as an error item before the turn starts.
const disabledHostNotice =
  'Code Mode is unavailable because code-mode host is disabled. Code mode will fail closed; enable `features.code_mode_host` and install `codex-code-mode-host`.';

const startupEvent = (event, index) =>
  (index === 0 && event.type === 'thread.started') ||
  (event.type === 'item.completed' &&
    event.item?.type === 'error' &&
    event.item.message === disabledHostNotice);

function completedMessages(events) {
  return (events ?? []).filter(
    (event) => event?.type === 'item.completed' && event.item?.type === 'agent_message',
  );
}

function validationSummary(messages, outcome) {
  const phases = { missing: 0, null: 0, commentary: 0, final_answer: 0, other: 0 };
  for (const { item } of messages) {
    if (item.phase === undefined) phases.missing++;
    else if (item.phase === null) phases.null++;
    else if (item.phase === 'commentary' || item.phase === 'final_answer') phases[item.phase]++;
    else phases.other++;
  }
  return { messages: messages.length, phases, outcome };
}

function validateReview(events, binding) {
  const messages = completedMessages(events);
  const validation = validationSummary(messages, 'accepted');
  const reject = (code, outcome) => ({ code, validation: { ...validation, outcome } });
  if (!events || events.some((event) => typeof event?.type !== 'string'))
    return reject('CODEX_INVALID_STREAM', 'invalid_stream');
  const start = events.findIndex((event) => event.type === 'turn.started');
  if (start < 0 || !events.slice(0, start).every(startupEvent) || events.at(-1).type !== 'turn.completed')
    return reject('CODEX_TURN_SEQUENCE', 'incomplete_turn');
  const items = events.slice(start + 1, -1);
  const outstanding = new Map();
  const completed = new Set();
  for (const { type, item } of items) {
    if (
      !['item.started', 'item.updated', 'item.completed'].includes(type) ||
      !['reasoning', 'agent_message', 'plan'].includes(item?.type)
    )
      return reject('CODEX_UNEXPECTED_EVENT', 'unexpected_event');
    // The CLI also emits standalone completions. Never let a second item overwrite one.
    if (type === 'item.completed' && item.id === undefined) continue;
    if (typeof item.id !== 'string' || !item.id) return reject('CODEX_TURN_SEQUENCE', 'incomplete_turn');
    const previous = outstanding.get(item.id);
    if (
      completed.has(item.id) ||
      (type === 'item.started' && previous) ||
      (previous && previous.type !== item.type) ||
      (previous?.phase != null && previous.phase !== item.phase) ||
      (item.type === 'agent_message' &&
        previous?.text != null &&
        (typeof previous.text !== 'string' ||
          typeof item.text !== 'string' ||
          !item.text.startsWith(previous.text)))
    )
      return reject('CODEX_UNEXPECTED_EVENT', 'unexpected_event');
    if (type === 'item.completed') {
      outstanding.delete(item.id);
      completed.add(item.id);
    } else outstanding.set(item.id, item);
  }
  if (outstanding.size) return reject('CODEX_TURN_SEQUENCE', 'incomplete_turn');

  const ambiguous = (outcome) => reject('CODEX_MESSAGE_COUNT', outcome);
  if (validation.phases.other) return ambiguous('unknown_phase');
  if (messages.some(({ item }) => typeof item.text !== 'string' || !item.text.trim()))
    return ambiguous('invalid_message');
  const last = messages.at(-1)?.item;
  if (validation.phases.final_answer > 1) return ambiguous('multiple_finals');
  if (validation.phases.final_answer && last.phase !== 'final_answer') return ambiguous('nonterminal_final');
  if (!last || last.phase === 'commentary') return ambiguous('no_final');
  if (items.at(-1) !== messages.at(-1)) return ambiguous('nonterminal_final');

  // Codex 0.172.0 drops phase on both progress and final messages. Only plain narration
  // may precede the terminal call. Never search backwards for a parseable verdict.
  for (const { item } of messages.slice(0, -1)) {
    if (
      /[{}]|\b(?:ticket_review|approve[ds]?|request(?:ed|ing)?[ _-]+changes|changes[ _-]+requested)\b/i.test(
        item.text,
      )
    )
      return ambiguous('ambiguous_progress');
  }
  let value;
  try {
    value = JSON.parse(last.text);
  } catch {
    return reject('CODEX_DECISION_JSON', 'invalid_json');
  }
  const parsed = (binding ? bindingCall : reviewDecision).safeParse(value);
  if (!parsed.success) return reject('CODEX_DECISION_SCHEMA', 'invalid_schema');
  // JSON.parse keeps the last occurrence of each key. After strict shape validation,
  // any extra member in the source overwrote a field. Skip escaped quotes inside strings.
  const members = last.text.replace(/\\./g, '').match(/"\s*:/g)?.length;
  if (members !== Object.keys(value).length + (binding ? Object.keys(value.arguments).length : 0))
    return reject('CODEX_DECISION_SCHEMA', 'invalid_schema');
  return { decision: binding ? parsed.data.arguments : parsed.data, validation };
}

function providerFailure(events) {
  try {
    const start = events.findIndex((event) => event.type === 'turn.started');
    const failure = events.at(-1);
    const message = failure?.error?.message;
    // shortcut: Codex 0.172.0 exec drops typed metadata; use typed HTTP status if exec adds it.
    const status =
      typeof message === 'string' &&
      /^exceeded retry limit, last status: (429 Too Many Requests|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout)(?:, request id: [A-Za-z0-9_-]{1,128})?$/.exec(
        message,
      );
    if (
      failure?.type === 'turn.failed' &&
      status &&
      start >= 0 &&
      events.slice(0, start).every(startupEvent) &&
      events.slice(start + 1, -1).every((event) => event.type === 'error' && event.message === message)
    ) {
      // A gateway can fail after accepting the work. Only retry an explicit rate rejection.
      if (
        status[1].startsWith('429') &&
        Object.keys(failure).every((key) => ['type', 'error'].includes(key)) &&
        Object.keys(failure.error).every((key) => key === 'message')
      )
        return new ReviewLaunchError({
          message: 'Review request was rate-limited.',
          code: 'RATE_LIMITED',
          reviewUsage: codexUsage(events),
        });
      return Object.assign(new Error('Provider acceptance is unknown. Inspect before retrying.'), {
        code: 'REVIEW_ACCEPTANCE_UNKNOWN',
        reviewUsage: codexUsage(events),
      });
    }
  } catch {
    return false;
  }
}

export class ReviewLaunchError extends Error {
  constructor(cause) {
    super(cause.message, { cause });
    this.code = cause.code;
    this.reviewUsage = cause.reviewUsage;
  }
}

export function runCodex(binary, args, cwd, input) {
  // Keep access to the operator's sign-in; exclude provider overrides and application credentials.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(home|userprofile|codex_home|appdata|localappdata|systemroot|windir|temp|tmp|tmpdir|path|lang|xdg_runtime_dir|dbus_session_bus_address)$/i.test(
        key,
      ),
    ),
  );
  return new Promise((resolve, reject) => {
    let inputDelivered = false;
    const child = execFile(
      binary,
      args,
      {
        cwd,
        env,
        windowsHide: true,
        timeout: input === undefined ? 10_000 : 180_000,
        killSignal: 'SIGKILL',
        maxBuffer: 2 * 1024 * 1024,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        // Native diagnostics can contain submitted evidence. Keep them out of dispatcher logs.
        if (!error) {
          if (input !== undefined && !inputDelivered)
            return reject(
              Object.assign(new Error('Codex closed before the review packet was written.'), {
                code: 'CODEX_STDIN',
              }),
            );
          return resolve({ stdout, stderr });
        }
        const bounded = error.killed || error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        const events = codexEvents(stdout);
        if (!bounded && Number.isInteger(error.code) && input !== undefined && inputDelivered) {
          const provider = providerFailure(events);
          if (provider) return reject(provider);
        }
        const failure = new Error(
          bounded ? 'Codex process timed out or exceeded its output limit.' : 'Codex process failed.',
        );
        failure.reviewUsage = codexUsage(events);
        failure.reviewValidation = validationSummary(completedMessages(events), 'process_failed');
        failure.code =
          error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
            ? 'CODEX_OUTPUT_LIMIT'
            : error.killed
              ? 'CODEX_TIMEOUT'
              : 'CODEX_EXIT';
        reject(
          error.syscall?.startsWith('spawn')
            ? new ReviewLaunchError({ message: failure.message, code: error.code })
            : failure,
        );
      },
    );
    child.stdin.on('error', () => {}); // The write callback and process exit are checked together.
    child.stdin.end(input, (error) => {
      inputDelivered = !error;
    });
  });
}

export function validateReviewModel(model, effort) {
  if (typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(model))
    throw new Error('Set reviewModel to an explicit Codex model ID.');
  if (!['low', 'medium', 'high', 'xhigh'].includes(effort))
    throw new Error('reviewEffort must be low, medium, high or xhigh.');
}

export async function checkCodex(config, invoke = runCodex) {
  if (config.reviewProxy !== undefined && config.reviewProxy !== 'headroom')
    throw new Error('reviewProxy must be headroom or omitted.');
  if (typeof config.codexPath !== 'string' || !isAbsolute(config.codexPath))
    throw new Error('Set codexPath to the absolute path of the native Codex executable.');
  validateReviewModel(config.reviewModel, config.reviewEffort ?? 'high');
  const { stdout, stderr } = await invoke(config.codexPath, ['--no-daemon', 'login', 'status'], tmpdir());
  if (!/^Logged in using ChatGPT\s*$/im.test(stdout + '\n' + stderr))
    throw new Error('Sign in to Codex using ChatGPT as the account running the dispatcher.');
}

export async function codexReview(config, instructions, input, invoke = runCodex) {
  const cwd = await mkdtemp(join(tmpdir(), 'ticket-review-'));
  try {
    const outputSchema = config.bindingReviews ? join(cwd, 'ticket-review.schema.json') : schemaPath;
    if (config.bindingReviews)
      await writeFile(outputSchema, JSON.stringify(bindingCallSchema), { flag: 'wx', mode: 0o600 });
    const args = [
      '--no-daemon',
      'exec',
      '--ignore-user-config',
      '--ignore-rules',
      '--ephemeral',
      '--strict-config',
      '--json',
      '--color',
      'never',
      '--skip-git-repo-check',
      '--sandbox',
      'read-only',
      '-C',
      cwd,
      '-m',
      config.reviewModel,
      '-c',
      'model_reasoning_effort=' + JSON.stringify(config.reviewEffort ?? 'high'),
      '-c',
      'forced_login_method="chatgpt"',
      '-c',
      ...(config.reviewProxy === 'headroom'
        ? [
            'model_provider="headroom"',
            '-c',
            'model_providers.headroom.name="Headroom"',
            '-c',
            'model_providers.headroom.base_url="http://127.0.0.1:8787/v1"',
            '-c',
            'model_providers.headroom.wire_api="responses"',
            '-c',
            'model_providers.headroom.requires_openai_auth=true',
            '-c',
            'model_providers.headroom.supports_websockets=true',
          ]
        : ['model_provider="openai"']),
      '-c',
      'web_search="disabled"',
      '-c',
      'project_doc_max_bytes=0',
      '-c',
      'suppress_unstable_features_warning=true',
      '-c',
      'mcp_servers={}',
      '-c',
      'approval_policy="on-request"',
      '-c',
      'approvals_reviewer="auto_review"',
      '--enable',
      'skip_host_skill_discovery',
      ...[
        'plugins',
        'apps',
        'shell_tool',
        'unified_exec',
        'multi_agent',
        'multi_agent_v2',
        'code_mode',
        'code_mode_host',
        'browser_use',
        'in_app_browser',
        'computer_use',
        'image_generation',
        'view_image',
        'hooks',
        'memories',
        'skill_search',
        'remote_plugin',
        'workspace_dependencies',
        'unbounded_connection_retries',
      ].flatMap((feature) => ['--disable', feature]),
      '--output-schema',
      outputSchema,
      '-',
    ];
    await config.beforeReviewSend?.();
    config.observeReview?.('provider_started', { transport: 'codex-cli' });
    let stdout;
    try {
      ({ stdout } = await invoke(config.codexPath, args, cwd, instructions + '\n\n' + input));
    } catch (error) {
      if (error.reviewUsage)
        config.observeReview?.('provider_usage', {
          usage: error.reviewUsage,
          codex_validation: error.reviewValidation ?? validationSummary([], 'provider_failed'),
        });
      throw error;
    }
    const events = codexEvents(stdout);
    const provider = providerFailure(events);
    const result = provider
      ? { validation: validationSummary([], 'provider_failed') }
      : validateReview(events, config.bindingReviews);
    config.observeReview?.('provider_usage', {
      usage: codexUsage(events),
      codex_validation: result.validation,
    });
    if (provider) throw provider;
    if (result.decision) return result.decision;
    throw Object.assign(
      new Error(
        config.bindingReviews
          ? 'Codex did not return one complete scoped ticket_review call.'
          : 'Codex did not return one complete tool-free review decision.',
      ),
      { code: result.code },
    );
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
}
