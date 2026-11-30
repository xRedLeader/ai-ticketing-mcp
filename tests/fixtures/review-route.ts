export const reviewConsent = {
  review_authority: 'binding',
  dispatch_trigger: 'submission',
  review_provider: 'openai',
  review_evidence_scope: 'submission_and_project_evidence',
  review_backlog: 'include_pending',
} as const;

export async function explicitReviewRoute(
  execute: (name: any, input: any) => Promise<any>,
  input: Record<string, any>,
) {
  const configured = { ...reviewConsent, ...input };
  const preview: Record<string, unknown> = { review_dispatch: 'automatic' };
  for (const key of [
    'project_id',
    'policy',
    'reviewer_actor_id',
    'dispatch_target',
    ...Object.keys(reviewConsent),
  ])
    if (configured[key] !== undefined) preview[key] = configured[key];
  const { preview_token } = await execute('project_dispatcher_preview', preview);
  return { ...configured, preview_token };
}
