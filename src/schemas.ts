import { z } from 'zod';
import { artifactIdentity, MAX_ARTIFACT_RANGE_BYTES } from './execution-artifacts.js';
import { clientId } from './client-capabilities.js';
import { evidenceByteLimit, evidenceFilename } from './ticket-evidence.js';
const id = z.uuid();
const ref = z.string().min(1).max(80);
const text = z.string().trim().min(1);
const project = { project_id: id };
const ticket = { ...project, ticket_id: ref };
const mutation = { idempotency_key: z.string().min(8).max(128) };
const revision = { expected_revision: z.int().positive() };
const labels = z.array(text.max(80)).max(30);
const page = { limit: z.int().min(1).max(100).default(10), offset: z.int().min(0).max(1_000_000).default(0) };
const maxTokens = z.int().min(512).max(32768);
const criteria = z.array(text.max(1000)).min(1).max(50);
const schedulingPolicy = z.enum(['priority_age', 'unblocking']);
const dispatchTarget = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{0,63}$/)
  .describe('Operator-defined dispatcher target alias.');
const reviewRoute = {
  review_authority: z.enum(['advisory', 'binding']).optional(),
  dispatch_trigger: z.literal('submission').optional(),
  review_provider: z.literal('openai').optional(),
  review_evidence_scope: z.literal('submission_and_project_evidence').optional(),
  review_backlog: z.enum(['future_only', 'include_pending']).optional(),
  preview_token: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
};
const reviewRouteConsistent = (value: Record<string, unknown>) =>
  value.review_dispatch === 'automatic'
    ? !!value.dispatch_target
    : value.dispatch_target === undefined &&
      Object.keys(reviewRoute).every((key) => value[key] === undefined);
const checkpointFields = {
  progress: text.max(16000),
  remaining: z.array(text.max(2000)).max(50).default([]),
  decisions: z.array(text.max(2000)).max(50).default([]),
  references: z.array(text.max(2000)).max(50).default([]),
};
export const executionHintsSchema = z
  .object({
    model: z.string().trim().max(128).nullable().optional(),
    effort: z.string().trim().max(32).nullable().optional(),
    client_id: clientId.nullable().optional(),
    operating_system: z.string().trim().max(80).nullable().optional(),
    environment: z.string().trim().max(80).nullable().optional(),
  })
  .strict()
  .nullable()
  .transform((value) => {
    const hints = {
      ...(value?.model ? { model: value.model } : {}),
      ...(value?.effort ? { effort: value.effort } : {}),
      ...(value?.client_id ? { client_id: value.client_id } : {}),
      ...(value?.operating_system ? { operating_system: value.operating_system } : {}),
      ...(value?.environment ? { environment: value.environment } : {}),
    };
    return Object.keys(hints).length ? hints : null;
  });
const ticketFields = {
  title: text.max(300),
  description: text.max(16000),
  execution_hints: executionHintsSchema.optional(),
  priority: z.int().min(1).max(5).default(3),
  labels: labels.default([]),
  capabilities: labels.default([]),
  assignee_id: id.nullable().default(null),
  parent_id: ref.nullable().default(null),
  criteria,
};
const deliveryTicket = z
  .object({ ...ticketFields, status: z.enum(['backlog', 'ready']).default('backlog') })
  .strict();
const ideaStatus = z.enum(['submitted', 'parked', 'declined', 'promoted']);
const ideaFields = z.object({
  title: text.max(300),
  problem: text.max(16000),
  proposal: text.max(16000),
  why: text.max(16000),
});
const evidence = z
  .object({
    criterion_id: id,
    result: z.enum(['pass', 'fail']),
    summary: text.max(4000),
    references: z.array(text.max(2000)).min(1).max(20),
  })
  .strict();
