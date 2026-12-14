import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import {
  hostHeaderValidation,
  originValidation,
  NodeStreamableHTTPServerTransport,
} from '@modelcontextprotocol/node';
import { DomainError, ensure } from './contracts.js';
import { createMcpServer, type Principal } from './mcp.js';
import type { Application } from './application.js';
import { parseMcpProfile } from './profiles.js';
import type { ProfileRecorder } from './profiling.js';
import type { TimingRecorder } from './server-timing.js';
import { catalogEncodings, CatalogHttpTransport } from './catalog-http.js';

export interface HttpConfig {
  publicUrl: string;
  issuer: string;
  host?: string;
  port?: number;
  allowedOrigins?: string[];
  profiler?: ProfileRecorder;
  timing?: TimingRecorder;
  authenticate: (authorization: string | undefined) => Promise<Principal>;
}
function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}
async function body(req: IncomingMessage) {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    ensure(size <= 4 * 1024 * 1024, 'REQUEST_TOO_LARGE', 'Request body exceeds 4 MiB.');
    chunks.push(Buffer.from(chunk));
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new DomainError('INVALID_INPUT', 'Request body must be JSON.');
  }
}
export function createHttpServer(app: Application, config: HttpConfig) {
  const url = new URL(config.publicUrl);
  ensure(
    url.pathname === '/' && !url.search && !url.hash,
    'INVALID_CONFIG',
    'PUBLIC_URL must be an origin, without a path, query, or fragment.',
  );
  ensure(
    url.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname),
    'INVALID_CONFIG',
    'Public remote deployments require HTTPS.',
  );
  const resource = new URL('/mcp', url).href;
  const metadataUrl = new URL('/.well-known/oauth-protected-resource/mcp', url).href;
  const validateHost = hostHeaderValidation([url.hostname, 'localhost', '127.0.0.1', '[::1]']);
  const validateOrigin = originValidation(
    (config.allowedOrigins ?? [url.hostname]).map((host) => host.trim()),
  );
  app.prepareTokenAccounting?.();
  let active = 0;
  let readiness = 0;
  let waits = 0;
  const waitsByActor = new Map<string, number>();
  const beginRunWait = (actor: string) => {
    const count = waitsByActor.get(actor) ?? 0;
    ensure(waits < 32 && count < 2, 'SERVER_BUSY', 'Too many active run waits. Retry later.');
    waits++;
    waitsByActor.set(actor, count + 1);
    return () => {
      waits--;
      const remaining = waitsByActor.get(actor)! - 1;
      if (remaining) waitsByActor.set(actor, remaining);
      else waitsByActor.delete(actor);
    };
  };
  const server = createServer(async (req, res) => {
    const start = performance.now();
    let path = '';
    res.on('finish', () =>
      process.stderr.write(
        JSON.stringify({
          level: 'info',
          event: 'http',
          method: req.method,
          path: [
            '/mcp',
            '/healthz',
            '/readyz',
            '/metrics',
            '/.well-known/oauth-protected-resource',
            '/.well-known/oauth-protected-resource/mcp',
          ].includes(path)
            ? path
            : 'unknown',
          status: res.statusCode,
          duration_ms: Math.round(performance.now() - start),
        }) + '\n',
      ),
    );
    if (!validateHost(req, res) || !validateOrigin(req, res)) return;
    let admitted = false;
    try {
      const requestUrl = URL.parse(req.url ?? '/', url);
      ensure(requestUrl, 'INVALID_INPUT', 'Invalid HTTP request target.');
      path = requestUrl.pathname;
      if (req.method === 'GET' && path === '/healthz') {
        json(res, 200, { status: 'ok' });
        return;
      }
      if (req.method === 'GET' && path === '/readyz') {
        if (readiness >= 8) {
          json(res, 503, { status: 'not_ready' });
          return;
        }
        readiness++;
        try {
          const checks = await Promise.allSettled([app.storage.health(), app.searchAdapter.health()]);
          const ready = checks.every((check) => check.status === 'fulfilled');
          json(res, ready ? 200 : 503, { status: ready ? 'ready' : 'not_ready' });
        } catch {
          json(res, 503, { status: 'not_ready' });
        } finally {
          readiness--;
        }
        return;
      }
      if (
        req.method === 'GET' &&
        ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'].includes(path)
      ) {
        json(res, 200, {
          resource,
          authorization_servers: [config.issuer],
          scopes_supported: ['ticketing:read', 'ticketing:write'],
          bearer_methods_supported: ['header'],
          resource_name: 'AI Ticketing MCP',
        });
        return;
      }
      if (!['/mcp', '/metrics'].includes(path)) {
        json(res, 404, { error: 'NOT_FOUND' });
        return;
      }
      if (active >= 128) {
        json(res, 503, { error: 'SERVER_BUSY' });
        return;
      }
      admitted = true;
      active++;
      const principal = await config.authenticate(req.headers.authorization);
      if (path === '/metrics') {
        ensure(req.method === 'GET', 'INVALID_INPUT', 'Metrics require GET.');
        ensure(
          (await app.actor(principal.actorId)).system_admin,
          'FORBIDDEN',
          'Metrics require system administrator access.',
        );
        const metrics = {
          ...app.metrics,
          ...app.embeddings?.metrics,
          ...config.profiler?.metrics,
          ...(await app.storage.metrics()),
          ...(await app.storage.deliveryMetrics?.()),
          ...config.timing?.metrics,
        };
        res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' });
        res.end(
          Object.entries(metrics)
            .map(([key, value]) => `ai_ticketing_${key} ${value}`)
            .join('\n') + '\n',
        );
        return;
      }
      const profiles = requestUrl.searchParams.getAll('profile');
      ensure(profiles.length <= 1, 'INVALID_INPUT', 'Specify profile only once.');
      const profile = parseMcpProfile(profiles[0]);
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        json(res, 405, {
          error: 'METHOD_NOT_ALLOWED',
          message: 'Use POST and changes_since for durable event polling.',
        });
        return;
      }
      ensure(
        req.headers['content-type']?.split(';')[0]?.trim() === 'application/json',
        'INVALID_INPUT',
        'Content-Type must be application/json.',
      );
      const parsed = await body(req);
      if (res.destroyed) return;
      const disconnect = new AbortController();
      const catalog =
        parsed && typeof parsed === 'object' && 'method' in parsed && parsed.method === 'tools/list';
      const encodings = catalog ? catalogEncodings(req.headers['accept-encoding']) : undefined;
      if (encodings) {
        res.setHeader('Vary', 'Accept-Encoding');
        if (!encodings.gzip && !encodings.identity) {
          res.writeHead(406).end();
          return;
        }
      }
      const mcp = createMcpServer(app, principal, profile, {
        signal: disconnect.signal,
        beginRunWait: () => beginRunWait(principal.actorId),
        onDemand: profiles.length === 0,
      });
      const options = { sessionIdGenerator: undefined, enableJsonResponse: true };
      const transport = encodings?.gzip
        ? new CatalogHttpTransport(options)
        : new NodeStreamableHTTPServerTransport(options);
      res.once('close', () => {
        disconnect.abort();
        void mcp.close().catch(() => {});
      });
      const profiled =
        config.profiler?.wrapTransport(transport, {
          transport: 'http',
          profile,
          actorId: principal.actorId,
        }) ?? transport;
      await mcp.connect(config.timing?.wrapTransport(profiled, 'http', profile) ?? profiled);
      if (transport instanceof CatalogHttpTransport)
        await transport.respond(req, res, parsed, requestUrl, disconnect.signal, !encodings?.identity);
      else await transport.handleRequest(req, res, parsed);
    } catch (error) {
      if (res.destroyed) return;
      if (res.headersSent) {
        res.end();
        return;
      }
      const safe =
        error instanceof DomainError ? error : new DomainError('INTERNAL_ERROR', 'Request failed.');
      const status =
        safe.code === 'UNAUTHENTICATED'
          ? 401
          : safe.code === 'INSUFFICIENT_SCOPE' || safe.code === 'FORBIDDEN'
            ? 403
            : safe.code === 'REQUEST_TOO_LARGE'
              ? 413
              : safe.code === 'INVALID_INPUT'
                ? 400
                : 500;
      if (status === 401 || safe.code === 'INSUFFICIENT_SCOPE')
        res.setHeader(
          'WWW-Authenticate',
          `Bearer resource_metadata="${metadataUrl}", scope="ticketing:read ticketing:write", error="${status === 401 ? 'invalid_token' : 'insufficient_scope'}"`,
        );
      json(res, status, { error: safe.code, message: safe.message });
    } finally {
      if (admitted) active--;
    }
  });
  server.requestTimeout = 20000;
  server.headersTimeout = 10000;
  return server;
}
