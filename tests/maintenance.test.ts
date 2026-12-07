import { it, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { Client } from '@modelcontextprotocol/client';
import { startClaimMaintenance } from '../src/client.js';

const claim = {
  id: 'ticket',
  project_id: 'project',
  ticket_id: 'ticket',
  actor_id: 'worker',
  token: 'token',
  expires_at: new Date(Date.now() + 600_000).toISOString(),
};
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

it('stops on an expired successful heartbeat replay instead of treating it as renewal', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const client = {
    async callTool() {
      calls++;
      return {
        structuredContent: {
          ok: true,
          data: { ...claim, expires_at: new Date(Date.now() - 1).toISOString() },
        },
      };
    },
  } as unknown as Client;
  const stop = startClaimMaintenance(client, claim);
  try {
    mock.timers.tick(120_000);
    await flush();
    mock.timers.tick(120_000);
    await flush();
    assert.equal(calls, 1);
  } finally {
    stop();
    mock.timers.reset();
  }
});

it('does not start another request after stop while a change poll is pending', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const calls: string[] = [];
  let finish!: (value: unknown) => void;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const client = {
    async callTool(request: any) {
      calls.push(request.name);
      if (request.name === 'changes_since') return pending;
      return { structuredContent: { ok: true, data: claim } };
    },
  } as unknown as Client;
  const stop = startClaimMaintenance(client, claim);
  try {
    mock.timers.tick(120_000);
    await flush();
    stop();
    finish({
      structuredContent: {
        ok: true,
        data: { next_cursor: 1, events: [{ entity_id: claim.ticket_id, type: 'work.released' }] },
      },
    });
    await flush();
    mock.timers.tick(120_000);
    await flush();
    assert.deepEqual(calls, ['work_heartbeat', 'changes_since']);
  } finally {
    stop();
    mock.timers.reset();
  }
});

it('stops scheduled work immediately when the caller finishes or cancels', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const client = {
    async callTool() {
      calls++;
    },
  } as unknown as Client;
  const stop = startClaimMaintenance(client, claim);
  try {
    stop();
    mock.timers.tick(240_000);
    await flush();
    assert.equal(calls, 0);
  } finally {
    stop();
    mock.timers.reset();
  }
});

it('checks current ownership before treating historical completion events as terminal', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  let heartbeats = 0;
  const client = {
    async callTool(request: any) {
      if (request.name === 'work_heartbeat') heartbeats++;
      return {
        structuredContent: {
          ok: true,
          data:
            request.name === 'changes_since'
              ? { next_cursor: 3, events: [{ entity_id: 'ticket', type: 'ticket.submitted' }] }
              : request.name === 'ticket_get'
                ? { ticket: { status: 'in_progress' }, claim: { token: claim.token, expired: false } }
                : claim,
        },
      };
    },
  } as unknown as Client;
  const stop = startClaimMaintenance(client, claim);
  try {
    mock.timers.tick(120_000);
    await flush();
    mock.timers.tick(120_000);
    await flush();
    assert.equal(heartbeats, 2);
  } finally {
    stop();
    mock.timers.reset();
  }
});

it('retries structured transient errors with the same key', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const heartbeats: any[] = [];
  const client = {
    async callTool(request: any) {
      if (request.name === 'work_heartbeat') heartbeats.push(structuredClone(request));
      return {
        structuredContent: {
          ok: false,
          error: { code: heartbeats.length === 1 ? 'INTERNAL_ERROR' : 'CLAIM_EXPIRED' },
        },
      };
    },
  } as unknown as Client;
  const stop = startClaimMaintenance(client, claim);
  try {
    mock.timers.tick(120_000);
    await flush();
    mock.timers.tick(120_000);
    await flush();
    assert.deepEqual(heartbeats[0], heartbeats[1]);
    mock.timers.tick(120_000);
    await flush();
    assert.equal(heartbeats.length, 2);
  } finally {
    stop();
    mock.timers.reset();
  }
});

it('retries an unacknowledged heartbeat unchanged and stops after release', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const requests: any[] = [];
  const client = {
    async callTool(request: any) {
      requests.push(structuredClone(request));
      if (requests.length === 1) throw new Error('response lost');
      return {
        structuredContent: {
          ok: true,
          data:
            request.name === 'changes_since'
              ? { next_cursor: 7, events: [{ entity_id: 'ticket', type: 'work.released' }] }
              : request.name === 'ticket_get'
                ? { ticket: { status: 'ready' }, claim: null }
                : claim,
        },
      };
    },
  } as unknown as Client;
  const stop = startClaimMaintenance(client, claim);
  try {
    mock.timers.tick(120_000);
    await flush();
    mock.timers.tick(120_000);
    await flush();
    assert.deepEqual(requests[0], requests[1]);
    assert.equal(requests[2].name, 'changes_since');
    mock.timers.tick(120_000);
    await flush();
    assert.equal(requests.length, 4);
  } finally {
    stop();
    mock.timers.reset();
  }
});

