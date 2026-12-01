import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdir, open } from 'node:fs/promises';
import { write } from 'node:fs';
import { join } from 'node:path';
import type { Transport } from '@modelcontextprotocol/server';
import type { McpProfile } from './profiles.js';
import { schemas } from './schemas.js';

type Phase = 'lock_ms' | 'storage_ms' | 'context_ms' | 'serialization_ms';
type Span = Partial<Record<Phase, number>> & { storage_queries: number };
type TimingRow = Span & {
  type: 'timing';
  operation: string;
  profile: McpProfile | 'background';
  transport: 'stdio' | 'http' | 'background';
  elapsed_ms?: number;
  queue_age_ms?: number;
  failed?: boolean;
};
type Counters = {
  timing_enqueued: number;
  timing_written: number;
  timing_dropped: number;
  timing_writer_failures: number;
  timing_pending: number;
  timing_peak_pending: number;
  timing_max_queue_lag_ms: number;
};
type Sink = (text: string) => Promise<unknown>;
const current = new AsyncLocalStorage<Span>();
function warnTimingSink() {
  try {
    write(2, '{"level":"warn","event":"mcp_timing_sink_failed"}\n', () => {});
  } catch {
    // The diagnostic output is best effort even when stderr is closed.
  }
}

export function startTiming(phase: Phase) {
  const span = current.getStore();
  if (!span) return;
  const started = performance.now();
  if (phase === 'storage_ms') span.storage_queries++;
  return () => {
    span[phase] = (span[phase] ?? 0) + performance.now() - started;
  };
}
export function timePhase<T>(phase: Phase, work: () => T): T {
  const stop = startTiming(phase);
  if (!stop) return work();
  try {
    const value = work();
    if (value instanceof Promise) return value.finally(stop) as T;
    stop();
    return value;
  } catch (error) {
    stop();
    throw error;
  }
}

const newCounters = (): Counters => ({
  timing_enqueued: 0,
  timing_written: 0,
  timing_dropped: 0,
  timing_writer_failures: 0,
  timing_pending: 0,
  timing_peak_pending: 0,
  timing_max_queue_lag_ms: 0,
});
const flushBatch = 128;
export class TimingRecorder {
  readonly metrics = newCounters();
  private queue: { row: TimingRow; at: number }[] = [];
  private draining?: Promise<void>;
  private closing?: Promise<void>;
  private stopped = false;

  constructor(
    private readonly sink: Sink,
    private readonly capacity = 1024,
    private readonly closeSink?: () => Promise<unknown>,
  ) {}

  private offer(row: TimingRow) {
    const m = this.metrics;
    if (this.stopped || m.timing_pending >= this.capacity) {
      m.timing_dropped++;
      return;
    }
    const at = performance.now();
    this.queue.push({ row, at });
    m.timing_enqueued++;
    m.timing_pending++;
    m.timing_peak_pending = Math.max(m.timing_peak_pending, m.timing_pending);
    this.draining ??= new Promise<void>((resolve) => setImmediate(resolve)).then(() => this.drain());
  }

  private async drain() {
    const m = this.metrics;
    while (this.queue.length) {
      const batch = this.queue.splice(0, flushBatch);
      m.timing_max_queue_lag_ms = Math.max(m.timing_max_queue_lag_ms, performance.now() - batch[0]!.at);
      try {
        await this.sink(batch.map(({ row }) => JSON.stringify(row)).join('\n') + '\n');
        m.timing_written += batch.length;
      } catch {
        if (!m.timing_writer_failures) warnTimingSink();
        m.timing_writer_failures++;
        m.timing_dropped += batch.length + this.queue.length;
        this.queue.length = 0;
        m.timing_pending = batch.length;
        this.stopped = true;
      } finally {
        m.timing_pending -= batch.length;
      }
    }
    this.draining = undefined;
  }

  close() {
    return (this.closing ??= (async () => {
      this.stopped = true;
      await this.draining;
      try {
        await this.sink(JSON.stringify({ type: 'counters', ...this.metrics }) + '\n');
      } catch {
        this.metrics.timing_writer_failures++;
      } finally {
        await this.closeSink?.().catch(() => {
          this.metrics.timing_writer_failures++;
        });
      }
    })());
  }

