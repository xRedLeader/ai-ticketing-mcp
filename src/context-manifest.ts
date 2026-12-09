import { createHash } from 'node:crypto';
import type { Client } from '@modelcontextprotocol/client';
import { DomainError, ensure, type Ticket, type Note, type Submission } from './contracts.js';
import { serializeSuccessEnvelope } from './envelope.js';
import { artifactResultSchema, type ArtifactResult } from './execution-artifacts.js';
import { resultSchemas } from './result-schemas.js';
import { schemas } from './schemas.js';
import { RetainedResponses } from './context-retention.js';

type Arguments = Record<string, unknown>;
interface Context extends Record<string, unknown> {
  fingerprint: string;
  authorization_binding: string;
  not_modified: false;
  ticket: Ticket;
  omitted: {
    retrieve_with: string;
    arguments: Arguments;
    revision?: number;
    required_before?: 'execution' | 'review';
  }[];
}
interface Retrieval {
  operation: string;
  arguments: Arguments;
  data: unknown;
}
interface HistoryPage {
  items: (Note | Submission)[];
  authorization_binding?: string;
  next_evidence_offset?: number;
}
export interface ContextPacket {
  context: Context;
  retrieved: Retrieval[];
  pending: Context['omitted'];
  complete: boolean;
}
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const artifactVersion = ({ range: _range, ...metadata }: ArtifactResult) =>
  serializeSuccessEnvelope(metadata);

