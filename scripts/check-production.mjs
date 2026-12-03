import { execFile } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const antigravityCallback = 'https://antigravity.google/oauth-callback';

function clientEmitsSubject(client, scopes) {
  const emitsSubject = (source) =>
    Array.isArray(source?.protocolMappers) &&
    source.protocolMappers.some(
      (m) => m?.protocolMapper === 'oidc-sub-mapper' && m.config?.['access.token.claim'] === 'true',
    );
  return (
    emitsSubject(client) ||
    scopes.some(
      (s) =>
        Array.isArray(client?.defaultClientScopes) &&
        client.defaultClientScopes.includes(s?.name) &&
        emitsSubject(s),
    )
  );
}

// Messages deliberately contain field names and remedies, never supplied values or subprocess output.
export function checkProductionConfig(env, compose, realm, { antigravity = false } = {}) {
  const errors = [];
  const fail = (condition, message) => {
    if (!condition) errors.push(message);
  };
  const passwordFields = [
    'DB_PASSWORD',
    'APP_DB_PASSWORD',
    'KEYCLOAK_DB_PASSWORD',
    'KEYCLOAK_ADMIN_PASSWORD',
  ];
  for (const name of passwordFields) {
    const value = env[name];
    fail(
      typeof value === 'string' && value.length >= 32 && value.length <= 256 && !/\s/.test(value),
      `${name}: set a private generated password (32–256 characters without whitespace).`,
    );
    if (value && passwordFields.some((other) => other !== name && env[other] === value))
      errors.push(`${name}: use a distinct password for each service role.`);
  }
  fail(
    env.NODE_TLS_REJECT_UNAUTHORIZED !== '0',
    'NODE_TLS_REJECT_UNAUTHORIZED: unset this value to keep TLS verification enabled.',
  );
  const domain = (value) =>
    typeof value === 'string' &&
    value.length <= 253 &&
    /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/i.test(value) &&
    !/(?:^|\.)(?:localhost|example|invalid|test)$|\.example\.(?:com|net|org)$/i.test(value);
  fail(
    domain(env.TICKETING_DOMAIN),
    'TICKETING_DOMAIN: set an operator-owned DNS hostname, without scheme, port or path.',
  );
  fail(
    domain(env.LOGIN_DOMAIN) && env.LOGIN_DOMAIN.toLowerCase() !== String(env.TICKETING_DOMAIN).toLowerCase(),
    'LOGIN_DOMAIN: set a separate operator-owned DNS hostname.',
  );
  fail(
    env.PUBLIC_URL === `https://${env.TICKETING_DOMAIN}`,
    'PUBLIC_URL: use exactly https://TICKETING_DOMAIN (no trailing slash).',
  );
  fail(
    env.OAUTH_AUDIENCE === `${env.PUBLIC_URL}/mcp`,
    'OAUTH_AUDIENCE: use exactly PUBLIC_URL/mcp, without a profile query.',
  );
  fail(
    env.KEYCLOAK_PUBLIC_URL === `https://${env.LOGIN_DOMAIN}`,
    'KEYCLOAK_PUBLIC_URL: use exactly https://LOGIN_DOMAIN.',
  );
  fail(
    env.OAUTH_ISSUER === `${env.KEYCLOAK_PUBLIC_URL}/realms/ticketing`,
    'OAUTH_ISSUER: use the exact public /realms/ticketing issuer, including case.',
  );
  const origins = (env.ALLOWED_ORIGIN_HOSTS ?? '').split(',').map((s) => s.trim());
  fail(
    origins.includes(env.TICKETING_DOMAIN) && origins.every(domain),
    'ALLOWED_ORIGIN_HOSTS: use explicit trusted DNS hostnames including TICKETING_DOMAIN; no wildcard, URL or port.',
  );
  fail(
    env.OAUTH_JWKS_URL === `${env.OAUTH_ISSUER}/protocol/openid-connect/certs`,
    'OAUTH_JWKS_URL: use the public HTTPS Keycloak signing key URL.',
  );
  if (arguments.length >= 3 && (!realm || typeof realm !== 'object' || Array.isArray(realm))) {
    errors.push('Keycloak realm: supply a JSON realm object, then export current realm again.');
  } else if (realm) {
    fail(realm.enabled === true, 'Keycloak realm: enable the realm, then export it again.');
    const scopes = Array.isArray(realm.clientScopes) ? realm.clientScopes : [];
    const clients = Array.isArray(realm.clients) ? realm.clients : [];
    fail(
      !realm.attributes?.frontendUrl || realm.attributes.frontendUrl === env.KEYCLOAK_PUBLIC_URL,
      'Keycloak issuer: clear the realm Frontend URL override or set it to exactly KEYCLOAK_PUBLIC_URL, then export the current realm again.',
    );
    const scope = scopes.find((s) => s?.name === 'ticketing:read');
    const mapper =
      Array.isArray(scope?.protocolMappers) &&
      scope.protocolMappers.find(
        (m) =>
          m?.protocolMapper === 'oidc-audience-mapper' &&
          m.config?.['included.custom.audience'] === env.OAUTH_AUDIENCE &&
          m.config?.['access.token.claim'] === 'true',
      );
    fail(
      realm.realm === 'ticketing' && mapper,
      'Keycloak realm: update ticketing:read > ticketing-audience to the exact OAUTH_AUDIENCE with access-token claim enabled, then export the current realm again.',
    );
    for (const name of ['ticketing:read', 'ticketing:write']) {
      const scope = scopes.find((scope) => scope?.name === name);
      fail(
        scope?.protocol === 'openid-connect' && scope.attributes?.['include.in.token.scope'] === 'true',
        `Keycloak scopes: set ${name} protocol to openid-connect and include.in.token.scope to true, then export the current realm again.`,
      );
    }
    fail(
      clients.filter((c) => ['ai-ticketing-cli', 'ai-ticketing-agent'].includes(c?.clientId)).length === 2 &&
        clients
          .filter((c) => ['ai-ticketing-cli', 'ai-ticketing-agent'].includes(c?.clientId))
          .every(
            (c) =>
              c.enabled === true &&
              c.bearerOnly !== true &&
              (c.protocol === undefined || c.protocol === 'openid-connect') &&
              Array.isArray(c.defaultClientScopes) &&
              ['ticketing:read', 'ticketing:write'].every((scope) => c.defaultClientScopes.includes(scope)),
          ),
      'Keycloak clients: enable both bundled OpenID Connect clients, disable bearer-only mode and assign ticketing:read and ticketing:write default scopes.',
    );
    const cli = clients.find((client) => client?.clientId === 'ai-ticketing-cli');
    fail(
      cli?.publicClient === true &&
        cli.standardFlowEnabled === true &&
        cli.attributes?.['pkce.code.challenge.method'] === 'S256' &&
        cli.attributes?.['oauth2.device.authorization.grant.enabled'] === 'true',
      'Keycloak ai-ticketing-cli: use a public client with standard authorization-code flow, S256 PKCE and device authorization enabled.',
    );
    if (antigravity) {
      fail(
        Array.isArray(cli?.redirectUris) && cli.redirectUris.includes(antigravityCallback),
        `Keycloak ai-ticketing-cli: add the exact Antigravity callback ${antigravityCallback} to Valid redirect URIs.`,
      );
      fail(
        Array.isArray(cli?.optionalClientScopes) &&
          cli.optionalClientScopes.includes('offline_access') &&
          Array.isArray(cli.defaultClientScopes) &&
          !cli.defaultClientScopes.includes('offline_access'),
        'Keycloak ai-ticketing-cli: assign offline_access as an optional client scope for Antigravity.',
      );
      fail(
        clientEmitsSubject(cli, scopes),
        'Keycloak ai-ticketing-cli: enable the Subject (sub) mapper for access tokens on the client or a default scope.',
      );
    }
    const agent = clients.find((client) => client?.clientId === 'ai-ticketing-agent');
    fail(
      agent?.publicClient === false && agent.serviceAccountsEnabled === true,
      'Keycloak ai-ticketing-agent: use a confidential client with service accounts enabled for client_credentials.',
    );
  }
  if (compose) {
    const services = compose.services ?? {};
    for (const name of ['app', 'db', 'keycloak', 'ollama'])
      fail(
        (services[name]?.ports ?? []).every((p) => ['127.0.0.1', '::1'].includes(p.host_ip)),
        `${name} ports: remove host publication or bind it only to loopback.`,
      );
    const proxy = services.proxy;
    fail(
      [80, 443].every((port) =>
        proxy?.ports?.some(
          (p) =>
            Number(p.published) === port &&
            p.target === port &&
            (!p.protocol || p.protocol === 'tcp') &&
            (!p.host_ip || ['0.0.0.0', '::'].includes(p.host_ip)),
        ),
      ),
      'proxy ports: publish TCP 80 and 443; allow them through the host firewall and NAT.',
    );
    for (const target of ['/data', '/config'])
      fail(
        proxy?.volumes?.some((v) => v.type === 'volume' && v.source && !v.read_only && v.target === target),
        `proxy ${target}: mount a persistent named volume; never use down -v during renewal or restart.`,
      );
    const expected = {
      PUBLIC_URL: env.PUBLIC_URL,
      OAUTH_ISSUER: env.OAUTH_ISSUER,
      OAUTH_AUDIENCE: env.OAUTH_AUDIENCE,
      ALLOWED_ORIGIN_HOSTS: env.ALLOWED_ORIGIN_HOSTS,
      OAUTH_JWKS_URL: env.OAUTH_JWKS_URL,
      OAUTH_ALLOW_LOCAL_KEYCLOAK_JWKS: 'false',
    };
    fail(
      Object.entries(expected).every(([key, value]) => services.app?.environment?.[key] === value),
      'app environment: render the production Compose override with the same environment file.',
    );
    fail(
      services.keycloak?.environment?.KC_HOSTNAME === env.KEYCLOAK_PUBLIC_URL &&
        services.keycloak?.command?.[0] === 'start',
      'keycloak: use the production command and public KC_HOSTNAME.',
    );
  }
  return errors;
}

