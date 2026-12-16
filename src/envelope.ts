import { DomainError } from './contracts.js';

export function serializeSuccessEnvelope(data: unknown): string {
  return boundedSuccessEnvelope(data, Infinity)!;
}

export function boundedSuccessEnvelope(data: unknown, maxBytes: number): string | undefined {
  // Normalize first so toJSON, boxed primitives, and undefined retain standard JSON semantics.
  const text = boundedJson({ ok: true, data, error: null }, maxBytes);
  if (text === undefined) return;
  return JSON.stringify(JSON.parse(text), (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]),
        )
      : value,
  );
}

export const responseByteLimit = 4 * 1024 * 1024;

// Stop before V8 escapes a huge string. Check the exact UTF-8 length before parsing,
// sorting, tokenizing or making the SDK's duplicate representation.
export function boundedJson(value: unknown, maxBytes = responseByteLimit): string | undefined {
  if (maxBytes === Infinity) return JSON.stringify(value);
  const tooLarge = Symbol();
  let remaining = maxBytes;
  try {
    const text = JSON.stringify(value, function (key, item) {
      if (item !== undefined && typeof item !== 'function' && typeof item !== 'symbol') {
        if (!Array.isArray(this)) remaining -= key.length;
        if (typeof item === 'string') remaining -= item.length + 2;
        else remaining--;
        if (remaining < 0) throw tooLarge;
      }
      return item;
    });
    return text !== undefined && Buffer.byteLength(text) <= maxBytes ? text : undefined;
  } catch (error) {
    if (error !== tooLarge) throw error;
    return undefined;
  }
}

export function responseText(data: unknown) {
  const text = boundedSuccessEnvelope(data, responseByteLimit);
  if (text === undefined)
    throw new DomainError(
      'RESPONSE_TOO_LARGE',
      'Result exceeds 4 MiB. Reduce the page limit or request a narrower record. If a single record still exceeds the limit, contact the operator.',
      { max_bytes: responseByteLimit },
    );
  return text;
}
