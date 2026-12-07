import { randomUUID } from 'node:crypto';
import type { Client } from '@modelcontextprotocol/client';
import { DomainError, type Claim } from './contracts.js';
import { resultSchemas } from './result-schemas.js';

export interface ClaimMaintenanceOptions {
  onStop?: (reason: DomainError) => void;
}

// Run beside model turns; stop as soon as submit, cancel, or release finishes.
export function startClaimMaintenance(client: Client, claim: Claim, options: ClaimMaintenanceOptions = {}) {
  let stopped = false;
  let expiresAt = Date.parse(claim.expires_at);
  let reclaimOperation = claim.work_kind === 'research' ? 'spike_claim' : 'work_claim';
  let cursor = 0;
  let heartbeat: Record<string, unknown> | undefined;
  let attempts = 0;
  let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let polling = false;
  const controller = new AbortController();
  const recovery = (reclaim = reclaimOperation) => ({
    project_id: claim.project_id,
    ticket_id: claim.ticket_id,
    steps: ['ticket_context', reclaim, 'compare_requirements', 'retry_with_new_claim_and_idempotency_key'],
  });
  const stop = (reason?: DomainError) => {
    if (stopped) return;
    stopped = true;
    clearTimeout(heartbeatTimer);
    clearTimeout(pollTimer);
    clearTimeout(deadlineTimer);
    controller.abort();
    if (reason) options.onStop?.(reason);
  };
  const expired = () =>
    stop(
      new DomainError(
        'CLAIM_EXPIRED',
        'Refresh ticket_context, reclaim, compare requirements, then retry a new mutation.',
        recovery(),
      ),
    );
  const live = () => {
    if (!stopped && expiresAt <= Date.now()) expired();
    return !stopped;
  };
  const deadline = () => {
    clearTimeout(deadlineTimer);
    deadlineTimer = setTimeout(expired, Math.max(0, expiresAt - Date.now()));
  };
  const failed = (envelope: any) => {
    if (envelope?.ok === true && envelope.data && typeof envelope.data === 'object') return false;
    if (envelope?.ok === false && envelope.error?.code === 'INTERNAL_ERROR') return true;
    const details = envelope?.error?.details;
    const reclaim = details?.recovery?.reclaim;
    stop(
      new DomainError(
        typeof envelope?.error?.code === 'string' ? envelope.error.code : 'INVALID_RESPONSE',
        typeof envelope?.error?.message === 'string'
          ? envelope.error.message
          : 'Malformed claim maintenance response.',
        {
          ...details,
          ...recovery(reclaim === 'spike_claim' || reclaim === 'work_claim' ? reclaim : undefined),
        },
      ),
    );
    return true;
  };
  const call = (name: string, args: Record<string, unknown>) =>
    client.callTool(
      { name, arguments: args },
      { signal: controller.signal, timeout: Math.max(1, Math.min(30_000, expiresAt - Date.now())) },
    );
  const poll = async () => {
    if (!live()) return;
    let delay = 120_000;
    try {
      const changed = await call('changes_since', { project_id: claim.project_id, cursor, limit: 100 });
      if (!live()) return;
      const envelope = changed.structuredContent as any;
      if (failed(envelope)) return;
      const next = envelope.data.next_cursor;
      if (
        !Number.isSafeInteger(next) ||
        next < cursor ||
        (envelope.data.has_more !== undefined && typeof envelope.data.has_more !== 'boolean') ||
        (envelope.data.has_more && next === cursor)
      ) {
        stop(
          new DomainError('INVALID_RESPONSE', 'Change cursor is malformed or did not advance.', recovery()),
        );
        return;
      }
      if (
        !Array.isArray(envelope.data.events) ||
        envelope.data.events.some(
          (event: any) => !event || typeof event.type !== 'string' || typeof event.entity_id !== 'string',
        )
      ) {
        stop(new DomainError('INVALID_RESPONSE', 'Malformed change events.', recovery()));
        return;
      }
      if (
        envelope.data.events.some(
          (event: any) =>
            event.entity_id === claim.ticket_id &&
            (event.type === 'work.released' ||
              event.type === 'ticket.submitted' ||
              event.type === 'ticket.invalidated' ||
              event.type === 'work.claimed' ||
              (event.type === 'ticket.transitioned' && ['done', 'cancelled'].includes(event.data?.to))),
        )
      ) {
        const current = await call('ticket_get', {
          project_id: claim.project_id,
          ticket_id: claim.ticket_id,
        });
        if (!live()) return;
        const state = current.structuredContent as any;
        if (failed(state)) return;
        if (
          !state.data.ticket ||
          typeof state.data.ticket.status !== 'string' ||
          (state.data.claim !== null && (!state.data.claim || typeof state.data.claim.expired !== 'boolean'))
        ) {
          stop(new DomainError('INVALID_RESPONSE', 'Malformed ownership response.', recovery()));
          return;
        }
        if (
          !state.data.claim ||
          state.data.claim.token !== claim.token ||
          state.data.claim.expired ||
          ['done', 'cancelled', 'in_review'].includes(state.data.ticket.status)
        )
          stop(
            new DomainError(
              'CLAIM_EXPIRED',
              'Claim ownership ended. Refresh ticket_context before continuing.',
              recovery(),
            ),
          );
      }
      cursor = next;
      // Yield after each page so a backlog cannot monopolize renewal.
      delay = envelope.data.has_more ? 0 : 120_000;
    } catch {
      // Keep the cursor until the page and its ownership check succeed.
    } finally {
      if (live()) pollTimer = setTimeout(poll, delay);
    }
  };
  const tick = async () => {
    if (!live()) return;
    try {
      heartbeat ??= {
        project_id: claim.project_id,
        ticket_id: claim.ticket_id,
        claim_token: claim.token,
        idempotency_key: randomUUID(),
      };
      attempts++;
      const result = await call('work_heartbeat', heartbeat);
      if (!live()) return;
      const acknowledged = result.structuredContent as any;
      if (failed(acknowledged)) return;
      const parsed = resultSchemas.work_heartbeat.safeParse(acknowledged.data);
      const renewed = parsed.success ? (parsed.data as Claim) : undefined;
      if (
        !renewed ||
        renewed.id !== claim.id ||
        renewed.project_id !== claim.project_id ||
        renewed.ticket_id !== claim.ticket_id ||
        renewed.actor_id !== claim.actor_id ||
        renewed.token !== claim.token ||
        !Number.isFinite(Date.parse(renewed.expires_at))
      ) {
        stop(
          new DomainError('INVALID_RESPONSE', 'Heartbeat identity or expiration is malformed.', recovery()),
        );
        return;
      }
      expiresAt = Date.parse(renewed.expires_at);
      if (renewed.work_kind === 'research') reclaimOperation = 'spike_claim';
      if (!live()) return;
      deadline();
      heartbeat = undefined;
      attempts = 0;
      if (!polling) {
        polling = true;
        void poll();
      }
    } catch {
      // Retry an ambiguous heartbeat with its original arguments and key.
    } finally {
      if (live()) {
        if (heartbeat && attempts >= 3)
          stop(
            new DomainError(
              'MAINTENANCE_RETRY_EXHAUSTED',
              'Heartbeat remains unacknowledged after three attempts. Refresh current ownership before continuing.',
              recovery(),
            ),
          );
        else
          heartbeatTimer = setTimeout(
            tick,
            heartbeat
              ? Math.min(1_000, (expiresAt - Date.now()) / 4)
              : Math.min(120_000, (expiresAt - Date.now()) / 2),
          );
      }
    }
  };
  if (!resultSchemas.work_heartbeat.safeParse(claim).success || !Number.isFinite(expiresAt))
    stop(new DomainError('INVALID_INPUT', 'Claim identity or expiration is malformed.', recovery()));
  else if (live()) {
    deadline();
    heartbeatTimer = setTimeout(tick, Math.min(120_000, (expiresAt - Date.now()) / 2));
  }
  return () => stop();
}
