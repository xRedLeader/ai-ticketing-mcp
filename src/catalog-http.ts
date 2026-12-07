import type { IncomingMessage, ServerResponse } from 'node:http';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server';

const compress = promisify(gzip);

// Explicit gzip overrides a wildcard. Only a valid zero can exclude identity.
export function catalogEncodings(value: string | undefined) {
  const qualities = new Map<string, number>();
  for (const entry of (value ?? '').toLowerCase().split(',')) {
    const [coding, ...parameters] = entry.trim().split(/\s*;\s*/);
    if (!coding) continue;
    const q = /^q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.exec(parameters.join(';'));
    if (parameters.length && !q && coding !== 'gzip') continue;
    qualities.set(coding, parameters.length ? Number(q?.[1] ?? 0) : 1);
  }
  const wildcard = qualities.get('*');
  const identity = qualities.get('identity');
  const gzip = qualities.get('gzip') ?? wildcard ?? 0;
  return {
    identity: identity === undefined ? wildcard !== 0 : identity > 0,
    gzip: gzip > 0 && gzip >= (identity ?? 0),
  };
}

export class CatalogHttpTransport extends WebStandardStreamableHTTPServerTransport {
  async respond(
    req: IncomingMessage,
    res: ServerResponse,
    parsedBody: unknown,
    resource: URL,
    signal: AbortSignal,
    requireGzip: boolean,
  ) {
    const headers = new Headers();
    for (let i = 0; i < req.rawHeaders.length; i += 2)
      headers.append(req.rawHeaders[i]!, req.rawHeaders[i + 1]!);
    const response = await this.handleRequest(new Request(resource, { method: 'POST', headers, signal }), {
      parsedBody,
    });
    const resultHeaders = new Headers(response.headers);
    resultHeaders.append('Vary', 'Accept-Encoding');
    const body = Buffer.from(await response.arrayBuffer());
    let output: Uint8Array = body;
    if (
      requireGzip
        ? body.length > 0
        : response.ok &&
          resultHeaders.get('content-type')?.includes('application/json') &&
          body.length >= 1024
    ) {
      output = await compress(body);
      resultHeaders.set('Content-Encoding', 'gzip');
    }
    if (res.destroyed) return;
    resultHeaders.set('Content-Length', String(output.byteLength));
    res.writeHead(response.status, Object.fromEntries(resultHeaders));
    res.end(output);
  }
}
