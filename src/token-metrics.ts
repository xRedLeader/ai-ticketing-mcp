import { hash } from 'node:crypto';
import { Worker } from 'node:worker_threads';

type Kind = 'request' | 'result';
const MAX_PENDING_BYTES = 8 * 1024 * 1024;
interface Metrics {
  request_reference_tokens: number;
  result_reference_tokens: number;
  token_accounting_failures: number;
  token_accounting_dropped: number;
  token_accounting_pending: number;
  token_accounting_pending_bytes: number;
}

export class TokenAccounting {
  private worker?: Worker;
  private closing?: Promise<void>;
  private readonly pending = new Map<string, { kind: Kind; bytes: number; copies: number }>();

  constructor(
    private readonly metrics: Metrics,
    private readonly customCounter?: (text: string) => number,
  ) {}

  warm() {
    // Load the vocabulary before a burst of history pages fills the queue.
    if (this.customCounter || this.worker || this.closing) return;
    try {
      this.worker = this.start();
    } catch {
      this.metrics.token_accounting_failures++;
    }
  }

  record(kind: Kind, text: string) {
    const metrics = this.metrics;
    try {
      // Injected counters may capture host state and must run in their original isolate.
      if (this.customCounter) return this.add(kind, this.customCounter(text));
      const bytes = Buffer.byteLength(text);
      if (this.closing || bytes > MAX_PENDING_BYTES) {
        metrics.token_accounting_dropped++;
        return;
      }
      // Concurrent clients often recover the same page. Keep just its digest until the count arrives.
      const key = kind + hash('sha256', text);
      const existing = this.pending.get(key);
      if (existing) {
        existing.copies++;
        metrics.token_accounting_pending++;
        return;
      }
      if (this.pending.size >= 1024 || metrics.token_accounting_pending_bytes + bytes > MAX_PENDING_BYTES) {
        metrics.token_accounting_dropped++;
        return;
      }
      const worker = (this.worker ??= this.start());
      worker.postMessage({ key, text });
      if (!this.pending.size) worker.ref();
      this.pending.set(key, { kind, bytes, copies: 1 });
      metrics.token_accounting_pending++;
      metrics.token_accounting_pending_bytes += bytes;
    } catch {
      metrics.token_accounting_failures++;
    }
  }

  private add(kind: Kind, count: number) {
    if (!Number.isSafeInteger(count) || count < 0) {
      this.metrics.token_accounting_failures++;
      return;
    }
    const key = kind === 'request' ? 'request_reference_tokens' : 'result_reference_tokens';
    this.metrics[key] = Math.min(Number.MAX_SAFE_INTEGER, this.metrics[key] + count);
  }

  private start() {
    const url = new URL(import.meta.resolve('./token-metrics-worker.js'));
    const worker = new Worker(url, {
      execArgv: url.pathname.endsWith('.ts') ? ['--import', import.meta.resolve('tsx')] : [],
    });
    const metrics = this.metrics;
    worker.on('message', ({ key, count }: { key: string; count: number | null }) => {
      const job = this.pending.get(key)!;
      this.pending.delete(key);
      metrics.token_accounting_pending -= job.copies;
      metrics.token_accounting_pending_bytes -= job.bytes;
      if (count === null) metrics.token_accounting_failures += job.copies;
      else this.add(job.kind, count * job.copies);
      if (!this.pending.size && !this.closing) worker.unref();
    });
    // The exit event follows a worker error and accounts for every outstanding job once.
    worker.once('error', () => {});
    worker.once('exit', () => {
      this.pending.clear();
      metrics.token_accounting_failures += metrics.token_accounting_pending;
      metrics.token_accounting_pending = 0;
      metrics.token_accounting_pending_bytes = 0;
      this.worker = undefined;
    });
    worker.unref();
    return worker;
  }

  close() {
    const worker = this.worker;
    if (!worker) return (this.closing ??= Promise.resolve());
    return (this.closing ??= new Promise<void>((resolve) => {
      worker.ref();
      worker.once('exit', () => resolve());
      worker.postMessage(null);
    }));
  }
}
