import { ensure } from './contracts.js';
import { serializeSuccessEnvelope } from './envelope.js';

interface Entry {
  readonly text: string;
  readonly bytes: number;
}

// Private to one manifest. Map iteration order runs from least to most recently used.
export class RetainedResponses {
  private readonly entries = new Map<string, Entry>();
  private used = 0;

  constructor(private readonly limit: number) {
    ensure(
      Number.isSafeInteger(limit) && limit >= 0,
      'INVALID_INPUT',
      'maxRetainedBytes must be a nonnegative safe integer.',
    );
  }

  peek(key: string) {
    return this.entries.get(key);
  }

  touch(key: string, entry: Entry | undefined) {
    // A validating read can finish after eviction or replacement of the same key.
    if (entry && this.entries.get(key) === entry) {
      this.entries.delete(key);
      this.entries.set(key, entry);
    }
  }

  delete(key: string) {
    const entry = this.entries.get(key);
    if (entry) {
      this.entries.delete(key);
      this.used -= entry.bytes;
    }
  }

  save(key: string, data: unknown) {
    if (this.limit === 0) return;
    const text = serializeSuccessEnvelope(data);
    const bytes = Buffer.byteLength(key, 'utf8') + Buffer.byteLength(text, 'utf8');
    this.delete(key);
    if (bytes > this.limit) return;
    for (const oldest of this.entries.keys()) {
      if (this.used <= this.limit - bytes) break;
      this.delete(oldest);
    }
    this.entries.set(key, { text, bytes });
    this.used += bytes;
  }

  clear() {
    this.entries.clear();
    this.used = 0;
  }
}
