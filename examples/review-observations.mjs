import { z } from 'zod';

export const usageFields = [
  'input_tokens',
  'cached_input_tokens',
  'cache_write_input_tokens',
  'output_tokens',
  'reasoning_output_tokens',
];
export function reportedUsage(usage) {
  const result = Object.fromEntries(
    usageFields.map((field) => [
      field,
      Number.isSafeInteger(usage?.[field]) && usage[field] >= 0 ? usage[field] : null,
    ]),
  );
  if (
    result.cached_input_tokens !== null &&
    result.input_tokens !== null &&
    result.cached_input_tokens > result.input_tokens
  )
    result.cached_input_tokens = null;
  if (
    result.reasoning_output_tokens !== null &&
    result.output_tokens !== null &&
    result.reasoning_output_tokens > result.output_tokens
  )
    result.reasoning_output_tokens = null;
  return result;
}
export function codexEvents(stdout) {
  try {
    return stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
  } catch {
    // Never include the native parser exception, which can quote the response.
    return null;
  }
}

export function codexUsage(stdout) {
  const events = Array.isArray(stdout) ? stdout : codexEvents(stdout);
  const terminal = events?.filter((event) => ['turn.completed', 'turn.failed'].includes(event?.type));
  return reportedUsage(terminal?.length === 1 ? terminal[0].usage : null);
}

const count = z.number().int().nonnegative();
const codexValidation = z
  .object({
    messages: count,
    phases: z
      .object({
        missing: count,
        null: count,
        commentary: count,
        final_answer: count,
        other: count,
      })
      .strict(),
    outcome: z.enum([
      'accepted',
      'invalid_stream',
      'incomplete_turn',
      'unexpected_event',
      'invalid_message',
      'unknown_phase',
      'no_final',
      'multiple_finals',
      'nonterminal_final',
      'ambiguous_progress',
      'invalid_json',
      'invalid_schema',
      'provider_failed',
      'process_failed',
    ]),
  })
  .strict();

const identifier = z.string().regex(/^[A-Za-z0-9:_-]{1,180}$/);
export const observationSchema = z
  .object({
    id: identifier,
    type: z.enum([
      'eligible',
      'attempt_started',
      'attempt_interrupted',
      'attempt_failed',
      'provider_started',
      'provider_usage',
      'recommended',
      'recorded',
      'intervention',
      'operator_observation',
    ]),
    submission_id: identifier,
    requirements_revision: z.number().int().positive(),
    at_ms: z.number().int().nonnegative(),
    attempt_id: identifier.optional(),
    attempt_number: z.number().int().positive().optional(),
    request_number: z.number().int().positive().optional(),
    binding: z.boolean().optional(),
    generation: identifier.nullable().optional(),
    reviewer_id: identifier.optional(),
    binding_revision: z.number().int().positive().nullable().optional(),
    interruption_basis: z.literal('lease_expired').optional(),
    transport: z.enum(['codex-cli', 'openai-responses']).optional(),
    codex_validation: codexValidation.optional(),
    decision: z.enum(['approve', 'request_changes']).optional(),
    review_id: identifier.optional(),
    code: z
      .string()
      .regex(/^[A-Z0-9_]{1,80}$/)
      .optional(),
    usage: z
      .object(
        Object.fromEntries(usageFields.map((field) => [field, z.number().int().nonnegative().nullable()])),
      )
      .strict()
      .optional(),
    intervention: z.enum(['manual_launch', 'sign_off', 'other']).optional(),
    accepts_advice: z.boolean().optional(),
    from_ms: z.number().int().nonnegative().optional(),
    through_ms: z.number().int().nonnegative().optional(),
  })
  .strict()
  .superRefine((event, context) => {
    const require = (condition, message) => {
      if (!condition) context.addIssue({ code: 'custom', message });
    };
    if (
      [
        'attempt_started',
        'attempt_interrupted',
        'attempt_failed',
        'provider_started',
        'provider_usage',
        'recommended',
      ].includes(event.type)
    )
      require(!!event.attempt_id, 'Attempt observation requires an attempt ID.');
    if (event.type === 'attempt_started')
      require(!!event.attempt_number, 'Attempt start requires its ordinal.');
    if (event.type === 'provider_started') require(!!event.transport, 'Provider start requires a transport.');
    if (event.type === 'provider_usage')
      require(!!event.usage, 'Usage observation requires reported fields.');
    if (['recommended', 'recorded'].includes(event.type))
      require(!!event.decision, 'Decision observation requires a verdict.');
    if (event.type === 'recorded') require(!!event.review_id, 'Recorded outcome requires a review ID.');
    if (event.type === 'intervention') {
      require(!!event.intervention, 'Intervention requires its kind.');
      if (event.intervention === 'sign_off')
        require(!!event.review_id, 'Sign-off requires a recorded review.');
      else
        require(!event.review_id &&
          !event.accepts_advice, 'Only sign-offs can name a review or accept advice.');
    }
    if (event.type === 'operator_observation')
      require(event.from_ms !== undefined &&
        event.through_ms !== undefined &&
        event.from_ms <= event.through_ms &&
        event.through_ms <= event.at_ms, 'Attest an elapsed operator-observation window.');
  });

export function initializeObservations(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS review_observations (
    id TEXT PRIMARY KEY, submission_id TEXT NOT NULL, requirements_revision INTEGER NOT NULL,
    observation TEXT NOT NULL
  )`);
}

export function recordObservation(db, input, { once = false } = {}) {
  const event = observationSchema.parse(input);
  const encoded = JSON.stringify(event);
  const previous = db.prepare('SELECT observation FROM review_observations WHERE id=?').get(event.id);
  if (previous) {
    const saved = JSON.parse(previous.observation);
    if (['intervention', 'operator_observation'].includes(event.type)) saved.at_ms = event.at_ms;
    if (!once && JSON.stringify(saved) !== encoded)
      throw new Error('Observation ID already has different metadata.');
    return;
  }
  db.prepare(
    'INSERT INTO review_observations(id,submission_id,requirements_revision,observation) VALUES(?,?,?,?)',
  ).run(event.id, event.submission_id, event.requirements_revision, encoded);
}
