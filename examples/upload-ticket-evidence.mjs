#!/usr/bin/env node
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { basename } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

async function main() {
  const [url, project_id, ticket_id, ...paths] = process.argv.slice(2);
  if (!url || !project_id || !ticket_id || !paths.length)
    throw new Error(
      'Usage: node examples/upload-ticket-evidence.mjs HTTPS_MCP_URL PROJECT_UUID TICKET FILE...',
    );
  const endpoint = new URL(url);
  if (
    endpoint.protocol !== 'https:' &&
    !(endpoint.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname))
  )
    throw new Error('Use HTTPS or a loopback test server.');
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
    throw new Error('Use the bare MCP URL.');
  const token = process.env.TICKETING_ACCESS_TOKEN;
  if (!token) throw new Error('Set TICKETING_ACCESS_TOKEN to a ticketing access token with write scope.');
  const client = new Client({ name: 'ticket-evidence-uploader', version: '1' });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(endpoint, {
        requestInit: { headers: { Authorization: 'Bearer ' + token }, redirect: 'error' },
      }),
    );
    for (const path of paths) {
      const file = await open(path, 'r');
      let bytes;
      try {
        const info = await file.stat();
        if (!info.isFile() || !info.size || info.size > 16_384)
          throw new Error('Expected a regular file of 1–16384 bytes: ' + path);
        bytes = Buffer.alloc(info.size + 1);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        if (offset !== info.size) throw new Error('File size changed during upload: ' + path);
        bytes = bytes.subarray(0, offset);
      } finally {
        await file.close();
      }
      const filename = basename(path);
      if (!isUtf8(bytes) || bytes.includes(0)) throw new Error('Expected a UTF-8 text receipt: ' + path);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const idempotency_key =
        'upload-' +
        createHash('sha256')
          .update(JSON.stringify([ticket_id, filename, sha256]))
          .digest('hex');
      const args = {
        project_id,
        ticket_id,
        filename,
        sha256,
        content_base64: bytes.toString('base64'),
        idempotency_key,
      };
      const result = await client.callTool({
        name: 'profile_tool',
        arguments: { name: 'full.ticket_evidence_upload', args },
      });
      const receipt = result.structuredContent;
      if (!receipt?.ok)
        throw new Error(
          filename + ': ' + (receipt?.error?.code ?? 'UPLOAD_FAILED') + ' ' + (receipt?.error?.message ?? ''),
        );
      if (receipt.data.sha256 !== sha256 || receipt.data.bytes !== bytes.length)
        throw new Error('Server receipt mismatch: ' + filename);
      console.log(JSON.stringify({ file: path, ...receipt.data }));
    }
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
