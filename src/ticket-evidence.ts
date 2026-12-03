import { createHash, randomUUID } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm } from 'node:fs/promises';
import { isAbsolute, join, posix, resolve } from 'node:path';
import { DomainError, ensure } from './contracts.js';

export const evidenceByteLimit = 16_384;
export const evidenceFilename = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\.(?:json|jsonl|md|txt|log|csv)$/i;
const uploadPrefix = '.review-evidence/ticket-uploads/';

function projectDirectory(root: string | undefined, projectKey: string) {
  ensure(root && isAbsolute(root), 'UPLOAD_UNAVAILABLE', 'Ticket evidence uploads are not configured.');
  return resolve(root, projectKey, '.review-evidence', 'ticket-uploads');
}

export async function checkUploadedReferences(
  root: string | undefined,
  projectKey: string,
  ticketId: string,
  evidence: { references: string[] }[],
) {
  const uploads = new Set(
    evidence
      .flatMap((item) => item.references)
      .filter((ref) => {
        if (/^[a-z][a-z\d+.-]*:\/\//i.test(ref)) return false;
        const normalized = posix.normalize(ref.replaceAll('\\', '/')).toLowerCase();
        return ref.startsWith(uploadPrefix) || ('/' + normalized).includes('/' + uploadPrefix);
      }),
  );
  if (!uploads.size) return;
  const prefix = uploadPrefix + ticketId + '/';
  const directory = join(projectDirectory(root, projectKey), ticketId);
  const invalid = () =>
    new DomainError(
      'EVIDENCE_INCOMPLETE',
      'Use intact files and the exact references returned by ticket_evidence_upload for this ticket.',
    );
  for (const ref of uploads) {
    const leaf = ref.slice(prefix.length);
    if (!ref.startsWith(prefix) || !/^[a-f0-9]{64}-/.test(leaf) || !evidenceFilename.test(leaf.slice(65)))
      throw invalid();
    const path = join(directory, leaf);
    try {
      const info = await lstat(path);
      if (
        !info.isFile() ||
        info.nlink !== 1 ||
        info.size > evidenceByteLimit ||
        (await realpath(path)) !== path
      )
        throw invalid();
      if (
        createHash('sha256')
          .update(await readFile(path))
          .digest('hex') !== leaf.slice(0, 64)
      )
        throw invalid();
    } catch (error) {
      if (error instanceof DomainError || (error as NodeJS.ErrnoException).code === 'ENOENT') throw invalid();
      throw new DomainError('UPLOAD_UNAVAILABLE', 'Check the project upload mount and permissions.');
    }
  }
}

async function syncDirectory(path: string) {
  if (process.platform === 'win32') return; // Windows does not support opening directories for fsync.
  const handle = await open(path, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** The caller serializes writes with the project lock. Only the service and operator may write these directories. */
export async function uploadTicketEvidence(
  root: string | undefined,
  projectKey: string,
  ticketId: string,
  input: { filename: string; sha256: string; content_base64: string },
) {
  ensure(
    /^[A-Z][A-Z0-9]{1,11}$/.test(projectKey) && /^[0-9a-f-]{36}$/.test(ticketId),
    'INVALID_INPUT',
    'Invalid ticket identity.',
  );
  const bytes = Buffer.from(input.content_base64, 'base64');
  ensure(
    bytes.length > 0 &&
      bytes.length <= evidenceByteLimit &&
      isUtf8(bytes) &&
      !bytes.includes(0) &&
      bytes.toString('base64') === input.content_base64,
    'INVALID_INPUT',
    'Supply canonical base64 for a UTF-8 text receipt of 1–16384 bytes.',
  );
  ensure(
    createHash('sha256').update(bytes).digest('hex') === input.sha256,
    'HASH_MISMATCH',
    'SHA-256 does not match the uploaded bytes.',
  );
  const project = projectDirectory(root, projectKey);
  const directory = join(project, ticketId);
  const leaf = input.sha256 + '-' + input.filename;
  const destination = join(directory, leaf);
  const result = {
    ticket_id: ticketId,
    reference: uploadPrefix + ticketId + '/' + leaf,
    sha256: input.sha256,
    bytes: bytes.length,
  };
  try {
    // Project mounts are provisioned by the operator. An absent mount must never accept uploads.
    ensure((await realpath(project)) === project, 'UPLOAD_UNAVAILABLE', 'Invalid project upload directory.');
    await mkdir(directory, { mode: 0o750 }).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'EEXIST') throw e;
    });
    ensure(
      (await realpath(directory)) === directory,
      'UPLOAD_UNAVAILABLE',
      'Invalid ticket upload directory.',
    );
    const existing = await lstat(destination).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return null;
      throw e;
    });
    if (existing) {
      ensure(
        existing.isFile() &&
          existing.nlink === 1 &&
          existing.size === bytes.length &&
          (await readFile(destination)).equals(bytes),
        'EVIDENCE_CONFLICT',
        'Stored evidence does not match the upload.',
      );
    } else {
      ensure(
        (await readdir(directory)).length < 128,
        'EVIDENCE_LIMIT',
        'This ticket has reached its upload limit.',
      );
      const temporary = join(directory, '.' + randomUUID() + '.tmp');
      const file = await open(temporary, 'wx', 0o640);
      try {
        try {
          await file.writeFile(bytes);
          await file.sync();
        } finally {
          await file.close();
        }
        await rename(temporary, destination);
      } finally {
        await rm(temporary, { force: true });
      }
    }
    await syncDirectory(directory);
    await syncDirectory(project);
    return result;
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw new DomainError(
      'UPLOAD_UNAVAILABLE',
      'Check the project upload mount, permissions and available storage.',
    );
  }
}
