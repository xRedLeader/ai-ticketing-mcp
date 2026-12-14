export function serializeSuccessEnvelope(data: unknown): string {
  return boundedSuccessEnvelope(data, Infinity)!;
}

export function boundedSuccessEnvelope(data: unknown, maxBytes: number): string | undefined {
  // Normalize first so toJSON, boxed primitives, and undefined retain standard JSON semantics.
  const text = JSON.stringify({ ok: true, data, error: null });
  // Sorting JSON object keys cannot shrink a validated SDK packet.
  if (maxBytes !== Infinity && Buffer.byteLength(text) > maxBytes) return;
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
