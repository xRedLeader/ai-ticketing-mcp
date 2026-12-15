import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { bindingCall, bindingCallSchema } from './scoped-review-tool.mjs';
import { codexUsage } from './review-observations.mjs';

const schemaPath = fileURLToPath(new URL('./review-decision.schema.json', import.meta.url));
// The pinned CLI reports its disabled code-mode host as an error item before the turn starts.
const disabledHostNotice =
  'Code Mode is unavailable because code-mode host is disabled. Code mode will fail closed; enable `features.code_mode_host` and install `codex-code-mode-host`.';

const startupEvent = (event, index) =>
  (index === 0 && event.type === 'thread.started') ||
  (event.type === 'item.completed' &&
    event.item?.type === 'error' &&
    event.item.message === disabledHostNotice);

function providerFailure(stdout) {
  try {
    const events = stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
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
          reviewUsage: codexUsage(stdout),
        });
      return Object.assign(new Error('Provider acceptance is unknown. Inspect before retrying.'), {
        code: 'REVIEW_ACCEPTANCE_UNKNOWN',
        reviewUsage: codexUsage(stdout),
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
        if (!bounded && Number.isInteger(error.code) && input !== undefined && inputDelivered) {
          const provider = providerFailure(stdout);
          if (provider) return reject(provider);
        }
        const failure = new Error(
          bounded ? 'Codex process timed out or exceeded its output limit.' : 'Codex process failed.',
        );
        failure.reviewUsage = codexUsage(stdout);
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

export async function checkCodex(config, invoke = runCodex) {
  if (config.reviewProxy !== undefined && config.reviewProxy !== 'headroom')
    throw new Error('reviewProxy must be headroom or omitted.');
  if (typeof config.codexPath !== 'string' || !isAbsolute(config.codexPath))
    throw new Error('Set codexPath to the absolute path of the native Codex executable.');
  if (typeof config.reviewModel !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(config.reviewModel))
    throw new Error('Set reviewModel to an explicit Codex model ID.');
  if (!['low', 'medium', 'high', 'xhigh'].includes(config.reviewEffort ?? 'high'))
    throw new Error('reviewEffort must be low, medium, high or xhigh.');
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
      if (error.reviewUsage) config.observeReview?.('provider_usage', { usage: error.reviewUsage });
      throw error;
    }
    config.observeReview?.('provider_usage', { usage: codexUsage(stdout) });
    const provider = providerFailure(stdout);
    if (provider) throw provider;
    let code = 'CODEX_INVALID_STREAM';
    try {
      const events = stdout
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line));
      const start = events.findIndex((e) => e.type === 'turn.started');
      code = 'CODEX_TURN_SEQUENCE';
      const items = events.slice(start + 1, -1);
      const messages = items.filter(
        (e) =>
          e.type === 'item.completed' && e.item?.type === 'agent_message' && e.item.phase !== 'commentary',
      );
      if (
        start >= 0 &&
        events.slice(0, start).every(startupEvent) &&
        events.at(-1)?.type === 'turn.completed'
      ) {
        code = 'CODEX_UNEXPECTED_EVENT';
        if (
          !items.every(
            (e) =>
              ['item.started', 'item.updated', 'item.completed'].includes(e.type) &&
              ['reasoning', 'agent_message', 'plan'].includes(e.item?.type),
          )
        )
          throw new Error();
        code = 'CODEX_MESSAGE_COUNT';
        if (messages.length !== 1 || ![undefined, 'final_answer'].includes(messages[0].item.phase))
          throw new Error();
        code = 'CODEX_DECISION_JSON';
        const value = JSON.parse(messages[0].item.text);
        code = 'CODEX_DECISION_SCHEMA';
        return config.bindingReviews ? bindingCall.parse(value).arguments : value;
      }
    } catch {
      // JSON parse errors can quote private input.
    }
    throw Object.assign(
      new Error(
        config.bindingReviews
          ? 'Codex did not return one complete scoped ticket_review call.'
          : 'Codex did not return one complete tool-free review decision.',
      ),
      { code },
    );
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
}
