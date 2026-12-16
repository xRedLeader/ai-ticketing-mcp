import { createHash } from 'node:crypto';

// Preserve the original canonical byte stream used by receipts and fingerprints.
// Hash in pieces because a context may include large history that will be omitted.
export function digest(value: unknown) {
  const hash = createHash('sha256');
  function append(item: unknown) {
    if (Array.isArray(item)) {
      hash.update('[');
      for (let i = 0; i < item.length; i++) {
        if (i) hash.update(',');
        append(item[i]);
      }
      hash.update(']');
    } else if (item && typeof item === 'object') {
      hash.update('{');
      let first = true;
      for (const [key, entry] of Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) {
        if (entry === undefined) continue;
        if (!first) hash.update(',');
        first = false;
        append(key);
        hash.update(':');
        append(entry);
      }
      hash.update('}');
    } else if (typeof item === 'string' && item.length > 65536) {
      hash.update('"');
      let start = 0;
      while (start < item.length) {
        let end = Math.min(start + 65536, item.length);
        // Keep a surrogate pair together so JSON escaping is independent of chunk boundaries.
        if (end < item.length && (item.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--;
        hash.update(JSON.stringify(item.slice(start, end)).slice(1, -1));
        start = end;
      }
      hash.update('"');
    } else hash.update(JSON.stringify(item) ?? '');
  }
  append(value);
  return hash.digest('hex');
}