it('uses a fresh key for each acknowledged heartbeat and stops on lost ownership', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const keys: string[] = [];
  const client = {
    async callTool(request: any) {
      if (request.name === 'work_heartbeat') keys.push(request.arguments.idempotency_key);
      return {
        structuredContent:
          request.name === 'changes_since'
            ? { ok: true, data: { next_cursor: 1, events: [] } }
            : keys.length > 1
              ? { ok: false, error: { code: 'CLAIM_EXPIRED' } }
              : { ok: true, data: claim },
      };
    },
  } as unknown as Client;
  const stop = startClaimMaintenance(client, claim);
  try {
    mock.timers.tick(120_000);
    await flush();
    mock.timers.tick(120_000);
    await flush();
    assert.equal(keys.length, 2);
    assert.notEqual(keys[0], keys[1]);
    mock.timers.tick(120_000);
    await flush();
    assert.equal(keys.length, 2);
  } finally {
    stop();
    mock.timers.reset();
  }
});

it('catches up later pages immediately and tolerates events without data', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const cursors: number[] = [];
  const names: string[] = [];
  const client = {
    async callTool(request: any) {
      names.push(request.name);
      if (request.name === 'changes_since') {
        cursors.push(request.arguments.cursor);
        return {
          structuredContent: {
            ok: true,
            data:
              request.arguments.cursor === 0
                ? {
                    next_cursor: 100,
                    has_more: true,
                    events: Array.from({ length: 100 }, (_, i) => ({
                      entity_id: i === 0 ? claim.ticket_id : 'other',
                      type: 'ticket.transitioned',
                    })),
                  }
                : {
                    next_cursor: 101,
                    has_more: false,
                    events: [{ entity_id: claim.ticket_id, type: 'ticket.submitted' }],
                  },
          },
        };
      }
      return {
        structuredContent: {
          ok: true,
          data: request.name === 'ticket_get' ? { ticket: { status: 'done' }, claim: null } : claim,
        },
      };
    },
  } as unknown as Client;
  const stop = startClaimMaintenance(client, claim);
  try {
    mock.timers.tick(120_000);
    await flush();
    mock.timers.tick(0);
    await flush();
    assert.deepEqual(cursors, [0, 100]);
    assert.equal(names.at(-1), 'ticket_get');
    const calls = names.length;
    mock.timers.tick(120_000);
    await flush();
    assert.equal(names.length, calls);
  } finally {
    stop();
    mock.timers.reset();
  }
});

it('keeps the cursor after a failed page and stops on a nonadvancing page', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const cursors: number[] = [];
  const client = {
    async callTool(request: any) {
      if (request.name !== 'changes_since') return { structuredContent: { ok: true, data: claim } };
      cursors.push(request.arguments.cursor);
      if (cursors.length === 2)
        return {
          structuredContent: { ok: false, error: { code: 'INTERNAL_ERROR' }, data: { next_cursor: 999 } },
        };
      return { structuredContent: { ok: true, data: { events: [], next_cursor: 100, has_more: true } } };
    },
  } as unknown as Client;
  const stop = startClaimMaintenance(client, claim);
  try {
    mock.timers.tick(120_000);
    await flush();
    mock.timers.tick(0);
    await flush();
    assert.deepEqual(cursors, [0, 100]);
    mock.timers.tick(120_000);
    await flush();
    assert.deepEqual(cursors, [0, 100, 100]);
    mock.timers.tick(0);
    await flush();
    assert.equal(cursors.length, 3, 'A nonadvancing has_more page must not spin.');
    mock.timers.tick(120_000);
    await flush();
    assert.equal(cursors.length, 3, 'A malformed page stops maintenance.');
  } finally {
    stop();
    mock.timers.reset();
  }
});

