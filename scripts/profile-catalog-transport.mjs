import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import { gunzipSync } from 'node:zlib';

// The SDK transparently decodes HTTP. Count actual entity bytes before decoding.
export async function measureCatalog(url, authorization) {
  const read = (encoding) =>
    new Promise((resolve, reject) => {
      const request = (url.protocol === 'https:' ? https : http).request(
        url,
        {
          method: 'POST',
          headers: {
            authorization,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'accept-encoding': encoding,
          },
        },
        (response) => {
          const chunks = [];
          response.on('error', reject);
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('end', () =>
            resolve({
              status: response.statusCode,
              encoding: response.headers['content-encoding'] ?? 'identity',
              bytes: Buffer.concat(chunks),
            }),
          );
        },
      );
      request.on('error', reject);
      request.setTimeout(15_000, () => request.destroy(new Error('Catalog probe timed out')));
      request.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params: { _meta: { 'ticketing/traffic-class': 'maintenance' } },
        }),
      );
    });
  const identity = await read('identity');
  const negotiated = await read('gzip');
  const declined = await read('gzip;q=0, identity;q=1');
  assert.equal(identity.status, 200);
  assert.equal(negotiated.status, 200);
  assert.equal(declined.status, 200);
  assert.equal(identity.encoding, 'identity');
  assert.equal(declined.encoding, 'identity');
  assert.deepEqual(declined.bytes, identity.bytes);
  assert.deepEqual(
    negotiated.encoding === 'gzip' ? gunzipSync(negotiated.bytes) : negotiated.bytes,
    identity.bytes,
  );
  const tools = JSON.parse(identity.bytes).result.tools;
  assert.ok(tools.some((tool) => tool.name === 'ticket_context'));
  return {
    tools: tools.length,
    identity_bytes: identity.bytes.length,
    negotiated_bytes: negotiated.bytes.length,
    encoding: negotiated.encoding,
  };
}
