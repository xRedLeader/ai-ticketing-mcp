// Run from the server's app container, passing its private coordinator JSON on stdin.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const credentials = JSON.parse(readFileSync(0, 'utf8'));
const resource = new URL(process.env.OAUTH_AUDIENCE);
const issuer = new URL(process.env.OAUTH_ISSUER);
assert.notEqual(process.env.NODE_TLS_REJECT_UNAUTHORIZED, '0', 'TLS verification must remain enabled.');
assert.equal(resource.protocol, 'https:');
assert.equal(issuer.protocol, 'https:', 'OAuth issuer must use HTTPS before sending client credentials.');
assert.equal(credentials.issuer, issuer.href);
assert.equal((await fetch(resource, { redirect: 'error' })).status, 401);
const discovery = await fetch(new URL('/.well-known/oauth-protected-resource/mcp', resource), {
  redirect: 'error',
});
assert.ok(discovery.ok);
const metadata = await discovery.json();
assert.equal(metadata.resource, resource.href);
assert.ok(metadata.authorization_servers.includes(issuer.href));
const token = await fetch(issuer.href + '/protocol/openid-connect/token', {
  method: 'POST',
  redirect: 'error',
  body: new URLSearchParams({
    grant_type: 'client_credentials',
    scope: 'ticketing:read ticketing:write',
    client_id: credentials.client_id,
    client_secret: credentials.client_secret,
  }),
});
assert.equal(token.status, 200);
const { access_token } = await token.json();
assert.ok(access_token);
const client = new Client({ name: 'ticketing-deployment-check', version: '1' });
try {
  await client.connect(
    new StreamableHTTPClientTransport(resource, {
      requestInit: { headers: { Authorization: 'Bearer ' + access_token }, redirect: 'error' },
    }),
  );
  const catalog = await client.listTools();
  assert.ok(catalog.tools.some((tool) => tool.name === 'project_list'));
  const result = await client.callTool({ name: 'project_list', arguments: {} });
  assert.equal(result.structuredContent?.ok, true);
  assert.ok(Array.isArray(result.structuredContent.data.projects));
  console.log(
    'HTTPS verified: anonymous 401, OAuth discovery, owner token, MCP initialize, tools/list and project_list.',
  );
} finally {
  await client.close();
}
