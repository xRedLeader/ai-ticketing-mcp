import assert from 'node:assert/strict';
import { it } from 'node:test';
import { once } from 'node:events';
import { catalogEncodings } from '../src/catalog-http.js';
import { createHttpServer } from '../src/http.js';
import type { Application } from '../src/application.js';

it('negotiates catalog gzip only for an acceptable content coding', () => {
  for (const value of ['gzip', 'br, GZIP', '*;q=0.5', 'gzip;q=0.7, identity;q=0.5'])
    assert.equal(catalogEncodings(value).gzip, true, value);
  for (const value of [undefined, '', 'br', 'gzip;q=0, *;q=1', 'gzip;q=0.2, identity;q=1', 'gzip;q=oops'])
    assert.equal(catalogEncodings(value).gzip, false, value);
});

it('keeps catalog schemas identical across encodings and leaves other responses alone', async () => {
  const server = createHttpServer({ execute: async () => ({ projects: [] }) } as unknown as Application, {
    publicUrl: 'http://127.0.0.1',
    issuer: 'http://127.0.0.1',
    authenticate: async () => ({ actorId: 'fixture', scopes: new Set(['ticketing:read']) }),
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const post = (
      profile: string,
      encoding: string,
      method: string,
      params = {},
      accept = 'application/json, text/event-stream',
    ) =>
      fetch('http://127.0.0.1:' + address.port + '/mcp' + profile, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept, 'accept-encoding': encoding },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
    for (const profile of ['', '?profile=planner', '?profile=full']) {
      const plain = await post(profile, 'identity', 'tools/list');
      const zipped = await post(profile, 'gzip', 'tools/list');
      assert.equal(plain.status, 200);
      assert.equal(zipped.status, 200);
      assert.equal(plain.headers.get('content-encoding'), null);
      assert.equal(zipped.headers.get('content-encoding'), 'gzip');
      assert.match(zipped.headers.get('vary') ?? '', /Accept-Encoding/i);
      assert.deepEqual(await zipped.json(), await plain.json());
    }
    for (const [method, params] of [
      ['tools/call', { name: 'project_list', arguments: {} }],
      ['ping', {}],
    ] as const) {
      const result = await post('', 'gzip', method, params);
      assert.equal(result.status, 200);
      assert.equal(result.headers.get('content-encoding'), null);
      await result.arrayBuffer();
    }
    const denied = await post('', 'gzip', 'tools/list', {}, 'application/json');
    assert.equal(denied.status, 406);
    assert.equal(denied.headers.get('content-encoding'), null);
    await denied.arrayBuffer();

    for (const encoding of [
      'br, identity;q=0',
      '*;q=0',
      'gzip;q=0, identity;q=0',
      '*;q=0, identity;q=oops',
    ]) {
      const refused = await post('', encoding, 'tools/list');
      assert.equal(refused.status, 406, encoding);
      assert.match(refused.headers.get('vary') ?? '', /Accept-Encoding/i);
      assert.equal(await refused.text(), '');
    }
    const gzipOnly = await post('', '*;q=0, gzip', 'tools/list');
    assert.equal(gzipOnly.status, 200);
    assert.equal(gzipOnly.headers.get('content-encoding'), 'gzip');
    await gzipOnly.arrayBuffer();
    const gzipOnlyError = await post('', 'gzip, identity;q=0', 'tools/list', {}, 'application/json');
    assert.equal(gzipOnlyError.status, 406);
    assert.equal(gzipOnlyError.headers.get('content-encoding'), 'gzip');
    await gzipOnlyError.json();
    const identityOnly = await post('', '*;q=0, identity', 'tools/list');
    assert.equal(identityOnly.status, 200);
    assert.equal(identityOnly.headers.get('content-encoding'), null);
    await identityOnly.arrayBuffer();

    for (const encoding of ['*;q=oops', 'br, identity;q=oops']) {
      const fallback = await post('', encoding, 'tools/list');
      assert.equal(fallback.status, 200, encoding);
      assert.equal(fallback.headers.get('content-encoding'), null);
      await fallback.arrayBuffer();
    }
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
});
