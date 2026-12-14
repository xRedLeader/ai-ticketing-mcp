import { it } from 'node:test';
import assert from 'node:assert/strict';
import { getEncoding } from 'js-tiktoken';
import { countReferenceTokens, queryExcerpt } from '../src/tokens.js';

it('matches ordinary o200k_base encoding across overlapping merges and Unicode boundaries', () => {
  const encoding = getEncoding('o200k_base');
  const samples = [
    '',
    'literal <|endoftext|> <|fim_prefix|> 🧪',
    ' \r\n \t'.repeat(30),
    'a'.repeat(513),
    'abababa'.repeat(75),
    '1234567890'.repeat(20),
    '🧬हिन्दी東京İ e\u0301\ud800 \udfff',
    "I'll I'M they'd we're shouldn't",
  ];
  const alphabet = Array.from('aaabbbggghhhXYZ_+=/ 12\r\n\té🧪証漢ל');
  let seed = 37;
  for (let length = 1; length <= 256; length++) {
    let text = '';
    for (let i = 0; i < length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      text += alphabet[seed % alphabet.length];
    }
    samples.push(text);
  }
  for (const text of samples)
    assert.equal(countReferenceTokens(text), encoding.encode(text, [], []).length, JSON.stringify(text));
});

it('prices long checkpoint runs exactly without rescanning all pairs after each merge', () => {
  // Frozen ordinary o200k_base counts from the slow recovery fixture.
  for (const [index, char, expected] of [
    [318, 'g', 7177],
    [319, 'h', 3597],
  ] as const) {
    const body = ('checkpoint-' + index + '|').padEnd(14336, char);
    const decisions = ['decision-' + index];
    assert.equal(countReferenceTokens(JSON.stringify({ body, decisions })), expected);
    assert.equal(countReferenceTokens('1\n' + JSON.stringify({ body, decisions })), expected + 2);
  }
});

it('counts ordinary special-token strings and centers bounded Unicode excerpts on the query', () => {
  assert.ok(countReferenceTokens('literal <|endoftext|> <|fim_prefix|> 🧪') > 0);
  const text = 'İ'.repeat(1500) + ' target-boundary ' + '🧪'.repeat(500);
  const excerpt = queryExcerpt(text, 'target');
  assert.ok(excerpt.includes('target-boundary'));
  assert.ok(countReferenceTokens(excerpt) <= 200);
  assert.ok(excerpt.isWellFormed());
  assert.equal(queryExcerpt('', 'nothing'), '');
});

it('bounds encoder calls and input windows for an adversarial Unicode prefix', () => {
  const text = '🧬'.repeat(50_000) + 'x target-boundary ' + '🧪'.repeat(2000);
  let calls = 0;
  const excerpt = queryExcerpt(text, 'target', (value) => {
    calls++;
    assert.ok(value.length <= 1800, 'Only a bounded window reaches the encoder.');
    return countReferenceTokens(value);
  });
  assert.ok(calls <= 20, `Expected logarithmic selection; observed ${calls} encoder calls.`);
  assert.ok(excerpt.includes('target-boundary'));
  assert.ok(excerpt.isWellFormed());
  assert.ok(countReferenceTokens(excerpt) <= 200);
});

it('keeps original Unicode match offsets and repairs bounded-window surrogate edges', () => {
  const text = 'İ'.repeat(1000) + '🧬'.repeat(200) + 'x TARGET-boundary ' + '🧪'.repeat(2000);
  const excerpt = queryExcerpt(text, 'target');
  assert.ok(excerpt.includes('TARGET-boundary'));
  assert.ok(excerpt.isWellFormed());
  assert.ok(countReferenceTokens(excerpt) <= 200);
  const literal = queryExcerpt(
    'prefix '.repeat(500) + 'target <|endoftext|> ' + 'suffix '.repeat(500),
    'target',
  );
  assert.ok(literal.includes('target <|endoftext|>'));
  assert.ok(countReferenceTokens(literal) <= 200);
});