it('renews a nearly expired claim before its deadline and uses the returned lease for the next tick', async () => {
  const now = Date.parse('2030-01-01T00:00:00Z');
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now });
  const short = { ...claim, expires_at: new Date(now + 2_000).toISOString() };
  const heartbeats: number[] = [];
  const client = {
    async callTool(request: any) {
      if (request.name === 'changes_since')
        return { structuredContent: { ok: true, data: { next_cursor: 0, events: [] } } };
      heartbeats.push(Date.now());
      return {
        structuredContent: {
          ok: true,
          data: { ...short, expires_at: new Date(Date.now() + 10_000).toISOString() },
        },
      };
    },
  } as unknown as Client;
  const stop = startClaimMaintenance(client, short);
  try {
    mock.timers.tick(999);
    await flush();
    assert.deepEqual(heartbeats, []);
    mock.timers.tick(1);
    await flush();
    assert.deepEqual(heartbeats, [now + 1_000]);
    mock.timers.tick(4_999);
    await flush();
    assert.equal(heartbeats.length, 1);
    mock.timers.tick(1);
    await flush();
    assert.deepEqual(heartbeats, [now + 1_000, now + 6_000]);
  } finally {
    stop();
    mock.timers.reset();
  }
});

it('bounds ambiguous heartbeat retries and preserves the exact request and idempotency key', async () => {
  const now = Date.parse('2030-01-01T00:00:00Z');
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now });
  const requests: any[] = [];
  const reasons: string[] = [];
  const client = {
    async callTool(request: any) {
      requests.push(structuredClone(request));
      throw new Error('acknowledgment lost');
    },
  } as unknown as Client;
  const stop = startClaimMaintenance(
    client,
    { ...claim, expires_at: new Date(now + 600_000).toISOString() },
    { onStop: (error) => reasons.push(error.code) },
  );
  try {
    mock.timers.tick(120_000);
    await flush();
    mock.timers.tick(1_000);
    await flush();
    mock.timers.tick(1_000);
    await flush();
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[1], requests[0]);
    assert.deepEqual(requests[2], requests[0]);
    assert.deepEqual(reasons, ['MAINTENANCE_RETRY_EXHAUSTED']);
    mock.timers.tick(600_000);
    await flush();
    assert.equal(requests.length, 3);
  } finally {
    stop();
    mock.timers.reset();
  }
});

it('aborts a hung heartbeat at the known expiration and never resumes after a late acknowledgment', async () => {
  const now = Date.parse('2030-01-01T00:00:00Z');
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now });
  const short = { ...claim, expires_at: new Date(now + 2_000).toISOString() };
  let signal: AbortSignal | undefined;
  let finish!: (value: unknown) => void;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const reasons: string[] = [];
  let calls = 0;
  const client = {
    async callTool(_request: unknown, options: { signal: AbortSignal; timeout: number }) {
      calls++;
      signal = options.signal;
      assert.ok(options.timeout <= 1_000);
      return pending;
    },
  } as unknown as Client;
  const stop = startClaimMaintenance(client, short, { onStop: (error) => reasons.push(error.code) });
  try {
    mock.timers.tick(1_000);
    await flush();
    assert.equal(calls, 1);
    assert.equal(signal?.aborted, false);
    mock.timers.tick(1_000);
    await flush();
    assert.equal(signal?.aborted, true);
    assert.deepEqual(reasons, ['CLAIM_EXPIRED']);
    finish({
      structuredContent: { ok: true, data: { ...short, expires_at: new Date(now + 600_000).toISOString() } },
    });
    await flush();
    mock.timers.tick(120_000);
    await flush();
    assert.equal(calls, 1);
  } finally {
    stop();
    mock.timers.reset();
  }
});

for (const expiration of ['invalid-date', new Date(0).toISOString()])
  it(`does not start requests for an invalid or expired initial lease: ${expiration}`, async () => {
    const reasons: string[] = [];
    let calls = 0;
    const client = {
      async callTool() {
        calls++;
      },
    } as unknown as Client;
    const stop = startClaimMaintenance(
      client,
      { ...claim, expires_at: expiration },
      { onStop: (error) => reasons.push(error.code) },
    );
    stop();
    assert.equal(calls, 0);
    assert.deepEqual(reasons, [expiration === 'invalid-date' ? 'INVALID_INPUT' : 'CLAIM_EXPIRED']);
  });

it('uses research recovery guidance when the last known lease expires locally', () => {
  const reasons: unknown[] = [];
  const stop = startClaimMaintenance(
    {} as Client,
    { ...claim, work_kind: 'research', expires_at: new Date(0).toISOString() },
    { onStop: (error) => reasons.push(error.details.steps) },
  );
  stop();
  assert.deepEqual(reasons, [
    ['ticket_context', 'spike_claim', 'compare_requirements', 'retry_with_new_claim_and_idempotency_key'],
  ]);
});