export async function prepareProductionRealm(importPath, audience, { antigravity = false } = {}) {
  const realm = JSON.parse(await readFile('deploy/keycloak-realm.json', 'utf8'));
  const mapper = realm.clientScopes
    ?.find((scope) => scope.name === 'ticketing:read')
    ?.protocolMappers?.find(
      (mapper) => mapper.name === 'ticketing-audience' && mapper.protocolMapper === 'oidc-audience-mapper',
    );
  if (!mapper?.config)
    throw new Error(
      'Realm template: restore the ticketing:read audience mapper before preparing the production import.',
    );
  mapper.config['included.custom.audience'] = audience;
  if (antigravity) {
    const cli = realm.clients.find((client) => client.clientId === 'ai-ticketing-cli');
    cli.redirectUris = [...new Set([...cli.redirectUris, antigravityCallback])];
    cli.optionalClientScopes = [...new Set([...(cli.optionalClientScopes ?? []), 'offline_access'])];
    if (!clientEmitsSubject(cli, realm.clientScopes)) {
      cli.protocolMappers ??= [];
      cli.protocolMappers.push({
        name: 'ticketing-subject',
        protocol: 'openid-connect',
        protocolMapper: 'oidc-sub-mapper',
        config: { 'access.token.claim': 'true' },
      });
    }
  }
  // Only public template fields may enter the container-readable import, never a current realm export.
  const content =
    JSON.stringify(
      realm,
      [
        'realm',
        'enabled',
        'registrationAllowed',
        'resetPasswordAllowed',
        'accessTokenLifespan',
        'clientScopes',
        'name',
        'protocol',
        'attributes',
        'include.in.token.scope',
        'display.on.consent.screen',
        'protocolMappers',
        'protocolMapper',
        'consentRequired',
        'config',
        'included.custom.audience',
        'access.token.claim',
        'id.token.claim',
        'clients',
        'clientId',
        'publicClient',
        'standardFlowEnabled',
        'directAccessGrantsEnabled',
        'redirectUris',
        'pkce.code.challenge.method',
        'oauth2.device.authorization.grant.enabled',
        'defaultClientScopes',
        'optionalClientScopes',
        'serviceAccountsEnabled',
      ],
      2,
    ) + '\n';
  await mkdir(dirname(importPath), { recursive: true });
  const directory = await mkdtemp(join(dirname(importPath), '.keycloak-realm-'));
  try {
    const temporaryPath = join(directory, 'ticketing.json');
    await writeFile(temporaryPath, content, { mode: 0o600, flag: 'wx' });
    await chmod(temporaryPath, 0o644);
    await rename(temporaryPath, importPath);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (
    args.some(
      (arg, i) =>
        !['--prepare-realm', '--live', '--realm-file', '--antigravity'].includes(arg) &&
        args[i - 1] !== '--realm-file',
    ) ||
    (args.includes('--realm-file') && !args[args.indexOf('--realm-file') + 1])
  )
    throw new Error(
      'Usage: node --env-file=.env scripts/check-production.mjs [--prepare-realm] [--realm-file PRIVATE_EXPORT.json] [--antigravity] [--live]',
    );
  let errors = checkProductionConfig(process.env);
  if (errors.length) {
    process.stderr.write(errors.join('\n') + '\n');
    process.exitCode = 1;
    return;
  }
  const importPath = resolve('.local/keycloak-realm.production.json');
  const realmOptions = { antigravity: args.includes('--antigravity') };
  if (args.includes('--prepare-realm')) {
    await prepareProductionRealm(importPath, process.env.OAUTH_AUDIENCE, realmOptions);
    process.stdout.write(
      'Prepared public production realm import. Existing Keycloak realms are not overwritten by startup import.\n',
    );
  }
  let realm, compose, importRealm;
  try {
    importRealm = JSON.parse(await readFile(importPath, 'utf8'));
    realm = JSON.parse(
      await readFile(
        args.includes('--realm-file') ? args[args.indexOf('--realm-file') + 1] : importPath,
        'utf8',
      ),
    );
  } catch {
    throw new Error(
      'Cannot read realm JSON. Run --prepare-realm to create the required mounted import for both new and existing installations; existing realms additionally require --realm-file with a private current export.',
    );
  }
  errors = checkProductionConfig(process.env, undefined, importRealm, realmOptions);
  if (args.includes('--realm-file'))
    errors.push(...checkProductionConfig(process.env, undefined, realm, realmOptions));
  if (errors.length) throw new Error(errors.join('\n'));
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
        '--profile',
        'local-ai',
        'config',
        '--format',
        'json',
      ],
      { windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
    );
    compose = JSON.parse(stdout);
  } catch {
    throw new Error(
      'Cannot render production Compose. Check Docker Compose >=2.24.4 and required private .env passwords locally; do not publish rendered config.',
    );
  }
  errors = checkProductionConfig(process.env, compose);
  if (errors.length) {
    process.stderr.write(errors.join('\n') + '\n');
    process.exitCode = 1;
    return;
  }
  process.stdout.write(
    `Production config and ${args.includes('--realm-file') ? 'supplied realm export' : 'new-install import only'} passed. No secret values printed.\n`,
  );
  if (args.includes('--live')) {
    for (const host of [process.env.TICKETING_DOMAIN, process.env.LOGIN_DOMAIN]) {
      try {
        const addresses = await lookup(host, { all: true });
        if (!addresses.length) throw new Error();
        const redirect = await fetch(`http://${host}/healthz`, {
          redirect: 'manual',
          signal: AbortSignal.timeout(10000),
        });
        if (
          ![301, 308].includes(redirect.status) ||
          redirect.headers.get('location') !== `https://${host}/healthz`
        )
          throw new Error();
      } catch {
        throw new Error(
          'DNS/port 80 check failed. Correct all A/AAAA records and public TCP 80 routing; test from outside the deployment network.',
        );
      }
    }
    try {
      const protectedResource = await fetch(
        `${process.env.PUBLIC_URL}/.well-known/oauth-protected-resource/mcp`,
        { signal: AbortSignal.timeout(10000) },
      );
      const resource = await protectedResource.json();
      const discovery = await fetch(`${process.env.OAUTH_ISSUER}/.well-known/openid-configuration`, {
        signal: AbortSignal.timeout(10000),
      });
      const issuer = await discovery.json();
      if (
        !protectedResource.ok ||
        !discovery.ok ||
        resource.resource !== process.env.OAUTH_AUDIENCE ||
        resource.authorization_servers?.[0] !== process.env.OAUTH_ISSUER ||
        issuer.issuer !== process.env.OAUTH_ISSUER
      )
        throw new Error();
      const ready = await fetch(`${process.env.PUBLIC_URL}/readyz`, { signal: AbortSignal.timeout(10000) });
      if (!ready.ok) throw new Error();
    } catch {
      throw new Error(
        'TLS/port 443/discovery/readiness check failed. Check Caddy issuance logs, certificate hostname/trust/expiry, public TCP 443, issuer and backend health.',
      );
    }
    process.stdout.write(
      'Live DNS, HTTP redirects, verified HTTPS, exact discovery and readiness passed from this host. Repeat externally; this does not prove future renewal.\n',
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error) => {
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  });
