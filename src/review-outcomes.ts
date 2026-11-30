import { z } from 'zod';

const id = z.uuid();
const revision = z.number().int().positive();
const timestamp = z.iso.datetime();
export const outcomeSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('submission'),
      id,
      ticket_id: id,
      project_id: id,
      requirements_revision: revision,
      created_at: timestamp,
    })
    .strict(),
  z
    .object({
      kind: z.literal('review'),
      id,
      submission_id: id,
      ticket_id: id,
      project_id: id,
      requirements_revision: revision,
      decision: z.enum(['approve', 'request_changes']),
      created_at: timestamp,
    })
    .strict(),
  z
    .object({
      kind: z.literal('ticket'),
      id,
      ticket_revision: revision,
      requirements_revision: revision,
      approved_submission_id: id.nullable(),
      observed_at_ms: z.number().int().nonnegative(),
    })
    .strict(),
]);
export type ReviewOutcome = z.infer<typeof outcomeSchema>;

/** Copy only identifiers, revisions and recorded outcomes, never evidence, feedback or tool arguments. */
export function reviewOutcomeMetadata(data: any, at: number): ReviewOutcome[] {
  const rows: unknown[] = [];
  const { ticket, submission, review } = data ?? {};
  if (
    submission &&
    ticket &&
    submission.ticket_id === ticket.id &&
    submission.project_id === ticket.project_id &&
    submission.requirements_revision === ticket.requirements_revision
  )
    rows.push({
      kind: 'submission',
      id: submission.id,
      ticket_id: submission.ticket_id,
      project_id: submission.project_id,
      requirements_revision: submission.requirements_revision,
      created_at: submission.created_at,
    });
  if (review && ticket && review.ticket_id === ticket.id && review.project_id === ticket.project_id)
    rows.push({
      kind: 'review',
      id: review.id,
      submission_id: review.submission_id,
      ticket_id: review.ticket_id,
      project_id: review.project_id,
      requirements_revision: ticket?.requirements_revision,
      decision: review.decision,
      created_at: review.created_at,
    });
  if (ticket)
    rows.push({
      kind: 'ticket',
      id: ticket.id,
      ticket_revision: ticket.revision,
      requirements_revision: ticket.requirements_revision,
      approved_submission_id: ticket.approved_submission_id,
      observed_at_ms: at,
    });
  return rows.flatMap((row) => {
    const parsed = outcomeSchema.safeParse(row);
    return parsed.success ? [parsed.data] : [];
  });
}
