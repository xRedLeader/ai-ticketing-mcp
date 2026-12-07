import { it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fstatSync } from 'node:fs';
import {
  appendFile,
  cp,
  mkdtemp,
  mkdir,
  open,
  readFile,
  rm,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { diagnoseProfile } from '../src/profile-report.js';
import { rollupProfiles } from '../src/profile-rollup.js';

const message = (seq: number, direction: 'incoming' | 'outgoing', rpc: any, extra: any = {}) => ({
  v: 1,
  type: 'message',
  seq,
  at_ms: 1000 + seq,
  monotonic_ms: seq,
  connection_id: 'PRIVATE_CONNECTION',
  transport: 'http',
  profile: 'worker',
  direction,
  payload: JSON.stringify(rpc),
  ...extra,
});
const request = (seq: number, id: string | number = seq, extra: any = {}) =>
  message(
    seq,
    'incoming',
    {
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: 'ticket_get', arguments: { body: 'PRIVATE_CONTENT' } },
    },
    extra,
  );
const response = (seq: number, id: string | number, body: any = { result: {} }, extra: any = {}) =>
  message(seq, 'outgoing', { jsonrpc: '2.0', id, ...body }, extra);
const sent = (seq: number, messageSeq: number, outcome = 'sent', extra: any = {}) => ({
  v: 1,
  type: 'send_result',
  seq,
  at_ms: 1000 + seq,
  monotonic_ms: seq,
  connection_id: 'PRIVATE_CONNECTION',
  message_seq: messageSeq,
  outcome,
  ...extra,
});
const pair = [request(1), response(2, 1), sent(3, 2)];
async function capture(
  records: any[],
  work: (fixture: {
    root: string;
    directory: string;
    events: string;
    manifest: any;
    save: () => Promise<void>;
  }) => Promise<void>,
  modify: (meta: any) => void = () => {},
) {
  const root = await mkdtemp(join(tmpdir(), 'profile-live-test-'));
  const directory = join(root, 'run-active'),
    events = join(directory, 'events-000001.jsonl');
  await mkdir(directory);
  const text = records.map((record) => JSON.stringify(record) + '\n').join('');
  const messages = records.filter((record) => record.type === 'message').length;
  const manifest: any = {
    v: 1,
    build: 'a'.repeat(40),
    run_id: randomUUID(),
    started_at: '2026-11-18T00:00:00.000Z',
    status: 'open',
    last_sequence: records.length,
    limits: { max_file_bytes: 512 * 1024 * 1024, max_files: 8, max_queue_bytes: 16 * 1024 * 1024 },
    counters: {
      profile_records_seen: records.length,
      profile_records_written: records.length,
      profile_records_dropped: 0,
      profile_records_evicted: 0,
      profile_messages_seen: messages,
      profile_messages_written: messages,
      profile_bytes_written: Buffer.byteLength(text),
      profile_bytes_evicted: 0,
      profile_segments_evicted: 0,
      profile_queue_bytes: 0,
      profile_peak_queue_bytes: Buffer.byteLength(text),
      profile_capture_errors: 0,
    },
    gaps: [],
    gap_ranges_omitted: 0,
    error_codes: [],
    segments: records.length
      ? [
          {
            file: 'events-000001.jsonl',
            first_seq: 1,
            last_seq: records.length,
            records: records.length,
            bytes: Buffer.byteLength(text),
          },
        ]
      : [],
  };
  modify(manifest);
  const save = () => writeFile(join(directory, 'run.json'), JSON.stringify(manifest));
  try {
    await writeFile(events, text);
    await save();
    await work({ root, directory, events, manifest, save });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
function addRecords(meta: any, records: any[]) {
  const text = records.map((record) => JSON.stringify(record) + '\n').join('');
  const messages = records.filter((record) => record.type === 'message').length;
  meta.last_sequence += records.length;
  meta.counters.profile_records_seen += records.length;
  meta.counters.profile_records_written += records.length;
  meta.counters.profile_messages_seen += messages;
  meta.counters.profile_messages_written += messages;
  meta.counters.profile_bytes_written += Buffer.byteLength(text);
  meta.segments[0].last_seq += records.length;
  meta.segments[0].records += records.length;
  meta.segments[0].bytes += Buffer.byteLength(text);
  return text;
}

it('counts only verified incoming pairs and keeps error/result labels and omission reasons', async () => {
  await capture(
    [
      ...pair,
      request(4),
      response(5, 4, { error: { code: -32600, message: 'PRIVATE_ERROR' } }),
      sent(6, 5),
      request(7),
      response(8, 7, { result: { isError: true } }),
      sent(9, 8),
      request(10),
      response(11, 10),
      sent(12, 11, 'failed'),
      request(13),
      response(14, 13),
      request(15),
      message(16, 'outgoing', { jsonrpc: '2.0', id: 16, method: 'ping' }),
      sent(17, 16),
      message(18, 'incoming', { jsonrpc: '2.0', id: 16, result: {} }),
    ],
    async ({ directory }) => {
      const report = await diagnoseProfile(directory);
      assert.equal(report.included, true);
      assert.equal(report.verified_matched_sent_pairs, 3);
      assert.deepEqual(report.omissions, { failed_sends: 1, pending_sends: 1, unanswered_requests: 1 });
      assert.deepEqual(report.groups.map((row) => row.response_kind).sort(), [
        'result',
        'rpc_error',
        'tool_error',
      ]);
      assert.equal(
        report.groups.reduce((sum, row) => sum + row.verified_matched_sent_pairs, 0),
        3,
      );
      assert.doesNotMatch(JSON.stringify(report), /PRIVATE_/);
    },
  );
});

it('refreshes active and transport-error diagnostics without changing frozen totals or caching mutable runs', async () => {
  await capture(pair, async ({ root, directory, events, manifest, save }) => {
    const checkpoint = join(root, 'checkpoint.sqlite');
    const first = await rollupProfiles(root, checkpoint);
    assert.equal(first.runs.open, 1);
    assert.equal(first.diagnostics.totals.verified_matched_sent_pairs, 1);
    assert.equal(first.totals.requests, 0);
    assert.deepEqual(first.groups, []);
    assert.deepEqual(first.revisions, {});
    const next = [request(4), response(5, 4), sent(6, 5)];
    await appendFile(events, addRecords(manifest, next));
    manifest.status = 'error';
    manifest.error_codes = ['TRANSPORT_ERROR'];
    manifest.counters.profile_capture_errors = 1;
    await save();
    const second = await rollupProfiles(root, checkpoint);
    assert.equal(second.runs.error, 1);
    assert.equal(second.diagnostics.totals.verified_matched_sent_pairs, 2);
    assert.deepEqual(second.totals, first.totals);
    const db = new DatabaseSync(checkpoint);
    try {
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM profile_runs_v3').get()!.n, 0);
    } finally {
      db.close();
    }
    manifest.status = 'closed';
    manifest.error_codes = [];
    manifest.counters.profile_capture_errors = 0;
    manifest.ended_at = '2026-11-18T00:01:00.000Z';
    await save();
    const closed = await rollupProfiles(root, checkpoint);
    assert.equal(closed.totals.requests, 2);
    assert.equal(closed.diagnostics.runs.scanned, 0);
    assert.equal(closed.diagnostics.totals.verified_matched_sent_pairs, 0);
    assert.equal((await diagnoseProfile(directory)).included, false);
  });
});

it('rejects invalid, gapped, evicted and unsupported-error manifests', async () => {
  const cases: [string, (meta: any) => void][] = [
    [
      'invalid_capture_manifest',
      (m) => {
        m.counters.profile_bytes_written = -1;
      },
    ],
    [
      'invalid_capture_manifest',
      (m) => {
        m.started_at = 'invalid';
      },
    ],
    [
      'invalid_segment_manifest',
      (m) => {
        m.segments[0].file = '../private.jsonl';
      },
    ],
    [
      'invalid_segment_manifest',
      (m) => {
        m.segments[0].first_seq = 2;
      },
    ],
    [
      'recorded_gaps',
      (m) => {
        m.counters.profile_records_dropped = 1;
      },
    ],
    [
      'recorded_gaps',
      (m) => {
        m.gap_ranges_omitted = 1;
      },
    ],
    [
      'evicted_capture',
      (m) => {
        m.counters.profile_records_evicted = 1;
      },
    ],
    [
      'capture_counter_mismatch',
      (m) => {
        m.counters.profile_messages_written = 1;
      },
    ],
    [
      'capture_counter_mismatch',
      (m) => {
        m.last_sequence++;
      },
    ],
    [
      'unsupported_capture_error',
      (m) => {
        m.status = 'error';
        m.error_codes = ['WRITE_FAILED'];
        m.counters.profile_capture_errors = 1;
      },
    ],
    [
      'diagnostic_limit_exceeded',
      (m) => {
        m.segments[0].bytes = 512 * 1024 * 1024 + 1;
        m.limits.max_file_bytes++;
      },
    ],
  ];
  for (const [reason, modify] of cases)
    await capture(
      pair,
      async ({ directory }) => {
        const report = await diagnoseProfile(directory);
        assert.equal(report.included, false, reason);
        assert.deepEqual(report.reasons, [reason]);
        assert.equal(report.verified_matched_sent_pairs, 0);
        assert.deepEqual(report.groups, []);
      },
      modify,
    );
});

it('rejects corrupt events, ambiguous RPC correlation and invalid send receipts', async () => {
  const cases: [string, any[]][] = [
    ['ambiguous_calls', [request(1), request(2, 1), response(3, 1), sent(4, 3)]],
    ['ambiguous_calls', [...pair, response(4, 1), sent(5, 4)]],
    ['ambiguous_sends', [...pair, sent(4, 2)]],
    ['invalid_send_result', [request(1), response(2, 1), sent(3, 2, 'sent', { connection_id: 'OTHER' })]],
    ['invalid_send_result', [request(1), response(2, 1), sent(3, 2, 'sent', { monotonic_ms: 1 })]],
    ['invalid_response_pair', [request(1), response(2, 1, undefined, { profile: 'executor' }), sent(3, 2)]],
    ['invalid_record_sequences', [request(1), response(1, 1), sent(3, 1)]],
    ['malformed_messages', [message(1, 'incoming', { jsonrpc: '2.0', id: 1, method: 'ping', result: {} })]],
    ['malformed_messages', [request(1), response(2, 1, { error: null }), sent(3, 2)]],
    ['malformed_messages', [request(1), response(2, 1, { error: { code: -32603 } }), sent(3, 2)]],
    ['malformed_messages', [request(1), response(2, 1, { result: 42 }), sent(3, 2)]],
    ['malformed_records', [{ ...request(1), v: 2 }]],
  ];
  for (const [reason, records] of cases)
    await capture(records, async ({ directory }) => {
      const report = await diagnoseProfile(directory);
      assert.equal(report.included, false, reason);
      assert.deepEqual(report.reasons, [reason]);
      assert.equal(report.verified_matched_sent_pairs, 0);
    });
  await capture(pair, async ({ directory, events }) => {
    const bytes = await readFile(events);
    bytes[10] = 0xff;
    await writeFile(events, bytes);
    assert.deepEqual((await diagnoseProfile(directory)).reasons, ['invalid_segment_utf8']);
  });
});

it('keeps valid errors without a known request ID out of verified pair counts', async () => {
  const error = { code: -32700, message: 'Parse error' };
  await capture(
    [
      ...pair,
      message(4, 'outgoing', { jsonrpc: '2.0', id: null, error }),
      sent(5, 4),
      message(6, 'outgoing', { jsonrpc: '2.0', error }),
      sent(7, 6),
    ],
    async ({ directory }) => {
      const report = await diagnoseProfile(directory);
      assert.equal(report.included, true);
      assert.equal(report.verified_matched_sent_pairs, 1);
    },
  );
});

it('correlates reused IDs, typed IDs, and connections without exposing identifiers', async () => {
  await capture(
    [
      ...pair,
      request(4, 1),
      response(5, 1),
      sent(6, 5),
      request(7, '1'),
      request(8, 1),
      response(9, '1'),
      sent(10, 9),
      response(11, 1),
      sent(12, 11),
      request(13, 1, { connection_id: 'OTHER' }),
      response(14, 1, undefined, { connection_id: 'OTHER' }),
      sent(15, 14, 'sent', { connection_id: 'OTHER' }),
    ],
    async ({ directory }) => {
      const report = await diagnoseProfile(directory);
      assert.equal(report.included, true);
      assert.equal(report.verified_matched_sent_pairs, 5);
      assert.deepEqual(report.omissions, {});
    },
  );
});

it('deduplicates identical diagnostic snapshots and excludes conflicting copies', async () => {
  await capture(pair, async ({ root, directory }) => {
    const copy = join(root, 'run-copy');
    await cp(directory, copy, { recursive: true });
    const first = await rollupProfiles(root, ':memory:');
    assert.equal(first.diagnostics.runs.duplicate_copies, 1);
    assert.equal(first.diagnostics.totals.verified_matched_sent_pairs, 1);
    const path = join(copy, 'events-000001.jsonl');
    await writeFile(path, (await readFile(path, 'utf8')).replaceAll('PRIVATE_CONTENT', 'CHANGED_CONTENT'));
    const second = await rollupProfiles(root, ':memory:');
    assert.equal(second.diagnostics.runs.conflicting_copies, 1);
    assert.equal(second.diagnostics.runs.excluded, 2);
    assert.equal(second.diagnostics.totals.verified_matched_sent_pairs, 0);
    await writeFile(path, (await readFile(path, 'utf8')).replace('"v":1', '"v":2'));
    const corrupt = await rollupProfiles(root, ':memory:');
    assert.equal(corrupt.diagnostics.runs.excluded, 2);
    assert.equal(corrupt.diagnostics.totals.verified_matched_sent_pairs, 0);
  });
});

it('reads only a complete declared prefix when newer bytes include a partial line', async () => {
  await capture([...pair, request(4), response(5, 4)], async ({ directory, events }) => {
    await appendFile(events, JSON.stringify(sent(6, 5)) + '\n{"partial":');
    const report = await diagnoseProfile(directory);
    assert.equal(report.included, true);
    assert.equal(report.verified_matched_sent_pairs, 1);
    assert.deepEqual(report.omissions, { pending_sends: 1 });
    assert.equal(report.records, 5);
  });
});

it('rejects declared partial lines, oversized manifests and non-file segments', async () => {
  await capture(pair, async ({ directory, events, manifest, save }) => {
    const bytes = await readFile(events);
    await writeFile(events, bytes.subarray(0, -1));
    manifest.counters.profile_bytes_written--;
    manifest.segments[0].bytes--;
    await save();
    assert.deepEqual((await diagnoseProfile(directory)).reasons, ['unterminated_segment']);
  });
  await capture(pair, async ({ root, directory }) => {
    await writeFile(join(directory, 'run.json'), ' '.repeat(256 * 1024 + 1));
    assert.deepEqual((await diagnoseProfile(directory)).reasons, ['invalid_capture_manifest']);
    assert.equal((await rollupProfiles(root, ':memory:')).runs.unreadable, 1);
  });
  await capture(pair, async ({ directory, events }) => {
    await rm(events);
    await mkdir(events);
    assert.deepEqual((await diagnoseProfile(directory)).reasons, ['invalid_capture_file']);
  });
});

it('allows concurrent append but rejects rewritten or evicted prefixes', async (t) => {
  for (const mode of ['append', 'rewrite', 'evict'])
    await capture(pair, async ({ directory, events, manifest, save }) => {
      const probe = await open(events, 'r');
      const proto = Object.getPrototypeOf(probe),
        inode = (await probe.stat({ bigint: true })).ino;
      await probe.close();
      const original = proto.read;
      let changed = false;
      t.mock.method(proto, 'read', async function (this: FileHandle, ...args: any[]) {
        const target = fstatSync(this.fd, { bigint: true }).ino === inode;
        const result = await original.apply(this, args);
        if (target && !changed) {
          changed = true;
          if (mode === 'append')
            await appendFile(events, addRecords(manifest, [request(4), response(5, 4), sent(6, 5)]));
          if (mode === 'rewrite')
            await writeFile(
              events,
              (await readFile(events, 'utf8')).replace('PRIVATE_CONTENT', 'CHANGED_CONTENT'),
            );
          if (mode === 'evict') manifest.counters.profile_records_evicted = 1;
          await save();
        }
        return result;
      });
      try {
        const report = await diagnoseProfile(directory);
        assert.equal(changed, true);
        if (mode === 'append') {
          assert.equal(report.included, true);
          assert.equal(report.verified_matched_sent_pairs, 1);
          assert.equal(report.records, 3);
        } else {
          assert.equal(report.included, false, mode);
          assert.equal(report.verified_matched_sent_pairs, 0);
          assert.deepEqual(report.reasons, [
            mode === 'rewrite' ? 'capture_changed_during_scan' : 'evicted_capture',
          ]);
        }
      } finally {
        t.mock.restoreAll();
      }
    });
});

it('streams more than 165 MiB under a 128 MiB V8 heap without tokenization', async () => {
  await capture(pair, async ({ directory, events, manifest, save }) => {
    const padding = 'x'.repeat(1024 * 1024);
    for (let seq = 4; seq < 170; seq++) {
      const event = message(seq, 'incoming', {
        jsonrpc: '2.0',
        method: 'notifications/message',
        params: { padding },
      });
      await appendFile(events, addRecords(manifest, [event]));
    }
    await save();
    assert.ok(manifest.counters.profile_bytes_written > 165 * 1024 * 1024);
    const script =
      "import {diagnoseProfile} from './src/profile-report.ts'; console.log(JSON.stringify(await diagnoseProfile(process.argv[1])))";
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--max-old-space-size=128', '--import', 'tsx', '--input-type=module', '-e', script, directory],
      { cwd: process.cwd(), maxBuffer: 64 * 1024 },
    );
    const report = JSON.parse(stdout);
    assert.equal(report.included, true);
    assert.equal(report.verified_matched_sent_pairs, 1);
    assert.equal(report.bytes, manifest.counters.profile_bytes_written);
  });
});
