import { it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';

it('renders the shared production overlay without a second proxy or exposed backend ports', async () => {
  const { stdout } = await promisify(execFile)(
    'docker',
    [
      'compose',
      '--env-file',
      '.env.example',
      '-f',
      'compose.yaml',
      '-f',
      'deploy/compose.production.yaml',
      '-f',
      'deploy/shared-edge/compose.yaml',
      '--profile',
      'auth',
      '--profile',
      'local-ai',
      'config',
      '--format',
      'json',
    ],
    {
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      env: {
        ...process.env,
        RELEASE: 'shared-edge-fixture',
        WEBSITE_EDGE_NETWORK: 'shared-edge-fixture',
        TICKETING_STATE: join(tmpdir(), 'ticketing-shared-edge-fixture'),
        DB_PASSWORD: 'fixture-owner-password',
        APP_DB_PASSWORD: 'fixture-app-password',
        KEYCLOAK_DB_PASSWORD: 'fixture-keycloak-password',
        KEYCLOAK_ADMIN_PASSWORD: 'fixture-admin-password',
        TICKETING_DOMAIN: 'tickets.fixture.invalid',
        LOGIN_DOMAIN: 'tickets.fixture.invalid',
        PUBLIC_URL: 'https://tickets.fixture.invalid',
        KEYCLOAK_PUBLIC_URL: 'https://tickets.fixture.invalid',
        OAUTH_AUDIENCE: 'https://tickets.fixture.invalid/mcp',
        OAUTH_ISSUER: 'https://tickets.fixture.invalid/realms/ticketing',
        OAUTH_JWKS_URL: 'https://tickets.fixture.invalid/realms/ticketing/protocol/openid-connect/certs',
        ALLOWED_ORIGIN_HOSTS: 'tickets.fixture.invalid',
        PRODUCTION_MCP_PROFILE_CAPTURE: 'false',
      },
    },
  );
  const { services, networks } = JSON.parse(stdout);
  assert.equal(services.proxy, undefined);
  for (const [name, service] of Object.entries(services) as [string, any][])
    assert.equal(service.ports?.length ?? 0, 0, `${name} must remain private`);
  for (const name of ['app', 'migrate', 'worker'])
    assert.equal(services[name].image, 'ai-ticketing:shared-edge-fixture');
  assert.equal(services.app.environment.OAUTH_ALLOW_LOCAL_KEYCLOAK_JWKS, 'false');
  assert.equal(services.app.environment.MCP_PROFILE_CAPTURE, 'false');
  assert.equal(services.reviewer.network_mode, 'service:headroom');
  assert.equal(services.reviewer.depends_on.headroom.condition, 'service_healthy');
  assert.equal(services.reviewer.depends_on.migrate.condition, 'service_completed_successfully');
  assert.ok(services.headroom.command.includes('127.0.0.1'));
  assert.equal(networks.website_edge.external, true);
  assert.deepEqual(services.app.networks.website_edge.aliases, ['ticketing-mcp-app']);
  assert.deepEqual(services.keycloak.networks.website_edge.aliases, ['ticketing-mcp-login']);
  for (const service of [services.keycloak, services.reviewer])
    for (const volume of service.volumes.filter((volume: any) => volume.type === 'bind'))
      assert.equal(volume.read_only, true);
});
