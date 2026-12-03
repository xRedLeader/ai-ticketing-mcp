import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { promisify } from 'node:util';
import { createSqliteAdapters } from '../src/adapters/sqlite.js';
import { createApplication } from '../src/application.js';
import { createHttpServer } from '../src/http.js';
import { fixture, hasCode } from '../src/testing/contracts.js';
import { modelReview } from '../examples/review-dispatch.mjs';

it('uploads from the SDK on bare HTTP and delivers only the pinned ticket bytes to the independent reviewer', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ticket-upload-'));
  const adapters = createSqliteAdapters(join(root, 'tickets.sqlite'));
  t.after(async () => {
    await adapters.storage.close();
    await adapters.search.close();
    await rm(root, { recursive: true, force: true });
  });
  await adapters.storage.migrate();
  const f = await fixture(adapters);
  const app = createApplication({ ...adapters, evidenceUploadRoot: root });
  const ticket = await f.ticket();
  const workspace = join(root, f.project.key);
  const evidenceRoot = join(workspace, '.review-evidence');
  const data = Buffer.from('\ufeffreceipt: café\r\n');
  const filename = 'receipt.json';
  const args = {
    project_id: f.project.id,
    ticket_id: ticket.key,
    filename,
    sha256: createHash('sha256').update(data).digest('hex'),
    content_base64: data.toString('base64'),
    idempotency_key: randomUUID(),
  };
  const upload = (argsOverride = {}, actor = f.worker.id) =>
    app.execute(actor, 'ticket_evidence_upload', { ...args, ...argsOverride });
  await assert.rejects(upload({}, f.outsider.id), hasCode('FORBIDDEN'));
  await assert.rejects(upload({}, f.reviewer.id), hasCode('FORBIDDEN'));
  await assert.rejects(upload({ ticket_id: randomUUID() }), hasCode('NOT_FOUND'));
  await assert.rejects(upload(), hasCode('UPLOAD_UNAVAILABLE'));
  await mkdir(join(evidenceRoot, 'ticket-uploads'), { recursive: true });
  await assert.rejects(upload({ sha256: '0'.repeat(64) }), hasCode('HASH_MISMATCH'));
  await assert.rejects(upload({ filename: '../receipt.json' }), hasCode('INVALID_INPUT'));
  await assert.rejects(upload({ content_base64: '/w==' }), hasCode('INVALID_INPUT'));
  await assert.rejects(upload({ content_base64: 'YQ= ' }), hasCode('INVALID_INPUT'));
  await assert.rejects(
    upload({ content_base64: Buffer.alloc(16385, 65).toString('base64') }),
    hasCode('INVALID_INPUT'),
  );
  const server = createHttpServer(app, {
    publicUrl: 'http://localhost',
    issuer: 'http://localhost/issuer',
    authenticate: async (authorization) => ({
      actorId: f.worker.id,
      scopes: new Set(
        authorization === 'Bearer uploader' ? ['ticketing:read', 'ticketing:write'] : ['ticketing:read'],
      ),
    }),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert(address && typeof address === 'object');
  const path = join(root, filename);
  await writeFile(path, data);
  const run = async (token: string) =>
    (
      await promisify(execFile)(
        process.execPath,
        [
          'examples/upload-ticket-evidence.mjs',
          `http://127.0.0.1:${address.port}/mcp`,
          f.project.id,
          ticket.key,
          path,
        ],
        { env: { ...process.env, TICKETING_ACCESS_TOKEN: token } },
      )
    ).stdout;
  await assert.rejects(run('read-only'), /INSUFFICIENT_SCOPE/);
  const receipt = JSON.parse(await run('uploader'));
  assert.equal(await run('uploader'), JSON.stringify(receipt) + '\n');
  assert.equal(receipt.sha256, args.sha256);
  assert.equal(receipt.ticket_id, ticket.id);
  const file = join(workspace, receipt.reference);
  assert.deepEqual(await readFile(file), data);
  assert.equal((await readdir(join(evidenceRoot, 'ticket-uploads', ticket.id))).length, 1);
  const second = Buffer.from('different receipt');
  const secondReceipt = (await upload({
    idempotency_key: randomUUID(),
    content_base64: second.toString('base64'),
    sha256: createHash('sha256').update(second).digest('hex'),
  })) as { reference: string };
  assert.notEqual(secondReceipt.reference, receipt.reference);
  assert.deepEqual(await readFile(join(workspace, secondReceipt.reference)), second);
  assert.equal((await f.read(ticket.id)).ticket.revision, ticket.revision);
  const claim = await f.claim(ticket.id);
  const detail = await f.read(ticket.id);
  const submit = (reference: string) =>
    app.execute(f.worker.id, 'ticket_submit', {
      project_id: f.project.id,
      idempotency_key: randomUUID(),
      ticket_id: ticket.id,
      expected_revision: detail.ticket.revision,
      claim_token: claim.claim.token,
      summary: 'Read receipt',
      evidence: detail.criteria.map((c: { id: string }) => ({
        criterion_id: c.id,
        result: 'pass',
        summary: 'Recorded',
        references: [reference],
      })),
    });
  await assert.rejects(
    submit(receipt.reference.replace(ticket.id, randomUUID())),
    hasCode('EVIDENCE_INCOMPLETE'),
  );
  await assert.rejects(submit(receipt.reference + '.txt'), hasCode('EVIDENCE_INCOMPLETE'));
  await assert.rejects(submit('./' + receipt.reference), hasCode('EVIDENCE_INCOMPLETE'));
  await assert.rejects(submit(receipt.reference.replaceAll('/', '\\')), hasCode('EVIDENCE_INCOMPLETE'));
  await writeFile(file, 'changed before submission');
  await assert.rejects(submit(receipt.reference), hasCode('EVIDENCE_INCOMPLETE'));
  await writeFile(file, data);
  await submit(receipt.reference);
  const {
    items: [submission],
  } = (await app.execute(f.reviewer.id, 'ticket_history', {
    project_id: f.project.id,
    ticket_id: ticket.id,
    kind: 'submissions',
    limit: 1,
  })) as { items: { ticket_id: string }[] };
  assert.equal(submission?.ticket_id, ticket.id);
  let calls = 0;
  const review = (row = submission) =>
    modelReview(
      { workspace, evidenceRoot },
      { detail, submission: row },
      async (_url: string, init: RequestInit) => {
        calls++;
        const input = JSON.parse(JSON.parse(String(init.body)).input);
        assert.equal(input.attachments[0].text, data.toString('utf8'));
        return Response.json({
          status: 'completed',
          output: [
            {
              type: 'message',
              content: [
                {
                  type: 'output_text',
                  text: JSON.stringify({ decision: 'approve', feedback: 'Verified receipt' }),
                },
              ],
            },
          ],
        });
      },
    );
  assert.equal((await review()).decision, 'approve');
  await assert.rejects(review({ ...submission, ticket_id: randomUUID() }), hasCodeLikeIncomplete);
  await writeFile(file, 'tampered');
  await assert.rejects(review(), hasCodeLikeIncomplete);
  assert.equal(calls, 1);
  await assert.rejects(upload({ idempotency_key: randomUUID() }), hasCode('EVIDENCE_CONFLICT'));
});

function hasCodeLikeIncomplete(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'REVIEW_EVIDENCE_INCOMPLETE';
}
