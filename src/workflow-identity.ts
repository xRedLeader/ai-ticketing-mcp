import { createHash } from 'node:crypto';

export function workflowRevisionSha256(project: string, ticket: string, requirementsRevision: number) {
  return createHash('sha256')
    .update(JSON.stringify([project, ticket, requirementsRevision]))
    .digest('hex');
}