  dispatchQueueAge(operation: 'index_dispatch' | 'execution_dispatch', queuedAt: string) {
    const value = Date.now() - Date.parse(queuedAt);
    if (Number.isFinite(value))
      this.offer({
        type: 'timing',
        operation,
        transport: 'background',
        profile: 'background',
        storage_queries: 0,
        queue_age_ms: Math.max(0, value),
      });
  }

  wrapTransport(base: Transport, transport: 'stdio' | 'http', profile: McpProfile): Transport {
    const pending = new Map<string | number, { operation: string; at: number; span: Span }>();
    const publish = (item: { operation: string; at: number; span: Span }, failed: boolean) =>
      this.offer({
        type: 'timing',
        transport,
        profile,
        operation: item.operation,
        elapsed_ms: performance.now() - item.at,
        failed,
        ...item.span,
      });
    const idOf = (message: unknown) => {
      const id = (message as { id?: unknown } | null)?.id;
      return typeof id === 'string' || typeof id === 'number' ? id : undefined;
    };
    const onmessage = base.onmessage;
    const onerror = base.onerror;
    const onclose = base.onclose;
    const wrapped: Transport = {
      start: () => base.start(),
      async send(message, options) {
        const id = 'method' in message ? undefined : idOf(message);
        const item = id === undefined ? undefined : pending.get(id);
        if (item && id !== undefined) pending.delete(id);
        let failed =
          'error' in message ||
          ('result' in message && (message.result as { isError?: unknown } | null)?.isError === true);
        try {
          await base.send(message, options);
        } catch (error) {
          failed = true;
          throw error;
        } finally {
          if (item) publish(item, failed);
        }
      },
      close: () => base.close(),
      get sessionId() {
        return base.sessionId;
      },
      set sessionId(value) {
        base.sessionId = value;
      },
      get hasPerRequestStream() {
        return base.hasPerRequestStream;
      },
    };
    if (base.setProtocolVersion) wrapped.setProtocolVersion = base.setProtocolVersion.bind(base);
    if (base.setSupportedProtocolVersions)
      wrapped.setSupportedProtocolVersions = base.setSupportedProtocolVersions.bind(base);
    base.onerror = (error) => {
      onerror?.call(base, error);
      wrapped.onerror?.(error);
    };
    base.onclose = () => {
      this.metrics.timing_dropped += pending.size;
      pending.clear();
      onclose?.call(base);
      wrapped.onclose?.();
    };
    base.onmessage = (message, extra) => {
      const forward = () => {
        onmessage?.call(base, message, extra);
        wrapped.onmessage?.(message, extra);
      };
      const id = idOf(message);
      if (id === undefined || !('method' in message)) return forward();
      if (pending.has(id)) {
        // Duplicate in-flight IDs cannot be correlated reliably.
        pending.delete(id);
        this.metrics.timing_dropped += 2;
        return forward();
      }
      if (pending.size >= 256 || (typeof id === 'string' && id.length > 256)) {
        this.metrics.timing_dropped++;
        return forward();
      }
      const tool = message.params?.name;
      const operation =
        message.method === 'tools/call' && typeof tool === 'string' && Object.hasOwn(schemas, tool)
          ? tool
          : message.method === 'tools/list'
            ? 'tools/list'
            : 'other';
      const span = { storage_queries: 0 };
      pending.set(id, { operation, at: performance.now(), span });
      return current.run(span, forward);
    };
    return wrapped;
  }
}

export async function createTimingRecorder(directory: string): Promise<TimingRecorder> {
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    // shortcut: files rely on operator retention, add rotation before long-lived high-volume use.
    const file = await open(join(directory, `timing-${randomUUID()}.jsonl`), 'wx', 0o600);
    return new TimingRecorder(
      (text) => file.appendFile(text),
      1024,
      () => file.close(),
    );
  } catch {
    warnTimingSink();
    const recorder = new TimingRecorder(async () => {}, 0);
    recorder.metrics.timing_writer_failures++;
    return recorder;
  }
}
