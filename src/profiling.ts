import {
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rmdir,
  statfs,
  unlink,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { JSONRPCMessage, Transport } from '@modelcontextprotocol/server';

export interface ProfileOptions {
  directory: string;
  build?: string;
  maxFileBytes?: number;
  maxFiles?: number;
  maxQueueBytes?: number;
}
export interface ProfileLimits {
  max_file_bytes: number;
  max_files: number;
  max_queue_bytes: number;
}
export interface ProfileConnection {
  transport: 'stdio' | 'http';
  profile: string;
  actorId?: string;
}
interface RecordBase {
  v: 1;
  seq: number;
  at_ms: number;
  monotonic_ms: number;
  connection_id: string;
}
export interface ProfileMessage extends RecordBase {
  type: 'message';
  transport: ProfileConnection['transport'];
  profile: string;
  actor_id?: string;
  direction: 'incoming' | 'outgoing';
  payload: string;
}
export interface ProfileSendResult extends RecordBase {
  type: 'send_result';
  message_seq: number;
  outcome: 'sent' | 'failed';
}
export type ProfileRecord = ProfileMessage | ProfileSendResult;
export interface ProfileGap {
  from_seq: number;
  to_seq: number;
  count: number;
  reason: 'queue_full' | 'oversize' | 'serialization_error' | 'io_error' | 'closed';
}
export interface ProfileSegment {
  file: string;
  first_seq: number;
  last_seq: number;
  records: number;
  bytes: number;
}
export interface ProfileRun {
  v: 1;
  build?: string;
  run_id: string;
  started_at: string;
  ended_at?: string;
  status: 'open' | 'closed' | 'error';
  limits: ProfileLimits;
  counters: Record<string, number>;
  last_sequence: number;
  gaps: ProfileGap[];
  gap_ranges_omitted: number;
  segments: ProfileSegment[];
  error_codes?: string[];
}
export interface ProfileRecorder {
  readonly runDirectory: string;
  readonly metrics: Record<string, number>;
  wrapTransport(transport: Transport, connection: ProfileConnection): Transport;
  close(): Promise<void>;
}

const defaults: ProfileLimits = {
  max_file_bytes: 8 * 1024 * 1024,
  max_files: 8,
  max_queue_bytes: 16 * 1024 * 1024,
};
const managedRun = /^run-\d+-\d+-[0-9a-f-]{36}$/;
const manifestBytes = 256 * 1024;
function diskReservation(fileBytes: number, files: number) {
  const bytes = fileBytes * files + 2 * manifestBytes;
  if (
    !Number.isSafeInteger(fileBytes) ||
    fileBytes <= 0 ||
    !Number.isSafeInteger(files) ||
    files <= 0 ||
    files > 128 ||
    !Number.isSafeInteger(bytes)
  )
    throw new Error('INVALID_LIMITS');
  return bytes;
}
type Queued = { bytes: Buffer; seq: number; message: boolean };
class Recorder implements ProfileRecorder {
  readonly runDirectory: string;
  readonly metrics = {
    profile_records_seen: 0,
    profile_records_written: 0,
    profile_records_dropped: 0,
    profile_records_evicted: 0,
    profile_messages_seen: 0,
    profile_messages_written: 0,
    profile_bytes_written: 0,
    profile_bytes_evicted: 0,
    profile_segments_evicted: 0,
    profile_queue_bytes: 0,
    profile_peak_queue_bytes: 0,
    profile_capture_errors: 0,
  };
  private readonly run: Omit<ProfileRun, 'counters'>;
  private readonly errors = new Set<string>();
  private queue: (Queued | undefined)[] = [];
  private head = 0;
  private handle?: FileHandle;
  private segmentNumber = 0;
  private writing?: Promise<void>;
  private manifesting: Promise<void> = Promise.resolve();
  private closing?: Promise<void>;
  private ended = false;
  private disabled = false;
  private dirty = false;

  constructor(options: ProfileOptions) {
    const id = randomUUID();
    this.runDirectory = join(resolve(options.directory), `run-${Date.now()}-${process.pid}-${id}`);
    this.run = {
      v: 1,
      ...(options.build && /^[0-9a-f]{7,64}$/.test(options.build) ? { build: options.build } : {}),
      run_id: id,
      started_at: new Date().toISOString(),
      status: 'open',
      limits: {
        max_file_bytes: options.maxFileBytes ?? defaults.max_file_bytes,
        max_files: options.maxFiles ?? defaults.max_files,
        max_queue_bytes: options.maxQueueBytes ?? defaults.max_queue_bytes,
      },
      last_sequence: 0,
      gaps: [],
      gap_ranges_omitted: 0,
      segments: [],
    };
  }
  async initialize() {
    try {
      if (!Object.values(this.run.limits).every((value) => Number.isSafeInteger(value) && value > 0))
        throw new Error('INVALID_LIMITS');
      await mkdir(dirname(this.runDirectory), { recursive: true, mode: 0o700 });
      await mkdir(this.runDirectory, { mode: 0o700 });
      await this.manifest();
    } catch {
      this.fail('INITIALIZATION_FAILED');
      this.disabled = true;
    }
  }
  private fail(code: string) {
    this.metrics.profile_capture_errors++;
    const first = !this.errors.has(code);
    this.errors.add(code);
    this.run.status = 'error';
    this.dirty = true;
    if (first) {
      try {
        // Bypass Writable error events so even a broken diagnostic sink stays fail-open.
        fs.write(2, JSON.stringify({ level: 'warn', event: 'profiling_error', code }) + '\n', () => {});
      } catch {
        /* Diagnostics must not change transport behavior. */
      }
    }
  }
  private gap(seq: number, reason: ProfileGap['reason']) {
    this.metrics.profile_records_dropped++;
    const last = this.run.gaps.at(-1);
    if (last?.reason === reason && last.to_seq + 1 === seq) {
      last.to_seq = seq;
      last.count++;
    } else {
      this.run.gaps.push({ from_seq: seq, to_seq: seq, count: 1, reason });
      if (this.run.gaps.length > 256) {
        this.run.gaps.shift();
        this.run.gap_ranges_omitted++;
      }
    }
    this.dirty = true;
  }
  private record(connectionId: string, message: boolean, fields: () => object): number {
    const seq = ++this.run.last_sequence;
    this.metrics.profile_records_seen++;
    if (message) this.metrics.profile_messages_seen++;
    try {
      if (this.ended || this.disabled) {
        this.gap(seq, this.ended ? 'closed' : 'io_error');
        if (this.ended) this.fail('CAPTURE_AFTER_CLOSE');
      } else {
        const bytes = Buffer.from(
          JSON.stringify({
            v: 1,
            seq,
            at_ms: Date.now(),
            monotonic_ms: performance.now(),
            connection_id: connectionId,
            ...fields(),
          }) + '\n',
        );
        if (bytes.length > this.run.limits.max_file_bytes) this.gap(seq, 'oversize');
        else if (this.metrics.profile_queue_bytes + bytes.length > this.run.limits.max_queue_bytes)
          this.gap(seq, 'queue_full');
        else {
          this.queue.push({ bytes, seq, message });
          this.metrics.profile_queue_bytes += bytes.length;
          this.metrics.profile_peak_queue_bytes = Math.max(
            this.metrics.profile_peak_queue_bytes,
            this.metrics.profile_queue_bytes,
          );
          this.dirty = true;
        }
      }
    } catch {
      this.gap(seq, 'serialization_error');
      this.fail('SERIALIZATION_FAILED');
    }
    this.schedule();
    return seq;
  }
  private schedule() {
    if (this.writing || this.disabled) return;
    this.writing = this.drain()
      .catch(() => {
        this.fail('WRITE_FAILED');
        this.disabled = true;
      })
      .finally(() => {
        this.writing = undefined;
        if (!this.disabled && (this.head < this.queue.length || this.dirty)) this.schedule();
      });
  }
  private async manifest() {
    this.dirty = false;
    const data: ProfileRun = {
      ...this.run,
      counters: { ...this.metrics },
      ...(this.errors.size ? { error_codes: [...this.errors] } : {}),
    };
    const path = join(this.runDirectory, 'run.json');
    const text = JSON.stringify(data, null, 2) + '\n';
    // A late transport callback can publish a manifest while close is publishing its final one.
    this.manifesting = this.manifesting
      .catch(() => {})
      .then(async () => {
        await writeFile(path + '.tmp', text, { mode: 0o600 });
        await rename(path + '.tmp', path);
      });
    return this.manifesting;
  }
  private async nextSegment(seq: number) {
    await this.handle?.close();
    this.handle = undefined;
    if (this.run.segments.length === this.run.limits.max_files) {
      const evicted = this.run.segments[0]!;
      await unlink(join(this.runDirectory, evicted.file));
      this.run.segments.shift();
      this.metrics.profile_records_evicted += evicted.records;
      this.metrics.profile_bytes_evicted += evicted.bytes;
      this.metrics.profile_segments_evicted++;
    }
    const file = `events-${String(++this.segmentNumber).padStart(6, '0')}.jsonl`;
    this.handle = await open(join(this.runDirectory, file), 'wx', 0o600);
    this.run.segments.push({ file, first_seq: seq, last_seq: seq, records: 0, bytes: 0 });
  }
  private async drain() {
    try {
      while (this.head < this.queue.length) {
        const first = this.queue[this.head]!;
        const current = this.run.segments.at(-1);
        if (!current || current.bytes + first.bytes.length > this.run.limits.max_file_bytes)
          await this.nextSegment(first.seq);
        const segment = this.run.segments.at(-1)!;
        // Drain the current burst without copying payloads or crossing a rotation boundary.
        const buffers = [first.bytes];
        let size = first.bytes.length;
        while (buffers.length < 64 && this.head + buffers.length < this.queue.length) {
          const next = this.queue[this.head + buffers.length]!.bytes;
          if (segment.bytes + size + next.length > this.run.limits.max_file_bytes) break;
          buffers.push(next);
          size += next.length;
        }
        let { bytesWritten } =
          buffers.length === 1 ? await this.handle!.write(first.bytes) : await this.handle!.writev(buffers);
        if (!bytesWritten) throw new Error('WRITE_FAILED');
        while (bytesWritten > 0) {
          const item = this.queue[this.head]!;
          // A short write can stop inside a record. Credit only complete records.
          while (bytesWritten < item.bytes.length) {
            const rest = await this.handle!.write(item.bytes, bytesWritten);
            if (!rest.bytesWritten) throw new Error('WRITE_FAILED');
            bytesWritten += rest.bytesWritten;
          }
          bytesWritten -= item.bytes.length;
          segment.bytes += item.bytes.length;
          segment.last_seq = item.seq;
          segment.records++;
          this.metrics.profile_records_written++;
          if (item.message) this.metrics.profile_messages_written++;
          this.metrics.profile_bytes_written += item.bytes.length;
          this.metrics.profile_queue_bytes -= item.bytes.length;
          this.queue[this.head] = undefined;
          this.head++;
        }
        if (this.head >= 1024 && this.head * 2 >= this.queue.length) {
          this.queue = this.queue.slice(this.head);
          this.head = 0;
        }
      }
      this.queue = [];
      this.head = 0;
      await this.manifest();
    } catch {
      this.fail('WRITE_FAILED');
      this.disabled = true;
      // The partially written record and queued tail are incomplete even if a prefix reached disk.
      for (; this.head < this.queue.length; this.head++) this.gap(this.queue[this.head]!.seq, 'io_error');
      this.queue = [];
      this.head = 0;
      this.metrics.profile_queue_bytes = 0;
      await this.handle?.close().catch(() => {});
      this.handle = undefined;
      await this.manifest().catch(() => {
        this.fail('MANIFEST_FAILED');
      });
    }
  }
  wrapTransport(transport: Transport, info: ProfileConnection): Transport {
    const id = randomUUID();
    const capture = (direction: ProfileMessage['direction'], message: JSONRPCMessage) =>
      this.record(id, true, () => ({
        type: 'message',
        transport: info.transport,
        profile: info.profile,
        ...(info.actorId ? { actor_id: info.actorId } : {}),
        direction,
        payload: JSON.stringify(message),
      }));
    const originalMessage = transport.onmessage,
      originalClose = transport.onclose,
      originalError = transport.onerror;
    const wrapped: Transport = {
      start: () => transport.start(),
      send: async (message, options) => {
        const messageSeq = capture('outgoing', message);
        try {
          await transport.send(message, options);
          this.record(id, false, () => ({ type: 'send_result', message_seq: messageSeq, outcome: 'sent' }));
        } catch (error) {
          this.record(id, false, () => ({ type: 'send_result', message_seq: messageSeq, outcome: 'failed' }));
          throw error;
        }
      },
      close: () => transport.close(),
      get sessionId() {
        return transport.sessionId;
      },
      set sessionId(value) {
        transport.sessionId = value;
      },
      get hasPerRequestStream() {
        return transport.hasPerRequestStream;
      },
    };
    if (transport.setProtocolVersion)
      wrapped.setProtocolVersion = transport.setProtocolVersion.bind(transport);
    if (transport.setSupportedProtocolVersions)
      wrapped.setSupportedProtocolVersions = transport.setSupportedProtocolVersions.bind(transport);
    transport.onmessage = (message, extra) => {
      capture('incoming', message);
      originalMessage?.call(transport, message, extra);
      wrapped.onmessage?.(message, extra);
    };
    transport.onclose = () => {
      originalClose?.call(transport);
      wrapped.onclose?.();
    };
    transport.onerror = (error) => {
      this.fail('TRANSPORT_ERROR');
      this.schedule();
      originalError?.call(transport, error);
      wrapped.onerror?.(error);
    };
    return wrapped;
  }
  close(): Promise<void> {
    return (this.closing ??= (async () => {
      this.ended = true;
      this.schedule();
      while (this.writing) await this.writing;
      await this.handle?.close().catch(() => {
        this.fail('CLOSE_FAILED');
      });
      this.handle = undefined;
      this.run.ended_at = new Date().toISOString();
      if (this.run.status !== 'error') this.run.status = 'closed';
      await this.manifest().catch(() => {
        this.fail('MANIFEST_FAILED');
      });
      while (this.writing) await this.writing;
    })().catch(() => {
      this.fail('CLOSE_FAILED');
    }));
  }
}
export async function createProfileRecorder(options: ProfileOptions): Promise<ProfileRecorder> {
  const recorder = new Recorder(options);
  await recorder.initialize();
  return recorder;
}

async function retainedReservation(root: string, quota: number, nextBytes: number, measure: boolean) {
  let reserved = 0,
    openReservation = 0,
    size = 0,
    runs = 0;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!managedRun.test(entry.name)) continue;
    if (!entry.isDirectory()) throw new Error('INVALID_CAPTURE_DIRECTORY');
    const folder = join(root, entry.name);
    const file = await open(join(folder, 'run.json'), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    let closed = false;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > manifestBytes) throw new Error('INVALID_CAPTURE_MANIFEST');
      const run = JSON.parse(await file.readFile('utf8')) as ProfileRun;
      const maximum = diskReservation(run.limits.max_file_bytes, run.limits.max_files);
      // A drained recorder keeps its error status for analysis but can no longer append segments.
      closed =
        (run.status === 'closed' || run.status === 'error') &&
        typeof run.ended_at === 'string' &&
        Date.parse(run.ended_at) >= Date.parse(run.started_at);
      reserved += closed ? 2 * manifestBytes : maximum;
      // An open recorder may rotate before admission completes. Reserve its whole remaining window.
      if (!closed) openReservation += maximum;
    } finally {
      await file.close();
    }
    runs++;
    if (measure || closed) {
      for (const item of await readdir(folder)) {
        const stat = await lstat(join(folder, item));
        if (!stat.isFile()) throw new Error('INVALID_CAPTURE_DIRECTORY');
        size += stat.size;
        if (closed && item !== 'run.json' && item !== 'run.json.tmp') reserved += stat.size;
      }
    }
    if (!measure && reserved + nextBytes > quota) throw new Error('CAPTURE_QUOTA');
  }
  return { runs, reserved_bytes: reserved, open_reservation_bytes: openReservation, file_bytes: size };
}

