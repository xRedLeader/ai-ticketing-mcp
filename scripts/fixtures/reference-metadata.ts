import { createHash } from 'node:crypto';

const uuidFields = new Set([
  'id',
  'project_id',
  'ticket_id',
  'actor_id',
  'created_by',
  'assignee_id',
  'parent_id',
  'criterion_id',
  'submission_id',
  'approved_submission_id',
  'answer_to',
  'source_id',
  'target_id',
  'checkpoint_id',
  'knowledge_id',
  'reference',
  'claim_token',
  'token',
  'idempotency_key',
]);
const timeFields = new Set(['created_at', 'updated_at', 'expires_at', 'observed_at']);
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export function normalizer(extraUuidFields: readonly string[] = []) {
  const ids = new Map<string, string>();
  const id = (value: string) => {
    if (!ids.has(value)) {
      const hex = createHash('sha256')
        .update(`reference-metadata-${ids.size + 1}`)
        .digest('hex');
      ids.set(
        value,
        `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`,
      );
    }
    return ids.get(value)!;
  };
  const visit = (value: any, key = ''): any => {
    if (Array.isArray(value)) return value.map((item) => visit(item));
    if (value && typeof value === 'object')
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((field) => [field, visit(value[field], field)]),
      );
    if (typeof value !== 'string') return value;
    if ((uuidFields.has(key) || extraUuidFields.includes(key)) && uuidPattern.test(value)) return id(value);
    if (key === 'fingerprint' && /^[a-f0-9]{64}$/.test(value))
      return createHash('sha256').update('reference-fingerprint').digest('hex');
    if (timeFields.has(key) && /^\d{4}-\d\d-\d\dT/.test(value)) return '2030-01-01T00:00:00.000Z';
    if (key === 'resource_uri' && value.startsWith('ticketing://'))
      return value.replace(/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/gi, id);
    return value;
  };
  return (value: any) => {
    const normalized = visit(value);
    if (value?.structuredContent && Array.isArray(value.content)) {
      normalized.content = value.content.map((block: any) => {
        if (block.type !== 'text') return visit(block);
        try {
          const parsed = JSON.parse(block.text);
          if (typeof parsed?.ok === 'boolean' && 'data' in parsed)
            return { ...visit(block), text: JSON.stringify(visit(parsed)) };
        } catch {
          /* Non-JSON text is preserved. */
        }
        return visit(block);
      });
    }
    return normalized;
  };
}
