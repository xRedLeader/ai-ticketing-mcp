import assert from 'node:assert/strict';
import { it } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { TimingRecorder, timePhase } from '../src/server-timing.js';

it('delivers unchanged tool results during queue saturation and after writer failure', async () => {
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const writing = new Promise<void>((resolve) => {
    started = resolve;
  });
  let bytes = '';
  const timing = new TimingRecorder(async (text) => {
    bytes += text;
    started();
    await gate;
    throw new Error('private failure detail');
  }, 2);
  const client = new Client({ name: 'test', version: '1' });
  const server = new McpServer({ name: 'test', version: '1' });
  const [clientWire, serverWire] = InMemoryTransport.createLinkedPair();
  server.registerTool('ticket_get', { inputSchema: z.object({ secret: z.string() }) }, async ({ secret }) =>
    timePhase('context_ms', async () => {
      timePhase('storage_ms', () => assert.equal(secret, 'private-payload'));
      return { content: [{ type: 'text' as const, text: secret }] };
    }),
  );
  let result;
  try {
    await server.connect(timing.wrapTransport(serverWire, 'stdio', 'worker'));
    await client.connect(clientWire);
    const invoke = () => client.callTool({ name: 'ticket_get', arguments: { secret: 'private-payload' } });
    result = await invoke();
    await writing;
    for (let i = 0; i < 5; i++) assert.deepEqual(await invoke(), result);
    assert.equal(timing.metrics.timing_peak_pending, 2);
    assert.ok(timing.metrics.timing_dropped > 0);
    release();
    await nextTurn();
    assert.equal(timing.metrics.timing_writer_failures, 1);
    assert.deepEqual(await invoke(), result);
    await timing.close();
    assert.equal(timing.metrics.timing_pending, 0);
    assert.doesNotMatch(bytes, /private-payload|private failure detail/);
  } finally {
    release();
    await client.close();
    await server.close();
    await timing.close();
  }
});
