import assert from 'node:assert/strict';
import { it } from 'node:test';
import { RetainedResponses } from '../src/context-retention.js';
import { serializeSuccessEnvelope } from '../src/envelope.js';

const bytes = (key: string, data: unknown) =>
  Buffer.byteLength(key) + Buffer.byteLength(serializeSuccessEnvelope(data));

it('charges UTF-8 key and envelope bytes, admits exact fits, and validates the budget', () => {
  const key = '审查😀',
    data = { text: '证据🙂' };
  const n = bytes(key, data);
  for (const limit of [0, n - 1, n]) {
    const cache = new RetainedResponses(limit);
    cache.save(key, data);
    assert.equal(cache.peek(key)?.text, limit === n ? serializeSuccessEnvelope(data) : undefined);
  }
  for (const bad of [-1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(() => new RetainedResponses(bad), { code: 'INVALID_INPUT' });
});

it('uses last validated access and never revives evicted or replaced entries on touch', () => {
  const cache = new RetainedResponses(2 * bytes('a', 'x'));
  cache.save('a', 'x');
  cache.save('b', 'x');
  const a = cache.peek('a');
  const b = cache.peek('b');
  cache.touch('a', a);
  cache.save('c', 'x');
  assert.equal(cache.peek('a'), a);
  cache.touch('b', b);
  assert.equal(cache.peek('b'), undefined);
  cache.save('a', 'x');
  cache.touch('c', cache.peek('c'));
  cache.touch('a', a);
  cache.save('d', 'x');
  assert.equal(cache.peek('a'), undefined);
  assert.ok(cache.peek('c'));
});

it('oversized replacements remove only their own key; multi-eviction, clear and deletion release bytes', () => {
  const limit = 3 * bytes('a', 'x');
  const cache = new RetainedResponses(limit);
  for (const k of ['a', 'b', 'c']) cache.save(k, 'x');
  cache.save('a', 'x'.repeat(limit));
  assert.equal(cache.peek('a'), undefined);
  assert.ok(cache.peek('b'));
  assert.ok(cache.peek('c'));
  cache.save('d', 'x');
  const exact = 'x'.repeat(limit - bytes('e', ''));
  cache.save('e', exact);
  for (const k of ['b', 'c', 'd']) assert.equal(cache.peek(k), undefined);
  assert.ok(cache.peek('e'));
  cache.delete('e');
  cache.delete('e');
  cache.save('a', exact);
  assert.ok(cache.peek('a'));
  cache.clear();
  cache.save('b', exact);
  assert.ok(cache.peek('b'));
  assert.equal(cache.peek('a'), undefined);
});
