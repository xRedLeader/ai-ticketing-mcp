import { it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createSqliteAdapters } from '../../src/adapters/sqlite.js';
import { createAuthenticator } from '../../src/auth.js';
import { createHttpServer } from '../../src/http.js';
import { fixture, testEmbeddings } from '../../src/testing/contracts.js';
// @ts-expect-error Operator script is plain Node ESM.
import { checkProductionConfig } from '../../scripts/check-production.mjs';

async function verifyAntigravityGrant(
  t: TestContext,
  base: string,
  login: string,
  audience: string,
  admin: (path: string, init?: RequestInit) => Promise<Response>,
) {
  const username = 'antigravity-fixture';
  const password = randomBytes(32).toString('hex');
  const created = await admin('users', {
    method: 'POST',
    body: JSON.stringify({
      username,
      firstName: 'Fixture',
      lastName: 'User',
      email: 'user@example.invalid',
      emailVerified: true,
      enabled: true,
      credentials: [{ type: 'password', value: password, temporary: false }],
    }),
  });
  const userId = new URL(created.headers.get('location')!).pathname.split('/').at(-1);
  const clientId = 'ai-ticketing-cli';
  const redirectUri = 'https://antigravity.google/oauth-callback';
  const verifier = randomBytes(32).toString('base64url');
  const state = randomUUID();
  const oidc = base + '/realms/ticketing/protocol/openid-connect';
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    resource: audience,
    state,
    response_type: 'code',
    scope: 'ticketing:read ticketing:write offline_access',
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  });
  const form = await fetch(oidc + '/auth?' + params, { redirect: 'manual' });
  assert.equal(form.status, 200, 'The native scope request must reach the login form');
  const tag = (await form.text()).match(/<form\b[^>]*\bid="kc-form-login"[^>]*>/)?.[0];
  const action = tag?.match(/\baction="([^"]+)"/)?.[1];
  assert.ok(action);
  const formUrl = new URL(action.replaceAll('&amp;', '&'));
  assert.equal(formUrl.origin, login);
  // The production hostname belongs to the fixture. Submit only to the local container.
  const signedIn = await fetch(base + formUrl.pathname + formUrl.search, {
    method: 'POST',
    redirect: 'manual',
    body: new URLSearchParams({ username, password }),
    headers: {
      Cookie: form.headers
        .getSetCookie()
        .map((c) => c.split(';')[0])
        .join('; '),
    },
  });
  assert.equal(signedIn.status, 302);
  const callback = new URL(signedIn.headers.get('location')!);
  assert.equal(callback.origin + callback.pathname, redirectUri);
  assert.equal(callback.searchParams.get('state'), state);
  const code = callback.searchParams.get('code');
  assert.ok(code);
  const exchange = async (fields: Record<string, string>) => {
    const response = await fetch(oidc + '/token', {
      method: 'POST',
      redirect: 'error',
      body: new URLSearchParams({ client_id: clientId, ...fields }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const tokens = await exchange({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });
  assert.equal(typeof tokens.refresh_token, 'string');
  const [cli] = await (await admin('clients?clientId=' + clientId)).json();
  const sessions = await (await admin(`users/${userId}/offline-sessions/${cli.id}`)).json();
  assert.equal(sessions.length, 1);
  const refreshed = await exchange({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
  const issuer = login + '/realms/ticketing';
  const jwksUrl = oidc + '/certs';
  const directory = await mkdtemp(join(tmpdir(), 'ticketing-antigravity-'));
  const adapters = createSqliteAdapters(join(directory, 'fixture.sqlite'));
  t.after(async () => {
    await adapters.search.close();
    await adapters.storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  await adapters.storage.migrate();
  await adapters.search.configure(testEmbeddings.profile);
  const f = await fixture(adapters, 'self');
  await f.storage.transaction('catalog', (tx) =>
    tx.put('actors', { ...f.worker, kind: 'human', issuer, subject: userId }),
  );
  const otherProject = (await f.app.execute(f.admin.id, 'project_create', {
    key: 'OTHER',
    name: 'Unassigned project',
    policy: 'self',
    idempotency_key: randomUUID(),
  })) as { id: string };
  const authenticate = await createAuthenticator(f.storage, { issuer, audience, jwksUrl });
  const server = createHttpServer(f.app, { publicUrl: new URL(audience).origin, issuer, authenticate });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = new URL(`http://127.0.0.1:${address.port}/mcp`);
  const jwks = createRemoteJWKSet(new URL(jwksUrl));
  for (const grant of [tokens, refreshed]) {
    const { access_token } = grant;
    const { payload } = await jwtVerify(access_token, jwks, { issuer, audience });
    assert.equal(payload.sub, userId);
    assert.deepEqual(String(payload.scope).split(' ').sort(), [
      'offline_access',
      'ticketing:read',
      'ticketing:write',
    ]);
    const client = new Client({ name: 'antigravity-fixture', version: '1' });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(url, {
          requestInit: { headers: { Authorization: `Bearer ${access_token}` } },
        }),
      );
      const list = await client.callTool({ name: 'project_list', arguments: {} });
      assert.equal(list.structuredContent?.ok, true);
      const { projects, profile_hint } = list.structuredContent!.data as {
        projects: { id: string }[];
        profile_hint: string;
      };
      assert.match(profile_hint, /profile_tool/);
      assert.deepEqual(
        projects.map((p) => p.id),
        [f.project.id],
      );
      const view = await client.callTool({ name: 'project_get', arguments: { project_id: f.project.id } });
      assert.equal(view.structuredContent?.ok, true);
      const { members } = view.structuredContent!.data as { members: { actor_id: string; role: string }[] };
      assert.ok(members.some((m) => m.actor_id === f.worker.id && m.role === 'contributor'));
      const catalog = await client.listTools();
      assert.ok(catalog.tools.some((tool) => tool.name === 'profile_tool'));
      if (grant === refreshed) {
        const call = (name: string, args?: Record<string, unknown>) =>
          client.callTool({ name: 'profile_tool', arguments: { name, args } });
        const planner = await call('planner');
        const { tools } = planner.structuredContent!.data as { tools: string[] };
        assert.ok(tools.includes('tickets_create'));
        const operation = 'planner.tickets_create';
        const schema = await call(operation);
        assert.ok((schema.structuredContent!.data as any).inputSchema.properties.tickets);
        const args = {
          project_id: f.project.id,
          idempotency_key: randomUUID(),
          tickets: [
            {
              title: 'Test client onboarding',
              description: 'Verify project planning access.',
              criteria: ['A contributor creates a ticket.'],
            },
          ],
        };
        const created = await call(operation, args);
        assert.equal(created.structuredContent?.ok, true);
        assert.deepEqual((await call(operation, args)).structuredContent, created.structuredContent);
        const denied = await call(operation, { ...args, project_id: otherProject.id });
        assert.equal((denied.structuredContent?.error as any).code, 'FORBIDDEN');
      }
    } finally {
      await client.close();
    }
  }
}

it(
  'imports the public production realm as the pinned non-owner Keycloak user',
  { timeout: 240000 },
  async (t) => {
    const name = `ticketing-keycloak-${randomUUID()}`;
    const staging = `${name}-prepare`;
    const volume = `${name}-staging`;
    const audience = 'https://tickets.acme.org/mcp';
    const login = 'https://login.acme.org';
    const env = {
      TICKETING_DOMAIN: 'tickets.acme.org',
      LOGIN_DOMAIN: 'login.acme.org',
      PUBLIC_URL: 'https://tickets.acme.org',
      OAUTH_ISSUER: `${login}/realms/ticketing`,
      OAUTH_AUDIENCE: audience,
      OAUTH_JWKS_URL: `${login}/realms/ticketing/protocol/openid-connect/certs`,
      ALLOWED_ORIGIN_HOSTS: 'tickets.acme.org',
      KEYCLOAK_PUBLIC_URL: login,
      DB_PASSWORD: randomBytes(32).toString('hex'),
      APP_DB_PASSWORD: randomBytes(32).toString('hex'),
      KEYCLOAK_DB_PASSWORD: randomBytes(32).toString('hex'),
      KEYCLOAK_ADMIN_PASSWORD: randomBytes(32).toString('hex'),
    };
    const docker = async (...args: string[]) =>
      (await promisify(execFile)('docker', args, { windowsHide: true, timeout: 120000 })).stdout.trim();
    try {
      const { stdout } = await promisify(execFile)(
        'docker',
        [
          'compose',
          '-f',
          'compose.yaml',
          '-f',
          'deploy/compose.production.yaml',
          '--profile',
          'auth',
          'config',
          '--format',
          'json',
        ],
        {
          windowsHide: true,
          env: {
            ...process.env,
            MCP_PROFILE_CAPTURE: 'true',
            PRODUCTION_MCP_PROFILE_CAPTURE: 'false',
            ...env,
          },
        },
      );
      const { keycloak, app, proxy } = JSON.parse(stdout).services;
      assert.equal(keycloak.image, 'quay.io/keycloak/keycloak:26.4.7');
      assert.equal(app.environment.OAUTH_JWKS_URL, env.OAUTH_JWKS_URL);
      assert.equal(app.environment.OAUTH_ALLOW_LOCAL_KEYCLOAK_JWKS, 'false');
      assert.equal(app.environment.MCP_PROFILE_CAPTURE, 'false');
      assert.ok(proxy.networks.default.aliases.includes(env.LOGIN_DOMAIN));
      // Compose escapes dollars when serializing a reusable configuration.
      const [entrypoint, ...entrypointArgs] = (keycloak.entrypoint as string[]).map((value) =>
        value.replaceAll('$$', '$'),
      );
      await assert.rejects(
        docker(
          'run',
          '--rm',
          '--entrypoint',
          entrypoint!,
          '-e',
          'KC_BOOTSTRAP_ADMIN_PASSWORD=replace-with-generated-hex',
          keycloak.image,
          ...entrypointArgs,
          ...keycloak.command,
        ),
        (error: any) =>
          error.code === 1 &&
          error.stderr.includes('KEYCLOAK_ADMIN_PASSWORD:') &&
          !error.stderr.includes('replace-with-generated-hex'),
      );
      const mount = keycloak.volumes.find(
        (v: { target: string }) => v.target === '/opt/keycloak/data/import/ticketing.json',
      );
      assert.equal(mount.type, 'bind');
      assert.equal(mount.read_only, true);
      assert.equal(mount.source, resolve('.local/keycloak-realm.production.json'));
      await docker('volume', 'create', volume);
      // Docker-managed Linux storage preserves real UID/mode semantics on Windows hosts too.
      await docker(
        'create',
        '--name',
        staging,
        '--user',
        '0:0',
        '--mount',
        `type=volume,source=${volume},target=/workspace`,
        '--workdir',
        '/workspace',
        'node:24-alpine',
        'node',
        '--input-type=module',
        '-e',
        `
        import assert from 'node:assert/strict';
        import { chmod, lstat, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
        import { prepareProductionRealm } from '/prepare.mjs';
        process.umask(0o077);
        await mkdir('deploy');
        const template = JSON.parse(await readFile('/template.json', 'utf8'));
        template.users = [{ username: 'fixture-private-user' }];
        template.clients[1].secret = 'fixture-private-client-secret';
        await writeFile('deploy/keycloak-realm.json', JSON.stringify(template));
        const path = '.local/keycloak-realm.production.json';
        await prepareProductionRealm(path, ${JSON.stringify(audience)});
        assert.equal((await stat(path)).mode & 0o777, 0o644);
        const expected = JSON.parse(await readFile('/template.json', 'utf8'));
        expected.clientScopes[0].protocolMappers[0].config['included.custom.audience'] = ${JSON.stringify(audience)};
        assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), expected);
        await chmod(path, 0o600);
        await prepareProductionRealm(path, ${JSON.stringify(audience)});
        assert.equal((await stat(path)).mode & 0o777, 0o644);
        const privatePath = '.local/current-realm.json';
        await writeFile(privatePath, 'fixture-private-export', { mode: 0o600 });
        await rm(path);
        await symlink('current-realm.json', path);
          await prepareProductionRealm(path, ${JSON.stringify(audience)}, { antigravity: true });
        assert.equal((await lstat(path)).isFile(), true);
        assert.equal((await stat(path)).uid, 0);
        assert.equal((await stat(path)).mode & 0o777, 0o644);
        assert.equal(await readFile(privatePath, 'utf8'), 'fixture-private-export');
        assert.equal((await stat(privatePath)).mode & 0o777, 0o600);
        assert.deepEqual((await readdir('.local')).sort(), ['current-realm.json', 'keycloak-realm.production.json']);
        console.log('Verified fresh/replaced 0644 imports under umask 077; public allowlist and private export isolation.');
      `,
      );
      await docker('cp', resolve('scripts/check-production.mjs'), `${staging}:/prepare.mjs`);
      await docker('cp', resolve('deploy/keycloak-realm.json'), `${staging}:/template.json`);
      const staged = await docker('start', '-a', staging);
      assert.equal(await docker('inspect', staging, '--format', '{{.State.ExitCode}}'), '0', staged);
      process.stdout.write(staged + '\n');
      const source = `${await docker('volume', 'inspect', volume, '--format', '{{.Mountpoint}}')}/.local/keycloak-realm.production.json`;
      await docker(
        'run',
        '-d',
        '--name',
        name,
        '--memory',
        '1g',
        '--entrypoint',
        entrypoint!,
        '-p',
        '127.0.0.1::8080',
        '--mount',
        `type=bind,source=${source},target=${mount.target},readonly`,
        '-e',
        'KC_DB=dev-file',
        '-e',
        `KC_HOSTNAME=${keycloak.environment.KC_HOSTNAME}`,
        '-e',
        'KC_BOOTSTRAP_ADMIN_USERNAME=fixture-admin',
        '-e',
        `KC_BOOTSTRAP_ADMIN_PASSWORD=${env.KEYCLOAK_ADMIN_PASSWORD}`,
        keycloak.image,
        ...entrypointArgs,
        ...keycloak.command,
      );
      assert.equal(await docker('image', 'inspect', keycloak.image, '--format', '{{.Config.User}}'), '1000');
      const port = (await docker('port', name, '8080/tcp')).split(':').at(-1);
      let issuer;
      for (let attempt = 0; attempt < 120; attempt++) {
        try {
          const response = await fetch(
            `http://127.0.0.1:${port}/realms/ticketing/.well-known/openid-configuration`,
            { signal: AbortSignal.timeout(1000) },
          );
          if (response.ok) {
            issuer = (await response.json()).issuer;
            break;
          }
        } catch {}
        if ((await docker('inspect', name, '--format', '{{.State.Running}}')) !== 'true') break;
        await delay(500);
      }
      const logs = await docker('logs', name);
      assert.equal(issuer, `${login}/realms/ticketing`, logs);
      assert.match(logs, /Realm 'ticketing' imported/);
      const base = `http://127.0.0.1:${port}`;
      const token = async (realm: string, parameters: Record<string, string>) => {
        const response = await fetch(`${base}/realms/${realm}/protocol/openid-connect/token`, {
          method: 'POST',
          body: new URLSearchParams(parameters),
          signal: AbortSignal.timeout(10000),
        });
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(typeof body.access_token, 'string');
        return body.access_token as string;
      };
      const adminToken = await token('master', {
        grant_type: 'password',
        client_id: 'admin-cli',
        username: 'fixture-admin',
        password: env.KEYCLOAK_ADMIN_PASSWORD,
      });
      const admin = async (path: string, init: RequestInit = {}) => {
        const response = await fetch(`${base}/admin/realms/ticketing/${path}`, {
          ...init,
          headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(10000),
        });
        assert.ok(response.ok, `Keycloak fixture admin request failed (${response.status})`);
        return response;
      };
      await verifyAntigravityGrant(t, base, login, audience, admin);
      const clients = await (await admin('clients?clientId=ai-ticketing-agent')).json();
      assert.equal(clients.length, 1);
      const credential = await (
        await admin(`clients/${clients[0].id}/client-secret`, { method: 'POST' })
      ).json();
      assert.equal(typeof credential.value, 'string');
      const jwks = createRemoteJWKSet(new URL(`${base}/realms/ticketing/protocol/openid-connect/certs`));
      const verifyScopes = async (expected: string[]) => {
        const accessToken = await token('ticketing', {
          grant_type: 'client_credentials',
          client_id: 'ai-ticketing-agent',
          client_secret: credential.value,
        });
        const { payload } = await jwtVerify(accessToken, jwks, {
          issuer: env.OAUTH_ISSUER,
          audience,
        });
        assert.equal(payload.iss, env.OAUTH_ISSUER);
        assert.equal(payload.aud, audience);
        assert.equal(typeof payload.scope, 'string');
        assert.deepEqual((payload.scope as string).split(' ').sort(), [...expected].sort());
      };
      const realm = JSON.parse(await readFile('deploy/keycloak-realm.json', 'utf8'));
      realm.clientScopes[0].protocolMappers[0].config['included.custom.audience'] = audience;
      assert.deepEqual(checkProductionConfig(env, undefined, realm), []);
      await verifyScopes(['ticketing:read', 'ticketing:write']);
      const scopes = await (await admin('client-scopes')).json();
      for (const name of ['ticketing:read', 'ticketing:write']) {
        const scope = scopes.find((scope: any) => scope.name === name);
        assert.ok(scope);
        scope.attributes['include.in.token.scope'] = 'false';
        await admin(`client-scopes/${scope.id}`, { method: 'PUT', body: JSON.stringify(scope) });
        const invalid = structuredClone(realm);
        invalid.clientScopes.find((scope: any) => scope.name === name).attributes = scope.attributes;
        const errors = checkProductionConfig(env, undefined, invalid);
        assert.equal(errors.length, 1);
        assert.ok(errors[0].startsWith('Keycloak scopes:') && errors[0].includes(name));
        await verifyScopes(['ticketing:read', 'ticketing:write'].filter((scope) => scope !== name));
        scope.attributes['include.in.token.scope'] = 'true';
        await admin(`client-scopes/${scope.id}`, { method: 'PUT', body: JSON.stringify(scope) });
      }
      await verifyScopes(['ticketing:read', 'ticketing:write']);
      process.stdout.write(
        'Verified Keycloak 26.4.7 UID 1000 imports a root-owned 0644 production realm; real default-scope tokens retain exact public issuer/audience while false read/write emission settings omit their scope and fail preflight.\n',
      );
    } finally {
      await docker('rm', '-f', name).catch(() => {});
      await docker('rm', '-f', staging).catch(() => {});
      await docker('volume', 'rm', volume).catch(() => {});
    }
  },
);
