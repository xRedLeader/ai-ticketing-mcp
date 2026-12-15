import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

export const reviewDecision = z
  .object({
    decision: z.enum(['approve', 'request_changes']),
    feedback: z.string().trim().min(1).max(16000),
  })
  .strict();
export const bindingCall = z.object({ name: z.literal('ticket_review'), arguments: reviewDecision }).strict();
export const bindingCallSchema = z.toJSONSchema(bindingCall);

// Only the dispatcher supplies actor, project, submission, revision and receipt key.
export async function callScopedReview(execute, scope, verdict) {
  let recorded;
  const server = new McpServer({ name: 'assigned-review', version: '1' });
  server.registerTool('ticket_review', { inputSchema: reviewDecision }, async (input) => {
    try {
      recorded = await execute('ticket_review', { ...input, ...scope, automatic: true });
      return { content: [{ type: 'text', text: 'recorded' }] };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: error.code ?? 'RECORD_FAILED' }] };
    }
  });
  const client = new Client({ name: 'assigned-reviewer', version: '1' });
  const [front, back] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(back);
    await client.connect(front);
    const result = await client.callTool({ name: 'ticket_review', arguments: verdict });
    if (result.isError)
      throw Object.assign(new Error('Binding review could not be recorded.'), {
        code: result.content[0]?.text,
      });
    return recorded;
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
}