/** Read-only point-in-time estimate. Admission repeats the quota check under its lock. */
export async function profileCapacity(options: ProfileOptions, quota: number | null) {
  const root = resolve(options.directory);
  const next = diskReservation(
    options.maxFileBytes ?? defaults.max_file_bytes,
    options.maxFiles ?? defaults.max_files,
  );
  let totals = { runs: 0, reserved_bytes: 0, open_reservation_bytes: 0, file_bytes: 0 };
  let volume = root;
  try {
    await lstat(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    while (!fs.existsSync(volume) && dirname(volume) !== volume) volume = dirname(volume);
  }
  if (volume === root) totals = await retainedReservation(root, Infinity, next, true);
  await fs.promises.access(volume, fs.constants.W_OK);
  const { bavail, bsize } = await statfs(volume);
  const free = bavail * bsize;
  const reason = fs.existsSync(join(root, '.capture-admission'))
    ? 'CAPTURE_ADMISSION_BUSY'
    : quota !== null && next + totals.reserved_bytes > quota
      ? 'CAPTURE_QUOTA'
      : free < next + totals.open_reservation_bytes
        ? 'CAPTURE_DISK_SPACE'
        : null;
  return {
    ...totals,
    next_run_bytes: next,
    quota_bytes: quota,
    free_bytes: free,
    ready: reason === null,
    reason,
  };
}

/** Reserve a whole run so simultaneous CLI processes cannot overbook the shared capture directory. */
export async function createManagedProfileRecorder(
  options: ProfileOptions,
  maxRetainedBytes: number,
): Promise<ProfileRecorder> {
  const root = resolve(options.directory);
  const lock = join(root, '.capture-admission');
  const bytes = diskReservation(
    options.maxFileBytes ?? defaults.max_file_bytes,
    options.maxFiles ?? defaults.max_files,
  );
  await mkdir(root, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + 2000;
  while (true) {
    try {
      await mkdir(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (Date.now() >= deadline) throw new Error('CAPTURE_ADMISSION_BUSY');
      await delay(25);
    }
  }
  try {
    if (bytes > maxRetainedBytes) throw new Error('CAPTURE_QUOTA');
    const retained = await retainedReservation(root, maxRetainedBytes, bytes, false);
    const { bavail, bsize } = await statfs(root);
    if (bavail * bsize < bytes + retained.open_reservation_bytes) throw new Error('CAPTURE_DISK_SPACE');
    return await createProfileRecorder(options);
  } finally {
    await rmdir(lock);
  }
}
