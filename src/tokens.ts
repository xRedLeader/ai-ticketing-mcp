import { hash } from 'node:crypto';
import vocabulary from 'js-tiktoken/ranks/o200k_base';

const pieces = new RegExp(vocabulary.pat_str, 'gu');
const longPieceCounts = new Map<string, number>();
const ranks = new Map<string, number>();
for (const line of vocabulary.bpe_ranks.split('\n')) {
  if (!line) continue;
  const [, offset, ...tokens] = line.split(' ');
  // Latin-1 keeps one string index per byte, including partial UTF-8 sequences.
  tokens.forEach((token, i) =>
    ranks.set(Buffer.from(token, 'base64').toString('latin1'), Number(offset) + i),
  );
}

// BPE chooses the lowest rank, breaking ties at the leftmost byte. Only the
// two neighboring pairs change after a merge, even on a very long run.
function countPiece(bytes: string): number {
  const size = bytes.length;
  if (size === 1 || ranks.has(bytes)) return 1;
  const previous = new Int32Array(size);
  const next = new Int32Array(size);
  const rank = new Int32Array(size);
  const heap = new Int32Array(size);
  const position = new Int32Array(size);
  const absent = 0x7fffffff;
  const earlier = (a: number, b: number) => rank[a]! < rank[b]! || (rank[a] === rank[b] && a < b);
  function place(index: number, start: number) {
    heap[index] = start;
    position[start] = index;
  }
  function update(start: number) {
    const right = next[start]!;
    rank[start] = right < size ? (ranks.get(bytes.slice(start, next[right])) ?? absent) : absent;
    let index = position[start]!;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (!earlier(start, heap[parent]!)) break;
      place(index, heap[parent]!);
      index = parent;
    }
    while (2 * index + 1 < size) {
      let child = 2 * index + 1;
      if (child + 1 < size && earlier(heap[child + 1]!, heap[child]!)) child++;
      if (!earlier(heap[child]!, start)) break;
      place(index, heap[child]!);
      index = child;
    }
    place(index, start);
  }
  rank.fill(absent);
  for (let i = 0; i < size; i++) {
    previous[i] = i - 1;
    next[i] = i + 1;
    place(i, i);
  }
  for (let i = 0; i < size - 1; i++) update(i);
  let count = size;
  while (rank[heap[0]!] !== absent) {
    const left = heap[0]!;
    const right = next[left]!;
    const after = next[right]!;
    next[left] = after;
    if (after < size) previous[after] = left;
    next[right] = size;
    update(right);
    update(left);
    if (previous[left]! >= 0) update(previous[left]!);
    count--;
  }
  return count;
}

export function countReferenceTokens(text: string): number {
  let count = 0;
  for (const [piece] of text.matchAll(pieces)) {
    // Independently tokenized runs recur inside otherwise different history pages.
    const key = piece.length >= 1024 ? hash('sha256', piece) : undefined;
    const cached = key && longPieceCounts.get(key);
    if (cached) {
      count += cached;
      continue;
    }
    const tokens = countPiece(/[^\x00-\x7f]/.test(piece) ? Buffer.from(piece).toString('latin1') : piece);
    if (key) {
      if (longPieceCounts.size >= 256) longPieceCounts.delete(longPieceCounts.keys().next().value!);
      longPieceCounts.set(key, tokens);
    }
    count += tokens;
  }
  return count;
}

export function queryExcerpt(text: string, query: string, count = countReferenceTokens): string {
  const terms = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
  const matches = terms.map((term) => new RegExp(term, 'iu').exec(text)?.index ?? -1).filter((at) => at >= 0);
  const at = matches.length ? Math.min(...matches) : 0;
  const before = Array.from(text.slice(Math.max(0, at - 200), at).replace(/^[\uDC00-\uDFFF]/u, '')).slice(
    -100,
  );
  const after = Array.from(text.slice(at, at + 1600).replace(/[\uD800-\uDBFF]$/u, ''));
  let low = 0;
  let high = before.length;
  let prefix = '';
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = before.slice(before.length - middle).join('');
    if (count(candidate) <= 60) {
      prefix = candidate;
      low = middle + 1;
    } else high = middle - 1;
  }
  low = 0;
  high = after.length;
  let excerpt = prefix;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = prefix + after.slice(0, middle).join('');
    if (count(candidate) <= 200) {
      excerpt = candidate;
      low = middle + 1;
    } else high = middle - 1;
  }
  return count(excerpt) <= 200 ? excerpt : '';
}