// One manifest belongs to one SDK client. Reconnecting or changing profiles discards all retained material.
export function createContextManifest(
  client: Client,
  { maxRetainedBytes = 4 * 1024 * 1024 }: { maxRetainedBytes?: number } = {},
) {
  let transport = client.transport;
  let instructions = client.getInstructions();
  let sessionId = transport?.sessionId;
  let generation = 0;
  const retained = new RetainedResponses(maxRetainedBytes);
  const forget = () => {
    generation++;
    retained.clear();
  };
  const connection = () => {
    ensure(client.transport, 'DISCONNECTED', 'Connect the SDK client before reading context.');
    if (
      transport !== client.transport ||
      instructions !== client.getInstructions() ||
      sessionId !== client.transport.sessionId
    ) {
      forget();
      transport = client.transport;
      instructions = client.getInstructions();
      sessionId = transport?.sessionId;
    }
    const currentTransport = transport;
    const currentInstructions = instructions;
    const currentSessionId = sessionId;
    return () =>
      ensure(
        currentTransport === client.transport &&
          currentInstructions === client.getInstructions() &&
          currentSessionId === client.transport?.sessionId,
        'CONNECTION_CHANGED',
        'Read again through the current SDK connection.',
      );
  };
  const call = async (operation: string, args: Arguments): Promise<any> => {
    const response = await client.callTool({
      name: operation,
      arguments: args,
      _meta: { 'ticketing/context-manifest': true },
    });
    const envelope = response.structuredContent as any;
    ensure(
      envelope && typeof envelope.ok === 'boolean',
      'INVALID_RESPONSE',
      'Expected a ticketing envelope.',
    );
    if (!envelope.ok)
      throw new DomainError(envelope.error.code, envelope.error.message, envelope.error.details);
    return envelope.data;
  };
  return {
    forget,
    async context(input: Arguments, purpose: 'execution' | 'review'): Promise<ContextPacket> {
      const connected = connection();
      const readGeneration = generation;
      const { if_none_match: _ignored, ...args } = schemas.ticket_context.parse(input);
      const key = serializeSuccessEnvelope({ operation: 'ticket_context', args, purpose });
      const saved = retained.peek(key);
      const previous: ContextPacket | undefined = saved ? JSON.parse(saved.text).data : undefined;
      try {
        const context = resultSchemas.ticket_context.parse(
          await call('ticket_context', {
            ...args,
            ...(previous ? { if_none_match: previous.context.fingerprint } : {}),
          }),
        ) as Context | { fingerprint: string; not_modified: true; authorization_binding?: string };
        connected();
        ensure(
          /^[a-f0-9]{64}$/.test(context.authorization_binding ?? ''),
          'INVALID_RESPONSE',
          'Context requires a server authorization binding.',
        );
        if (context.not_modified) {
          connected();
          ensure(
            previous &&
              context.fingerprint === previous.context.fingerprint &&
              context.authorization_binding === previous.context.authorization_binding,
            'MISSING_CONTEXT',
            'A conditional response requires the exact retained packet.',
          );
          if (readGeneration === generation) retained.touch(key, saved);
          return previous;
        }
        const packet: ContextPacket = { context, retrieved: [], pending: [], complete: true };
        for (const omission of context.omitted) {
          if (omission.required_before !== purpose) continue;
          if (omission.retrieve_with === 'artifact_read') {
            packet.pending.push(omission);
            packet.complete = false;
            continue;
          }
          ensure(
            ['checkpoint_get', 'ticket_history'].includes(omission.retrieve_with),
            'INVALID_RESPONSE',
            'Unsupported required context retrieval.',
          );
          const operation = omission.retrieve_with as 'checkpoint_get' | 'ticket_history';
          let args: Arguments = schemas[operation].parse(omission.arguments);
          for (;;) {
            let data = resultSchemas[operation].parse(await call(operation, args));
            connected();
            ensure(
              (data as { authorization_binding?: string }).authorization_binding ===
                context.authorization_binding,
              'CONTEXT_CHANGED',
              'Required context was read under different authorization.',
            );
            if (operation === 'ticket_history') {
              const first = resultSchemas.ticket_history.parse(data) as HistoryPage;
              if (first.next_evidence_offset !== undefined) {
                const submission = first.items[0];
                ensure(
                  first.items.length === 1 && submission && 'evidence' in submission,
                  'INVALID_RESPONSE',
                  'Expected one partial submission.',
                );
                let next: number | undefined = first.next_evidence_offset;
                while (next !== undefined) {
                  ensure(
                    next === submission.evidence.length && next <= 50,
                    'INVALID_RESPONSE',
                    'Submission evidence did not advance.',
                  );
                  const page = resultSchemas.ticket_history.parse(
                    await call(operation, {
                      ...args,
                      offset: 0,
                      item_id: submission.id,
                      evidence_offset: next,
                    }),
                  ) as HistoryPage;
                  connected();
                  const item = page.items[0];
                  ensure(
                    page.authorization_binding === context.authorization_binding &&
                      page.items.length === 1 &&
                      item &&
                      'evidence' in item &&
                      item.id === submission.id &&
                      item.requirements_revision === submission.requirements_revision &&
                      item.evidence.length > 0 &&
                      submission.evidence.length + item.evidence.length <= 50,
                    'INVALID_RESPONSE',
                    'Submission identity, authorization or evidence changed.',
                  );
                  submission.evidence.push(...item.evidence);
                  next = page.next_evidence_offset;
                }
                delete first.next_evidence_offset;
                data = first;
              }
            }
            if (operation === 'checkpoint_get') {
              const checkpoint = data as Note;
              ensure(
                checkpoint.project_id === context.ticket.project_id &&
                  checkpoint.ticket_id === context.ticket.id &&
                  checkpoint.id === args.checkpoint_id &&
                  (omission.revision === undefined || checkpoint.ticket_revision === omission.revision),
                'INVALID_RESPONSE',
                'Checkpoint identity or revision changed.',
              );
            }
            packet.retrieved.push({ operation, arguments: args, data });
            if (operation !== 'ticket_history' || args.item_id) break;
            const page = data as { items: unknown[]; has_more?: boolean; next_offset?: number };
            if (!(page.has_more ?? page.items.length === args.limit)) break;
            const nextOffset = page.next_offset ?? Number(args.offset) + page.items.length;
            ensure(
              Number.isSafeInteger(nextOffset) && nextOffset > Number(args.offset),
              'INVALID_RESPONSE',
              'Required history did not advance.',
            );
            args = { ...args, offset: nextOffset };
          }
        }
        connected();
        if (packet.retrieved.length) {
          const current = resultSchemas.ticket_context.parse(
            await call('ticket_context', {
              ...args,
              if_none_match: context.fingerprint,
            }),
          ) as { not_modified: boolean; fingerprint: string; authorization_binding?: string };
          connected();
          ensure(
            current.not_modified &&
              current.fingerprint === context.fingerprint &&
              current.authorization_binding === context.authorization_binding,
            'CONTEXT_CHANGED',
            'Requirements or authorization changed while recovering context. Read again.',
          );
        }
        if (readGeneration === generation) {
          if (packet.complete) retained.save(key, packet);
          else retained.delete(key);
        }
        return packet;
      } catch (error) {
        if (readGeneration === generation) forget();
        throw error;
      }
    },
    async artifact(input: Arguments): Promise<ArtifactResult[]> {
      const connected = connection();
      const readGeneration = generation;
      const args = schemas.artifact_read.parse(input);
      const key = serializeSuccessEnvelope({ operation: 'artifact_read', args });
      const saved = retained.peek(key);
      const previous: ArtifactResult[] | undefined = saved ? JSON.parse(saved.text).data : undefined;
      try {
        if (previous) {
          const current = artifactResultSchema.parse(await call('artifact_read', { ...args, length: 0 }));
          connected();
          if (current.status === 'available' && artifactVersion(current) === artifactVersion(previous[0]!)) {
            if (readGeneration === generation) retained.touch(key, saved);
            return previous;
          }
          if (readGeneration === generation) retained.delete(key);
        }
        const pages: ArtifactResult[] = [];
        let offset = args.offset;
        let length = args.length;
        for (;;) {
          const page = artifactResultSchema.parse(await call('artifact_read', { ...args, offset, length }));
          connected();
          ensure(
            /^[a-f0-9]{64}$/.test(page.authorization_binding ?? ''),
            'INVALID_RESPONSE',
            'Artifact pages require a server authorization binding.',
          );
          pages.push(page);
          if (page.status !== 'available') return [page];
          const bytes = Buffer.from(page.range.data, 'base64');
          ensure(
            page.artifact_id === args.artifact_id &&
              /^[a-f0-9]{64}$/.test(page.sha256 ?? '') &&
              page.size_bytes !== null &&
              offset + bytes.length <= Math.max(offset, page.size_bytes) &&
              page.range.offset === offset &&
              page.range.requested_length === length &&
              bytes.toString('base64') === page.range.data &&
              bytes.length === page.range.returned_length &&
              bytes.length <= length &&
              hash(bytes) === page.range.sha256 &&
              artifactVersion(page) === artifactVersion(pages[0]!),
            'INVALID_RESPONSE',
            'Artifact identity, version, or retained bytes changed.',
          );
          if (page.range.unavailable_reason !== 'response_budget') {
            ensure(
              page.range.complete === (bytes.length === length) &&
                (page.range.complete ||
                  ['past_end', 'capture_limit'].includes(page.range.unavailable_reason ?? '')),
              'INVALID_RESPONSE',
              'Artifact range is incomplete.',
            );
            break;
          }
          ensure(
            bytes.length > 0 && bytes.length < length && page.range.next_offset === offset + bytes.length,
            'INVALID_RESPONSE',
            'Artifact pagination did not advance.',
          );
          offset += bytes.length;
          length -= bytes.length;
        }
        const bytes = Buffer.concat(pages.map((page) => Buffer.from(page.range.data, 'base64')));
        if (args.offset === 0 && bytes.length === pages[0]!.size_bytes)
          ensure(hash(bytes) === pages[0]!.sha256, 'INVALID_RESPONSE', 'Artifact capture hash changed.');
        if (readGeneration === generation) retained.save(key, pages);
        return pages;
      } catch (error) {
        if (readGeneration === generation) forget();
        throw error;
      }
    },
  };
}
