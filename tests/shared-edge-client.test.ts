import { it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

it('checks the shared-edge endpoint with authenticated SDK calls and rejects insecure credential transport', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ticketing-shared-edge-'));
  const preload = join(directory, 'fetch.mjs');
  try {
    await writeFile(
      preload,
      `import assert from 'node:assert/strict';
const operations = [];
const json = (body) => Response.json(body);
globalThis.fetch = async (input, init = {}) => {
  assert.notEqual(process.env.FIXTURE_DENY_FETCH, '1', 'unexpected network request');
  const url = new URL(input instanceof Request ? input.url : input);
  assert.equal(url.origin, 'https://tickets.fixture.invalid');
  if (url.pathname === '/.well-known/oauth-protected-resource/mcp')
    return json({ resource: process.env.OAUTH_AUDIENCE, authorization_servers: [process.env.OAUTH_ISSUER] });
  if (url.pathname.endsWith('/protocol/openid-connect/token')) {
    assert.equal(init.method, 'POST');
    assert.equal(init.body.get('client_secret'), 'fixture-private-secret');
    return json({ access_token: 'fixture-private-bearer' });
  }
  assert.equal(url.pathname, '/mcp');
  const authorization = new Headers(init.headers).get('Authorization');
  if (!authorization) return new Response(null, { status: 401 });
  assert.equal(authorization, 'Bearer fixture-private-bearer');
  if (init.method !== 'POST') return new Response(null, { status: 405 });
  const message = JSON.parse(init.body);
  operations.push(message.method);
  if (message.id === undefined) return new Response(null, { status: 202 });
  let result;
  if (message.method === 'initialize') result = {
    protocolVersion: message.params.protocolVersion,
    capabilities: { tools: {} }, serverInfo: { name: 'shared-edge-fixture', version: '1' },
  };
  else if (message.method === 'tools/list')
    result = { tools: [{ name: 'project_list', inputSchema: { type: 'object' } }] };
  else {
    assert.equal(message.method, 'tools/call');
    assert.equal(message.params.name, 'project_list');
    const envelope = { ok: true, data: { projects: [] } };
    result = { structuredContent: envelope, content: [{ type: 'text', text: JSON.stringify(envelope) }] };
  }
  return json({ jsonrpc: '2.0', id: message.id, result });
};
process.on('beforeExit', () => {
  if (!process.env.FIXTURE_DENY_FETCH)
    assert.deepEqual(operations, ['initialize', 'notifications/initialized', 'tools/list', 'tools/call']);
});
`,
    );
    const run = (changes: NodeJS.ProcessEnv = {}) =>
      execFileSync(
        process.execPath,
        ['--import', pathToFileURL(preload).href, 'deploy/shared-edge/check-client.mjs'],
        {
          input: JSON.stringify({
            issuer: changes.OAUTH_ISSUER ?? 'https://tickets.fixture.invalid/realms/ticketing',
            client_id: 'fixture-client',
            client_secret: 'fixture-private-secret',
          }),
          encoding: 'utf8',
          timeout: 15_000,
          windowsHide: true,
          env: {
            ...process.env,
            NODE_TLS_REJECT_UNAUTHORIZED: '1',
            OAUTH_AUDIENCE: 'https://tickets.fixture.invalid/mcp',
            OAUTH_ISSUER: 'https://tickets.fixture.invalid/realms/ticketing',
            ...changes,
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
    const output = run();
    assert.match(output, /HTTPS verified/);
    assert.doesNotMatch(output, /fixture-private/);
    for (const changes of [
      { OAUTH_ISSUER: 'http://tickets.fixture.invalid/realms/ticketing' },
      { NODE_TLS_REJECT_UNAUTHORIZED: '0' },
    ]) {
      assert.throws(
        () => run({ ...changes, FIXTURE_DENY_FETCH: '1' }),
        (error: any) =>
          error.status === 1 &&
          /OAuth issuer must use HTTPS|TLS verification must remain enabled/.test(error.stderr) &&
          !/unexpected network request|fixture-private/.test(error.stderr + error.stdout),
      );
    }
  } finally {
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    assert.ok(basename(directory).startsWith('ticketing-shared-edge-'));
    await rm(directory, { recursive: true, force: true });
  }
});
