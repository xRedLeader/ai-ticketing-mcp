import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digest } from '../src/digest.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createMcpServer } from '../src/mcp.js';
import { createSqliteAdapters } from '../src/adapters/sqlite.js';
import { fixture, hasCode } from '../src/testing/contracts.js';
import {
  responseText,
  responseByteLimit,
  boundedSuccessEnvelope,
  serializeSuccessEnvelope,
} from '../src/envelope.js';

test('fingerprinting preserves existing canonical bytes without stringifying an oversized field', (t) => {
  const text = 'x'.repeat(65535) + '😀' + '\n"\\雪'.repeat(50000) + '\ud800';
  const expected = createHash('sha256')
    .update(JSON.stringify({ a: [null, text, { a: false, b: 2 }], z: 1 }))
    .digest('hex');
  const stringify = JSON.stringify;
  let largest = 0;
  const spy = t.mock.method(JSON, 'stringify', (value: unknown) => {
    if (typeof value === 'string') largest = Math.max(largest, value.length);
    return stringify(value);
  });
  try {
    assert.equal(digest({ z: 1, ignored: undefined, a: [null, text, { b: 2, a: false }] }), expected);
  } finally {
    spy.mock.restore();
  }
  assert.ok(largest <= 65536);
});

test('canonical limit counts escaping, UTF-8 and envelope bytes, and stops before later fields', () => {
  assert.equal(
    boundedSuccessEnvelope(
      {
        ['k'.repeat(responseByteLimit + 1)]: true,
        get later() {
          throw Error('visited past oversized key');
        },
      },
      responseByteLimit,
    ),
    undefined,
  );
  const special = '雪😀"\\\n';
  const n = responseByteLimit - Buffer.byteLength(serializeSuccessEnvelope(special));
  const exact = special + 'x'.repeat(n);
  assert.equal(Buffer.byteLength(responseText(exact)), responseByteLimit);
  assert.throws(() => responseText(exact + 'x'), hasCode('RESPONSE_TOO_LARGE'));
  assert.equal(
    boundedSuccessEnvelope(
      {
        early: 'x'.repeat(responseByteLimit + 1),
        get later() {
          throw Error('visited past limit');
        },
      },
      responseByteLimit,
    ),
    undefined,
  );
});

test('oversized stored results produce small MCP errors and roll back work before committing a receipt', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ticket-size-'));
  const a = createSqliteAdapters(join(dir, 'db'));
  t.after(async () => {
    await a.storage.close();
    await a.search.close();
    await rm(dir, { recursive: true, force: true });
  });
  await a.storage.migrate();
  const f = await fixture(a);
  const client = new Client({ name: 'size', version: '1' });
  const server = createMcpServer(
    f.app,
    { actorId: f.worker.id, scopes: new Set(['ticketing:read', 'ticketing:write']) },
    'full',
  );
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const [front, back] = InMemoryTransport.createLinkedPair();
  await server.connect(back);
  await client.connect(front);
  const project_id = f.project.id;
  const m = (await f.call(f.worker.id, 'milestone_create', {
    name: 'M',
    outcome: 'original',
    exit_criteria: ['done'],
  })) as { id: string; revision: number };
  const original = (await a.storage.get('milestones', m.id))!;
  const huge = 'x'.repeat(responseByteLimit + 100);
  await a.storage.transaction(project_id, (tx) => tx.put('milestones', { ...original, outcome: huge }));
  const input = { project_id, milestone_id: m.id };
  const result = await client.callTool({ name: 'milestone_get', arguments: input });
  assert.equal(result.isError, true);
  assert.equal((result.structuredContent as any).error.code, 'RESPONSE_TOO_LARGE');
  assert.ok(JSON.stringify(result).length < 2048);
  assert.deepEqual(JSON.parse((result.content[0] as any).text), result.structuredContent);
  await f.call(f.worker.id, 'milestone_update', {
    ...input,
    expected_revision: m.revision,
    outcome: 'restored',
  });
  assert.equal(
    (await client.callTool({ name: 'milestone_get', arguments: input })).structuredContent?.ok,
    true,
  );
  const ticket = await f.ticket();
  const claim = { project_id, ticket_id: ticket.id, idempotency_key: randomUUID(), include_context: true };
  await a.storage.transaction(project_id, (tx) => tx.put('tickets', { ...ticket, title: huge }));
  const state = async () =>
    Promise.all(
      (['events', 'receipts', 'jobs', 'claims'] as const).map(
        async (table) => (await a.storage.find(table)).length,
      ),
    );
  const before = await state();
  await assert.rejects(f.app.execute(f.worker.id, 'work_claim', claim), hasCode('RESPONSE_TOO_LARGE'));
  assert.deepEqual(await state(), before);
  assert.equal((await a.storage.get('tickets', ticket.id))?.revision, ticket.revision);
  await a.storage.transaction(project_id, (tx) => tx.put('tickets', { ...ticket, key: huge }));
  await assert.rejects(
    f.app.execute(f.worker.id, 'work_claim', { ...claim, include_context: false }),
    hasCode('RESPONSE_TOO_LARGE'),
  );
  assert.deepEqual(await state(), before);
  assert.equal((await a.storage.get('tickets', ticket.id))?.revision, ticket.revision);
  await a.storage.transaction(project_id, (tx) => tx.put('tickets', ticket));
  const receipt = await f.app.execute(f.worker.id, 'work_claim', claim);
  assert.deepEqual(await f.app.execute(f.worker.id, 'work_claim', claim), receipt);
});