for (const data of [undefined, { ...claim, expires_at: 'invalid-date' }, { ...claim, token: 'other-owner' }])
  it('stops after a malformed or wrong-owner heartbeat without polling or retrying', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    let calls = 0;
    const reasons: string[] = [];
    const client = {
      async callTool() {
        calls++;
        return { structuredContent: { ok: true, data } };
      },
    } as unknown as Client;
    const stop = startClaimMaintenance(client, claim, { onStop: (error) => reasons.push(error.code) });
    try {
      mock.timers.tick(120_000);
      await flush();
      mock.timers.tick(120_000);
      await flush();
      assert.equal(calls, 1);
      assert.deepEqual(reasons, ['INVALID_RESPONSE']);
    } finally {
      stop();
      mock.timers.reset();
    }
  });

it('heartbeats independently while catch-up awaits a page and cancels its continuation', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  let heartbeats = 0;
  let pages = 0;
  let finish!: (value: unknown) => void;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const client = {
    async callTool(request: any) {
      if (request.name === 'work_heartbeat') {
        heartbeats++;
        return { structuredContent: { ok: true, data: claim } };
      }
      pages++;
      if (pages === 2) return pending;
      return { structuredContent: { ok: true, data: { next_cursor: 100, events: [], has_more: true } } };
    },
  } as unknown as Client;
  const stop = startClaimMaintenance(client, claim);
  try {
    mock.timers.tick(120_000);
    await flush();
    mock.timers.tick(0);
    await flush();
    assert.equal(pages, 2);
    mock.timers.tick(120_000);
    await flush();
    assert.equal(heartbeats, 2, 'A pending catch-up request must not delay renewal.');
    stop();
    finish({ structuredContent: { ok: true, data: { next_cursor: 200, events: [], has_more: true } } });
    await flush();
    mock.timers.tick(120_000);
    await flush();
    assert.equal(heartbeats, 2);
    assert.equal(pages, 2);
  } finally {
    stop();
    mock.timers.reset();
  }
});

it('retries current ownership failures without discarding the relevant event', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const cursors: number[] = [];
  let reads = 0;
  const client = {
    async callTool(request: any) {
      if (request.name === 'changes_since') {
        cursors.push(request.arguments.cursor);
        return {
          structuredContent: {
            ok: true,
            data: {
              next_cursor: 1,
              events: [{ entity_id: claim.ticket_id, type: 'work.released' }],
              has_more: false,
            },
          },
        };
      }
      if (request.name === 'ticket_get') {
        if (++reads === 1) return { structuredContent: { ok: false, error: { code: 'INTERNAL_ERROR' } } };
        return {
          structuredContent: {
            ok: true,
            data: { ticket: { status: 'in_progress' }, claim: { token: claim.token, expired: false } },
          },
        };
      }
      return { structuredContent: { ok: true, data: claim } };
    },
  } as unknown as Client;
  const stop = startClaimMaintenance(client, claim);
  try {
    mock.timers.tick(120_000);
    await flush();
    mock.timers.tick(120_000);
    await flush();
    assert.deepEqual(cursors, [0, 0]);
    assert.equal(reads, 2);
  } finally {
    stop();
    mock.timers.reset();
  }
});

it('does not resume either timer after cancellation during an ownership read', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const names: string[] = [];
  let finish!: (value: unknown) => void;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const client = {
    async callTool(request: any) {
      names.push(request.name);
      if (request.name === 'ticket_get') return pending;
      return {
        structuredContent: {
          ok: true,
          data:
            request.name === 'changes_since'
              ? {
                  next_cursor: 1,
                  has_more: true,
                  events: [{ entity_id: claim.ticket_id, type: 'work.released' }],
                }
              : claim,
        },
      };
    },
  } as unknown as Client;
  const stop = startClaimMaintenance(client, claim);
  try {
    mock.timers.tick(120_000);
    await flush();
    assert.equal(names.at(-1), 'ticket_get');
    stop();
    finish({
      structuredContent: {
        ok: true,
        data: { ticket: { status: 'in_progress' }, claim: { token: claim.token, expired: false } },
      },
    });
    await flush();
    mock.timers.tick(120_000);
    await flush();
    assert.deepEqual(names, ['work_heartbeat', 'changes_since', 'ticket_get']);
  } finally {
    stop();
    mock.timers.reset();
  }
});

it('does not begin polling when stopped during an in-flight heartbeat', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const names: string[] = [];
  let finish!: (value: unknown) => void;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const client = {
    async callTool(request: any) {
      names.push(request.name);
      return pending;
    },
  } as unknown as Client;
  const stop = startClaimMaintenance(client, claim);
  try {
    mock.timers.tick(120_000);
    await flush();
    stop();
    finish({ structuredContent: { ok: true, data: claim } });
    await flush();
    mock.timers.tick(120_000);
    await flush();
    assert.deepEqual(names, ['work_heartbeat']);
  } finally {
    stop();
    mock.timers.reset();
  }
});