export const schemas = {
  spike_schedule: z
    .object({
      ...project,
      ...mutation,
      idea_id: id,
      question: text.max(16000),
      time_budget_ms: z.int().min(1).max(604800000),
      assignee_id: id.nullable().default(null),
      execution_hints: executionHintsSchema.optional(),
    })
    .strict(),
  spike_list: z.object({ ...project, ...page, idea_id: id.optional() }).strict(),
  spike_get: z.object({ ...project, spike_id: id }).strict(),
  spike_claim: z
    .object({
      ...project,
      ...mutation,
      spike_id: id,
      client_id: clientId.optional(),
      handoff_checkpoint_id: id.optional(),
      include_context: z.boolean().default(true),
      max_tokens: maxTokens.default(4096),
    })
    .strict()
    .refine((value) => !value.handoff_checkpoint_id || value.include_context, {
      message: 'Handoff acknowledgment requires complete context.',
    }),
  spike_complete: z
    .object({
      ...project,
      ...mutation,
      ...revision,
      spike_id: id,
      claim_token: id,
      findings: text.max(16000),
      evidence: z.array(text.max(2000)).min(1).max(50),
      recommendation: z.enum(['promote', 'park', 'decline']),
    })
    .strict(),
  idea_create: z
    .object({
      ...project,
      ...mutation,
      ...ideaFields.shape,
    })
    .strict(),
  idea_list: z.object({ ...project, ...page, status: ideaStatus.optional() }).strict(),
  idea_get: z.object({ ...project, idea_id: id }).strict(),
  idea_update: z
    .strictObject({ ...project, ...mutation, ...revision, idea_id: id, ...ideaFields.partial().shape })
    .refine(
      (data) =>
        data.title !== undefined ||
        data.problem !== undefined ||
        data.proposal !== undefined ||
        data.why !== undefined,
      'Provide at least one idea field.',
    ),
  idea_triage: z.discriminatedUnion('action', [
    z
      .object({
        ...project,
        ...mutation,
        ...revision,
        idea_id: id,
        action: z.enum(['park', 'decline']),
        rationale: text.max(4000),
      })
      .strict(),
    z
      .object({
        ...project,
        ...mutation,
        ...revision,
        idea_id: id,
        action: z.literal('promote'),
        rationale: text.max(4000),
        tickets: z.array(deliveryTicket).min(1).max(50),
        spike_ids: z.array(id).max(50).optional(),
      })
      .strict(),
  ]),
  milestone_create: z
    .object({
      ...project,
      ...mutation,
      name: text.max(200),
      outcome: text.max(16000),
      exit_criteria: criteria,
    })
    .strict(),
  milestone_update: z
    .object({
      ...project,
      ...mutation,
      ...revision,
      milestone_id: id,
      name: text.max(200).optional(),
      outcome: text.max(16000).optional(),
      exit_criteria: criteria.optional(),
    })
    .strict(),
  milestone_complete: z
    .object({
      ...project,
      ...mutation,
      ...revision,
      milestone_id: id,
      confirm_exit_criteria: z.literal(true),
    })
    .strict(),
  ticket_milestone_set: z
    .object({ ...ticket, ...mutation, milestone_id: id.nullable(), expected_milestone_id: id.nullable() })
    .strict(),
  milestone_list: z.object({ ...project, ...page }).strict(),
  milestone_get: z.object({ ...project, ...page, milestone_id: id }).strict(),
  run_submit: z
    .object({
      ...ticket,
      ...mutation,
      claim_token: id,
      recipe_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/),
      checkpoint: z.object(checkpointFields).strict(),
      completion_condition: z
        .object({ kind: z.literal('exit_code'), exit_code: z.int().min(0).max(255) })
        .strict(),
    })
    .strict(),
  run_get: z.object({ ...project, run_id: id, max_tokens: maxTokens.default(2048) }).strict(),
  run_wait: z
    .object({
      ...project,
      run_id: id,
      timeout_ms: z.int().min(0).max(30000).default(1000),
      max_tokens: maxTokens.default(2048),
    })
    .strict(),
  run_cancel: z.object({ ...project, ...mutation, run_id: id }).strict(),
  artifact_read: z
    .object({
      ...project,
      artifact_id: z.string().regex(artifactIdentity),
      ticket_id: id
        .optional()
        .describe('Ticket under review when the artifact is cited from another ticket.'),
      offset: z
        .number()
        .int()
        .nonnegative()
        .max(Number.MAX_SAFE_INTEGER - MAX_ARTIFACT_RANGE_BYTES)
        .default(0),
      length: z.number().int().nonnegative().max(MAX_ARTIFACT_RANGE_BYTES).default(4096),
      max_tokens: maxTokens.default(2048),
    })
    .strict(),
  run_timeline: z
    .object({
      ...project,
      run_id: id,
      after_sequence: z.int().min(0).max(2147483647).default(0),
      limit: z.int().min(1).max(50).default(10),
      max_tokens: maxTokens.default(4096),
    })
    .strict(),
  project_list: z.object(page).strict(),
  project_get: z.object(project).strict(),
  project_create: z
    .object({
      ...mutation,
      key: z.string().regex(/^[A-Z][A-Z0-9]{1,11}$/),
      name: text.max(200),
      instructions: z.string().max(16000).default(''),
      github_enabled: z.boolean().optional(),
      policy: z.enum(['self', 'independent', 'human']).default('independent'),
      reviewer_actor_id: id
        .optional()
        .describe(
          'Registered verifier; independent requires one. Human policy always requires human final sign-off, even with an advisory agent.',
        ),
      review_dispatch: z.literal('automatic').optional(),
      dispatch_target: dispatchTarget.optional(),
      ...reviewRoute,
      scheduling_policy: schedulingPolicy.optional(),
      execution_hints: executionHintsSchema.optional(),
    })
    .strict()
    .refine(reviewRouteConsistent, {
      message: 'Automatic review requires review_dispatch and dispatch_target together.',
      path: ['dispatch_target'],
    }),
  project_update: z
    .object({
      ...project,
      ...mutation,
      ...revision,
      name: text.max(200).optional(),
      instructions: z.string().max(16000).optional(),
      github_enabled: z.boolean().optional(),
      policy: z.enum(['self', 'independent', 'human']).optional(),
      reviewer_actor_id: id
        .optional()
        .describe('Select a project verifier or admin for independent or human sign-off.'),
      review_dispatch: z.enum(['automatic', 'manual']).optional(),
      dispatch_target: dispatchTarget.optional(),
      ...reviewRoute,
      scheduling_policy: schedulingPolicy.nullable().optional(),
      execution_hints: executionHintsSchema.optional(),
    })
    .strict()
    .refine(reviewRouteConsistent, {
      message: 'Route fields require review_dispatch automatic and dispatch_target.',
    }),
  project_dispatcher_status: z.object({ ...project }).strict(),
  project_dispatcher_register: z
    .object({
      ...project,
      ...mutation,
      review_dispatch: z.enum(['automatic', 'manual']),
      dispatch_target: dispatchTarget.optional(),
      ...reviewRoute,
    })
    .strict()
    .refine(reviewRouteConsistent, {
      message: 'Provide dispatch_target only for automatic review.',
      path: ['dispatch_target'],
    }),
  project_dispatcher_preview: z
    .object({
      project_id: id.optional(),
      policy: z.enum(['self', 'independent', 'human']).optional(),
      reviewer_actor_id: id.optional(),
      review_dispatch: z.literal('automatic'),
      dispatch_target: dispatchTarget,
      ...reviewRoute,
    })
    .strict(),
  member_set: z
    .object({
      ...project,
      ...mutation,
      actor_id: id,
      role: z.enum(['reader', 'contributor', 'verifier', 'admin', 'none']),
    })
    .strict(),
  tickets_create: z
    .object({
      ...project,
      ...mutation,
      tickets: z.array(deliveryTicket).min(1).max(50),
    })
    .strict(),
  ticket_get: z.object(ticket).strict(),
  ticket_history: z
    .object({
      ...ticket,
      ...page,
      kind: z
        .enum(['notes', 'submissions', 'reviews', 'github', 'checkpoints', 'executions', 'changes'])
        .default('notes'),
      item_id: id.optional(),
      evidence_offset: z.int().min(0).max(50).optional(),
      after_sequence: z.int().nonnegative().optional(),
      nonblocking_unanswered: z.literal(true).optional(),
    })
    .strict()
    .refine(
      (input) =>
        input.evidence_offset === undefined ||
        (input.kind === 'submissions' && !!input.item_id && input.offset === 0),
      { message: 'evidence_offset requires one exact submission.', path: ['evidence_offset'] },
    )
    .refine((input) => input.after_sequence === undefined || input.kind === 'changes', {
      message: 'after_sequence requires changes history.',
      path: ['after_sequence'],
    })
    .refine((input) => !input.nonblocking_unanswered || (input.kind === 'notes' && !input.item_id), {
      message: 'nonblocking_unanswered requires notes history and cannot be combined with item_id.',
      path: ['nonblocking_unanswered'],
    }),
  ticket_list: z
    .object({
      ...project,
      ...page,
      view: z.literal('queue').optional(),
      parent_id: ref.optional(),
      status: z.enum(['backlog', 'ready', 'in_progress', 'in_review', 'done', 'cancelled']).optional(),
    })
    .strict(),
  ticket_update: z
    .object({
      ...ticket,
      ...mutation,
      ...revision,
      title: ticketFields.title.optional(),
      description: ticketFields.description.optional(),
      execution_hints: executionHintsSchema.optional(),
      priority: z.int().min(1).max(5).optional(),
      labels: labels.optional(),
      capabilities: labels.optional(),
      assignee_id: id.nullable().optional(),
      parent_id: ref.nullable().optional(),
      criteria: criteria.optional(),
    })
    .strict(),
  ticket_transition: z
    .object({
      ...ticket,
      ...mutation,
      ...revision,
      status: z.enum(['backlog', 'ready', 'cancelled']),
      reason: text.max(2000),
    })
    .strict(),
  ticket_github_refresh: z
    .object({ ...ticket, ...mutation, pull_request_number: z.int().min(1).max(2147483647).optional() })
    .strict(),
  ticket_link: z
    .object({
      ...project,
      ...mutation,
      source_id: ref,
      target_id: ref,
      kind: z.enum(['blocks', 'related']),
      action: z.enum(['add', 'remove']),
    })
    .strict(),
  work_next: z
    .object({
      ...project,
      client_id: clientId.optional(),
      capabilities: labels.default([]),
      labels: labels.default([]),
      mode: z.enum(['execution', 'review']).default('execution'),
      limit: z.int().min(1).max(25).default(1),
    })
    .strict(),
  work_claim: z
    .object({
      ...project,
      ...mutation,
      client_id: clientId.optional(),
      ticket_id: ref.optional(),
      handoff_checkpoint_id: z
        .string()
        .refine((value) => id.safeParse(value).success)
        .optional(),
      capabilities: labels.default([]),
      labels: labels.default([]),
      include_context: z.boolean().default(true),
      max_tokens: maxTokens.default(4096),
    })
    .strict()
    .refine((value) => !value.handoff_checkpoint_id || (value.ticket_id && value.include_context), {
      message: 'Handoff acknowledgment requires ticket_id and complete context.',
    }),
  work_heartbeat: z.object({ ...ticket, ...mutation, claim_token: id }).strict(),
  work_release: z.object({ ...ticket, ...mutation, claim_token: id, reason: text.max(2000) }).strict(),
  ticket_checkpoint: z
    .object({
      ...ticket,
      ...mutation,
      claim_token: id,
      ...checkpointFields,
      handoff: z
        .object({
          recipient_id: id,
          workspace_id: z.string().regex(/^[\w.-]{1,80}$/),
          commit: z.string().regex(/^[a-f0-9]{40}$/),
        })
        .strict()
        .optional(),
    })
    .strict()
    .refine((value) => !value.handoff || value.remaining.length > 0, {
      message: 'Handoffs require remaining responsibility.',
    }),
  ticket_note: z
    .object({
      ...ticket,
      ...mutation,
      kind: z.enum(['comment', 'question', 'answer']).default('comment'),
      body: text.max(16000),
      blocking: z.boolean().default(false),
      answer_to: id.optional(),
    })
    .strict(),
  ticket_evidence_upload: z.strictObject({
    ...ticket,
    ...mutation,
    filename: z.string().max(102).regex(evidenceFilename),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    content_base64: z
      .string()
      .min(4)
      .max(4 * Math.ceil(evidenceByteLimit / 3)),
  }),
  ticket_submit: z
    .object({
      ...ticket,
      ...mutation,
      ...revision,
      claim_token: id,
      evidence: z.array(evidence).min(1).max(50),
      summary: text.max(16000),
    })
    .strict(),
  review_retry: z.strictObject({
    ...ticket,
    ...mutation,
    ...revision,
    submission_id: id,
    retry_fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  ticket_review: z
    .object({
      ...ticket,
      ...mutation,
      ...revision,
      submission_id: id,
      decision: z.enum(['approve', 'request_changes']),
      feedback: text.max(16000),
      automatic: z.literal(true).optional(),
    })
    .strict(),
  ticket_context: z
    .object({
      ...ticket,
      detail: z.enum(['brief', 'standard', 'full']).default('brief'),
      max_tokens: maxTokens.optional(),
      if_none_match: text.max(128).optional(),
    })
    .strict(),
  search: z
    .object({
      ...project,
      query: text.max(1000),
      limit: z.int().min(1).max(100).default(3),
      kind: z.enum(['ticket', 'knowledge', 'checkpoint']).optional(),
      status: z.enum(['backlog', 'ready', 'in_progress', 'in_review', 'done', 'cancelled']).optional(),
      labels: labels.default([]),
    })
    .strict(),
  checkpoint_get: z.object({ ...project, checkpoint_id: id }).strict(),
  knowledge_get: z.object({ ...project, knowledge_id: id, revision: z.int().positive().optional() }).strict(),
  knowledge_promote: z
    .object({
      ...project,
      ...mutation,
      source_project_id: id,
      source_knowledge_id: id,
      source_revision: z.int().positive(),
      fact: z.object({ key: text.max(300), value: text.max(2000) }).strict(),
    })
    .strict(),
  knowledge_withdraw: z
    .object({
      ...project,
      ...mutation,
      promotion_id: id,
      source_project_id: id.optional(),
    })
    .strict(),
  knowledge_shared_list: z.object({ ...project, ...page }).strict(),
  knowledge_write: z
    .object({
      ...project,
      ...mutation,
      knowledge_id: id.optional(),
      expected_revision: z.int().positive().optional(),
      title: text.max(300),
      body: text.max(100000),
      kind: z
        .enum(['policy', 'decision', 'convention', 'pitfall', 'runbook', 'architecture', 'note'])
        .default('note'),
      sources: z
        .array(
          z
            .object({ kind: z.enum(['ticket', 'knowledge', 'checkpoint']), id, revision: z.int().positive() })
            .strict(),
        )
        .max(50)
        .optional(),
      fact: z
        .object({ key: text.max(300), value: text.max(2000) })
        .strict()
        .nullable()
        .optional(),
      expires_at: z.iso.datetime().nullable().optional(),
      supersedes: z
        .array(z.object({ id, revision: z.int().positive() }).strict())
        .max(50)
        .optional(),
      status: z.enum(['proposed', 'accepted']).optional(),
      verification: z
        .discriminatedUnion('state', [
          z.object({ state: z.literal('unverified') }).strict(),
          z.object({ state: z.literal('verified'), evidence: text.max(10000) }).strict(),
        ])
        .optional(),
      archived: z.boolean().default(false),
    })
    .strict(),
  changes_since: z
    .object({
      ...project,
      cursor: z.int().nonnegative().default(0),
      limit: z.int().min(1).max(100).default(25),
    })
    .strict(),
};
export type Operation = keyof typeof schemas;
export type Input<K extends Operation> = z.infer<(typeof schemas)[K]>;
export const readOperations = new Set<Operation>([
  'spike_list',
  'spike_get',
  'idea_list',
  'idea_get',
  'milestone_list',
  'milestone_get',
  'run_get',
  'run_wait',
  'artifact_read',
  'run_timeline',
  'project_list',
  'project_get',
  'project_dispatcher_preview',
  'project_dispatcher_status',
  'ticket_get',
  'ticket_history',
  'ticket_list',
  'work_next',
  'ticket_context',
  'search',
  'knowledge_get',
  'knowledge_shared_list',
  'checkpoint_get',
  'changes_since',
]);
export const descriptions: Record<Operation, string> = {
  spike_schedule:
    'Schedule a separate research spike from an idea with a question and elapsed time budget, starting on first claim.',
  spike_list:
    'Discover project research separately from delivery work, including completed findings and budget exhaustion.',
  spike_get: 'Read the research question, durable findings, evidence, recommendation and elapsed budget.',
  spike_claim:
    'Claim or resume research separately from delivery work. Reclaims never reset the first-claim deadline.',
  spike_complete:
    'Record findings, evidence and a promote/park/decline recommendation with the current research claim. Results remain allowed after budget exhaustion; idea triage stays separate.',
  idea_update:
    'Edit title, problem, proposal or why at the expected idea revision. Promoted ideas retain their delivery provenance.',
  idea_create:
    'Capture a project proposal with its problem, possible improvement and value. Ideas are never claimable.',
  idea_list: 'List project ideas, including parked, declined and promoted dispositions.',
  idea_get: 'Read a project idea, its disposition and source links to delivery tickets.',
  idea_triage:
    'Park, decline or promote an idea with rationale and revision protection. Promotion atomically creates delivery tickets and provenance; retry with the same idempotency key.',
  milestone_create:
    'Create a project milestone with outcome and exit criteria. Contributor or admin required.',
  milestone_update: 'Edit a milestone with revision protection; edits reopen completion.',
  milestone_complete:
    'Explicitly confirm exit criteria after all member tickets have current accepted requirements.',
  ticket_milestone_set:
    'Attach, move or detach one same-project ticket. Supply its current milestone ID, or null, as expected_milestone_id. Does not change scheduling or dependencies.',
  milestone_list: 'Page compact milestone summaries with live ticket status counts and accepted progress.',
  milestone_get:
    'Read outcome, exit criteria, live progress and a page of compact member tickets. Follow has_more.',
  run_timeline:
    'Explain one authorized run, its immutable observation timeline, current ownership and next safe wake/action. Paginate by after_sequence; max_tokens bounds the complete result. Full profile only; no transcripts or credentials.',
  run_submit: 'Checkpoint and queue an operator-registered recipe under a live claim.',
  run_get: 'Read run status and evidence.',
  run_wait: 'Wait briefly for run status.',
  run_cancel: 'Admin only. Request run cancellation.',
  artifact_read: 'Read untrusted artifact byte ranges as base64 with SHA-256 hashes.',
  ticket_github_refresh:
    'Link or refresh a configured repository PR and read immutable checks for its exact head SHA.',
  project_list: 'List accessible projects.',
  project_get: 'Read project policy, verifier, members and observed review route.',
  project_create:
    'Create a project. Select a verifier for independent review; human policy always requires human final sign-off. Automatic routes require explicit authority, trigger, OpenAI packet/evidence consent and backlog choice plus project_dispatcher_preview with no project_id (zero pending). System admin only.',
  project_update:
    'Update project policy/verifier with revision protection. To change an automatic route, preview its proposed policy/reviewer and explicit consent first. Human sign-off permits advisory automation only. Project admin required.',
  project_dispatcher_register:
    'Project admin only. Apply an explicit advisory or binding OpenAI route using project_dispatcher_preview first. Choose future_only or include_pending. Advisory never approves or rejects. Manual revokes the route, but cannot recall evidence already sent. Reuse the idempotency key for an identical retry.',
  project_dispatcher_status:
    'Discover usable shared review targets (project admins only) and read generation-bound host readiness, recovery action and allowed relative evidence destination. Checks send no evidence to a provider. Enroll with preview/register, then wait for current host acknowledgement.',
  project_dispatcher_preview:
    'Preview pending submission count and provider/evidence consent before automatic review. Project admin only; omit project_id for a new project (zero pending, system admin required). Supply the proposed policy/reviewer when changing them. Pass the returned preview_token to create/update/register. Already-sent evidence cannot be recalled.',
  member_set:
    'Grant a registered identity a project role, or remove it with role none. The last admin cannot be removed. Requires project admin.',
  tickets_create:
    'Atomically create up to 50 tickets with acceptance criteria. Use status ready to make work claimable.',
  ticket_get: 'Read requirements, state, claim and blockers.',
  ticket_history: 'Page history. Follow returned offsets.',
  ticket_list:
    'Filter by status. Use view=queue for compact IDs, keys, statuses and revisions. Page with offset.',
  ticket_update:
    'Edit a ticket with revision protection. Requirement changes revoke claims and invalidate affected approvals.',
  ticket_transition: 'Prepare, cancel, or reopen work. Completion must use submission and review.',
  ticket_link:
    'Add or remove a blocking or related relationship. source_id is the prerequisite when kind is blocks.',
  work_next: 'Find eligible execution or review work, ordered by priority and age. Does not claim work.',
  work_claim: 'Claim or accept handoff; keep token.',
  work_heartbeat: 'Renew the claim for 10 minutes. Use a new idempotency key.',
  work_release: 'Release claim; keep checkpoints.',
  ticket_checkpoint: 'Save progress or offer a checkpoint handoff.',
  ticket_note: 'Append comments, questions or answers; blocking unanswered questions prevent work.',
  ticket_evidence_upload:
    'Upload a UTF-8 receipt (16 KiB max) for a ticket. Cite the returned reference in ticket_submit.',
  ticket_submit:
    'Submit each criterion’s observed result and references with a live claim and current revision.',
  review_retry:
    'Project admin: queue a failed binding review using ticket_get revision, submission_id and review_progress.retry_fingerprint. May incur provider usage. Never records a verdict.',
  ticket_review: 'Approve or request changes to the current submission.',
  ticket_context: 'Read requirements and bounded, untrusted context.',
  search: 'Search current records by text and meaning.',
  checkpoint_get: 'Read an exact checkpoint by ID.',
  knowledge_get: 'Read memory validity, conflicts and history. Follow current requirements.',
  knowledge_promote:
    'Explicitly share one exact supported fact into project_id. Requires administrator access to both projects. Never copies source prose or indexes.',
  knowledge_withdraw:
    'Withdraw a shared fact as destination administrator, or supply source_project_id as its source administrator. Audit remains.',
  knowledge_shared_list:
    'Read selected shared facts under current destination access and source validity. Private provenance requires source access. Not ticket requirements.',
  knowledge_write:
    'Propose project knowledge with sources, optional fact key/value, expiry and revision-pinned supersedes. Verification and acceptance require authorized review of unchanged evidence. Only current supported undisputed facts allow trusted reuse; current requirements remain mandatory. Policy documents require admin. Updates require expected_revision.',
  changes_since:
    'Read durable, commit-ordered project events after a cursor. Persist next_cursor after processing.',
};
