import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { closeSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  analyzeProfile,
  diagnoseProfile,
  readProfileManifest,
  type ProfileCallReport,
  type ProfileReport,
  type ProfileDiagnostics,
  type ProfileDiagnosticGroup,
} from './profile-report.js';
import { readOperations, type Operation } from './schemas.js';
import { workflowRevisionSha256 } from './workflow-identity.js';

const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
const buildSha = /^[0-9a-f]{7,64}$/;
const segmentName = /^events-\d{6,}\.jsonl$/;
const count = (n: unknown) => (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : 0);
const fields = [
  'requests',
  'matched',
  'failures',
  'retries',
  'repeated_context_reads',
  'followup_fetches',
  'request_tokens',
  'response_rpc_tokens',
  'canonical_result_tokens',
  'catalog_tokens',
  'discovery_tokens',
] as const;
type Metrics = Record<(typeof fields)[number], number>;
type Group = {
  method: string;
  operation: string | null;
  profile: string;
  build: string;
  transport: string;
  traffic: 'model' | 'maintenance' | 'unknown';
  metrics: Metrics;
  durations: number[];
};
type RunSummary = {
  complete: boolean;
  capture_complete: boolean;
  reasons: string[];
  totals: ProfileReport['totals'];
  missing_sequences: number;
  groups: Group[];
  revisions: Record<string, RevisionMeasures>;
};
type RevisionMeasures = {
  calls: number;
  model_calls: number;
  maintenance_calls: number;
  unknown_calls: number;
  request_tokens: number;
  canonical_result_tokens: number;
};
type Observation = { traffic: Group['traffic']; repeated: boolean; followup: boolean; revision?: string };
type Arguments = Record<string, unknown>;
type Context = {
  omitted?: unknown;
  context_ref?: unknown;
  ticket?: { id?: string; project_id?: string; requirements_revision?: number };
};
type Wire = {
  params?: { arguments?: Arguments; _meta?: Arguments };
  result?: {
    structuredContent?: { ok?: boolean; data?: Context & { context?: Context } };
    content?: { type: string; text: string }[];
  };
};
type Reference = { tool: string; args: Arguments };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function addRevision(revisions: Record<string, RevisionMeasures>, id: string, row: RevisionMeasures) {
  const totals = revisions[id];
  if (!totals) {
    revisions[id] = { ...row };
    return;
  }
  for (const field of Object.keys(totals) as (keyof RevisionMeasures)[]) totals[field] += row[field];
}

function groupKey(row: Group) {
  return JSON.stringify([row.build, row.transport, row.profile, row.traffic, row.method, row.operation]);
}
function mergeGroup(groups: Map<string, Group>, row: Group) {
  const key = groupKey(row);
  const current = groups.get(key);
  if (!current) {
    groups.set(key, { ...row, metrics: { ...row.metrics }, durations: [...row.durations] });
    return;
  }
  for (const field of fields) current.metrics[field] += row.metrics[field];
  for (const duration of row.durations) current.durations.push(duration);
}

export function timingPercentiles(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.ceil(sorted.length * p) - 1] ?? null;
  return { samples: sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99) };
}

async function summarizeRun(directory: string, build: string): Promise<RunSummary> {
  const seen = new Map<number, Set<string>>();
  const outstanding = new Map<number, Reference[]>();
  const observations = new Map<number, Observation>();
  const calls: { call: ProfileCallReport; request: Wire; response?: Wire }[] = [];
  const report = await analyzeProfile(directory, {
    observe: (call, request, response) => {
      calls.push({ call, request: request as Wire, response: response as Wire | undefined });
    },
  });
  const events = calls.flatMap((entry) => [
    { seq: entry.call.request_sequence, entry, reply: false },
    ...(entry.call.response_sequence === null
      ? []
      : [{ seq: entry.call.response_sequence, entry, reply: true }]),
  ]);
  const candidates = new Map<number, Reference>();
  for (const {
    entry: { call, request, response },
    reply,
  } of events.sort((a, b) => a.seq - b.seq)) {
    const marker = request?.params?._meta?.['ticketing/traffic-class'];
    const traffic = marker === 'model' || marker === 'maintenance' ? marker : 'unknown';
    if (!reply) observations.set(call.index, { traffic, repeated: false, followup: false });
    if (call.origin !== 'incoming' || call.method !== 'tools/call' || !call.operation) continue;
    const result = observations.get(call.index)!;
    const refs = outstanding.get(call.connection) ?? [];
    const fingerprints = seen.get(call.connection) ?? new Set<string>();
    if (!reply) {
      if (!readOperations.has(call.operation as Operation)) seen.delete(call.connection);
      const args = request.params?.arguments;
      const reference = refs.find(
        (ref) =>
          args &&
          ref.tool === call.operation &&
          Object.entries(ref.args).every(([key, value]) => Object.hasOwn(args, key) && args[key] === value),
      );
      if (reference) candidates.set(call.index, reference);
      result.repeated =
        call.operation === 'ticket_context' && fingerprints.has(call.request_fingerprint_sha256);
      continue;
    }
    const succeeded = !call.tool_error && !call.protocol_error && call.response_send_status !== 'failed';
    if (call.response_send_status === 'failed') {
      result.repeated = false;
      continue;
    }
    const reference = candidates.get(call.index);
    const index = reference ? refs.indexOf(reference) : -1;
    if (succeeded && index >= 0) {
      result.followup = true;
      refs.splice(index, 1);
    }
    const content = response?.result?.content;
    const text = Array.isArray(content) ? content.find((item) => item?.type === 'text')?.text : undefined;
    let envelope = response?.result?.structuredContent;
    if (!envelope && typeof text === 'string') {
      try {
        envelope = JSON.parse(text);
      } catch {
        /* Historical result without a parseable envelope. */
      }
    }
    if (call.operation === 'ticket_context' && succeeded && envelope?.ok) {
      fingerprints.add(call.request_fingerprint_sha256);
      seen.set(call.connection, fingerprints);
    }
    const context = envelope?.data?.context ?? envelope?.data;
    const ticket = context?.ticket ?? envelope?.data?.ticket;
    if (
      succeeded &&
      envelope?.ok &&
      typeof ticket?.id === 'string' &&
      uuid.test(ticket.id) &&
      typeof ticket.project_id === 'string' &&
      uuid.test(ticket.project_id) &&
      count(ticket.requirements_revision)
    ) {
      result.revision = workflowRevisionSha256(ticket.project_id, ticket.id, ticket.requirements_revision!);
    }
    if (call.operation !== 'ticket_context' && call.operation !== 'work_claim') continue;
    const hints =
      context?.omitted ??
      (envelope as { error?: { details?: { retrieval?: unknown } } })?.error?.details?.retrieval;
    for (const hint of [...(Array.isArray(hints) ? hints : []), context?.context_ref]) {
      const tool = hint?.retrieve_with ?? hint?.tool;
      const args = hint?.arguments;
      if (
        readOperations.has(tool) &&
        args &&
        typeof args === 'object' &&
        !Array.isArray(args) &&
        Object.keys(args).length &&
        Object.values(args).every((v) => ['string', 'boolean', 'number'].includes(typeof v))
      ) {
        refs.push({ tool, args });
      }
    }
    outstanding.set(call.connection, refs);
  }
  const bySequence = new Map(report.messages.map((message) => [message.sequence, message]));
  const groups = new Map<string, Group>();
  const revisions: Record<string, RevisionMeasures> = {};
  for (const call of report.calls) {
    const { method, operation, profile, transport } = call;
    const observation = observations.get(call.index)!;
    const response = call.response_sequence === null ? undefined : bySequence.get(call.response_sequence);
    const requestTokens = bySequence.get(call.request_sequence)!.serialized_rpc.reference_tokens;
    const canonicalTokens = response?.canonical_text?.reference_tokens ?? 0;
    if (observation.revision)
      addRevision(revisions, observation.revision, {
        calls: 1,
        model_calls: Number(observation.traffic === 'model'),
        maintenance_calls: Number(observation.traffic === 'maintenance'),
        unknown_calls: Number(observation.traffic === 'unknown'),
        request_tokens: requestTokens,
        canonical_result_tokens: canonicalTokens,
      });
    mergeGroup(groups, {
      method,
      operation,
      profile,
      transport,
      build,
      traffic: observation.traffic,
      metrics: {
        requests: 1,
        matched: Number(call.status === 'matched'),
        failures: Number(
          call.status !== 'matched' ||
            call.protocol_error ||
            call.tool_error ||
            ['failed', 'pending', 'ambiguous'].includes(call.response_send_status ?? ''),
        ),
        retries: Number(call.retry_of_request_sequence !== null),
        repeated_context_reads: Number(observation.repeated),
        followup_fetches: Number(observation.followup),
        request_tokens: requestTokens,
        response_rpc_tokens: response?.serialized_rpc.reference_tokens ?? 0,
        canonical_result_tokens: canonicalTokens,
        catalog_tokens: response?.input_catalog_projection?.reference_tokens ?? 0,
        discovery_tokens: response?.discovery_result?.reference_tokens ?? 0,
      },
      durations: call.response_snapshot_elapsed_ms === null ? [] : [call.response_snapshot_elapsed_ms],
    });
  }
  return {
    complete: report.complete,
    capture_complete: report.capture_complete,
    reasons: report.incomplete_reasons,
    totals: report.totals,
    missing_sequences: report.run.missing_sequences,
    groups: [...groups.values()],
    revisions,
  };
}

async function digestRun(directory: string, manifest: Buffer) {
  const digest = createHash('sha256').update(hash(manifest));
  const entries = await readdir(directory, { withFileTypes: true });
  for (const name of entries
    .filter((entry) => entry.isFile() && segmentName.test(entry.name))
    .map((entry) => entry.name)
    .sort()) {
    digest.update(name).update(hash(await readFile(join(directory, name))));
  }
  return digest.digest('hex');
}

export async function rollupProfiles(root: string, checkpoint: string) {
  const entries = await readdir(root, { withFileTypes: true });
  if (checkpoint !== ':memory:') {
    try {
      closeSync(openSync(checkpoint, 'wx', 0o600));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  const db = new DatabaseSync(checkpoint);
  const runs = {
    open: 0,
    error: 0,
    complete: 0,
    incomplete: 0,
    unreadable: 0,
    duplicate_copies: 0,
    conflicting_copies: 0,
    dropped_records: 0,
    evicted_records: 0,
    missing_sequences: 0,
  };
  const groups = new Map<string, Group>();
  const revisions: Record<string, RevisionMeasures> = {};
  const reasons: Record<string, number> = {};
  const totals = {
    requests: 0,
    responses: 0,
    incoming_rpc_tokens: 0,
    outgoing_rpc_tokens: 0,
    canonical_result_tokens: 0,
    catalog_tokens: 0,
    discovery_tokens: 0,
  };
  const pending = new Map<string, { directory: string; digest: string; counters: any; build: string }>();
  const conflicts = new Set<string>();
  const diagnostics = {
    runs: { scanned: 0, included: 0, excluded: 0, duplicate_copies: 0, conflicting_copies: 0 },
    reasons: {} as Record<string, number>,
    omissions: {} as Record<string, number>,
    totals: { verified_matched_sent_pairs: 0 },
    groups: [] as (ProfileDiagnosticGroup & { build: string })[],
  };
  const diagnosticRuns = new Map<
    string,
    { report: ProfileDiagnostics; build: string; copies: number; conflict: boolean }
  >();
  const rejectedDiagnosticIds = new Set<string>();
  try {
    db.exec(
      'PRAGMA busy_timeout = 5000; CREATE TABLE IF NOT EXISTS profile_runs_v3 (id TEXT PRIMARY KEY, digest TEXT NOT NULL, summary TEXT NOT NULL)',
    );
    const read = db.prepare('SELECT summary FROM profile_runs_v3 WHERE id = ? AND digest = ?');
    const store = db.prepare(
      'INSERT INTO profile_runs_v3 VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET digest = excluded.digest, summary = excluded.summary',
    );
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith('run-')) continue;
      const directory = join(root, entry.name);
      try {
        const manifest = await readProfileManifest(directory);
        const meta = JSON.parse(manifest.toString('utf8'));
        if (
          meta?.v !== 1 ||
          typeof meta.run_id !== 'string' ||
          !['open', 'closed', 'error'].includes(meta.status)
        )
          throw new Error('Invalid capture manifest.');
        if (meta.status === 'open' || meta.status === 'error') {
          runs[meta.status as 'open' | 'error']++;
          runs.dropped_records += count(meta.counters?.profile_records_dropped);
          runs.evicted_records += count(meta.counters?.profile_records_evicted);
          diagnostics.runs.scanned++;
          const report = await diagnoseProfile(directory);
          if (!report.included) {
            rejectedDiagnosticIds.add(hash(meta.run_id));
            diagnostics.runs.excluded++;
            for (const reason of report.reasons)
              diagnostics.reasons[reason] = (diagnostics.reasons[reason] ?? 0) + 1;
          } else {
            const previous = diagnosticRuns.get(report.run_id_sha256!);
            if (previous) {
              previous.copies++;
              previous.conflict ||= previous.report.snapshot_sha256 !== report.snapshot_sha256;
            } else
              diagnosticRuns.set(report.run_id_sha256!, {
                report,
                build: report.build,
                copies: 1,
                conflict: false,
              });
          }
          continue;
        }
        const id = hash(meta.run_id);
        const digest = await digestRun(directory, manifest);
        const previous = pending.get(id);
        if (previous) {
          if (previous.digest === digest) runs.duplicate_copies++;
          else {
            if (!conflicts.has(id)) runs.conflicting_copies++;
            conflicts.add(id);
          }
          continue;
        }
        const build = typeof meta.build === 'string' && buildSha.test(meta.build) ? meta.build : 'unknown';
        pending.set(id, { directory, digest, build, counters: meta.counters });
      } catch {
        runs.unreadable++;
      }
    }
    for (const [id, item] of pending) {
      if (conflicts.has(id)) continue;
      runs.dropped_records += count(item.counters?.profile_records_dropped);
      runs.evicted_records += count(item.counters?.profile_records_evicted);
      let summary: RunSummary;
      try {
        const saved = read.get(id, item.digest);
        if (saved) summary = JSON.parse(saved.summary as string) as RunSummary;
        else {
          summary = await summarizeRun(item.directory, item.build);
          const manifest = await readProfileManifest(item.directory);
          if (item.digest !== (await digestRun(item.directory, manifest)))
            throw new Error('Capture changed during scan.');
          store.run(id, item.digest, JSON.stringify(summary));
        }
      } catch {
        runs.unreadable++;
        continue;
      }
      // Capture completeness establishes intact events. A failed tool or unanswered call can still be real traffic.
      runs[summary.complete ? 'complete' : 'incomplete']++;
      runs.missing_sequences += summary.missing_sequences;
      for (const reason of summary.reasons) reasons[reason] = (reasons[reason] ?? 0) + 1;
      if (!summary.capture_complete) continue;
      const t = summary.totals;
      totals.requests += t.requests;
      totals.responses += t.responses;
      totals.incoming_rpc_tokens += t.incoming_serialized_rpc.reference_tokens;
      totals.outgoing_rpc_tokens += t.outgoing_serialized_rpc.reference_tokens;
      totals.canonical_result_tokens += t.canonical_text.reference_tokens;
      totals.catalog_tokens += t.input_catalog_projection.reference_tokens;
      totals.discovery_tokens += t.discovery_results.reference_tokens;
      for (const row of summary.groups) mergeGroup(groups, row);
      for (const [revision, row] of Object.entries(summary.revisions)) addRevision(revisions, revision, row);
    }
    const diagnosticGroups = new Map<string, ProfileDiagnosticGroup & { build: string }>();
    for (const { report, build, copies, conflict } of diagnosticRuns.values()) {
      if (conflict || rejectedDiagnosticIds.has(report.run_id_sha256!)) {
        diagnostics.runs.excluded += copies;
        diagnostics.runs.conflicting_copies++;
        diagnostics.reasons.conflicting_copies = (diagnostics.reasons.conflicting_copies ?? 0) + copies;
        continue;
      }
      diagnostics.runs.included++;
      diagnostics.runs.duplicate_copies += copies - 1;
      diagnostics.totals.verified_matched_sent_pairs += report.verified_matched_sent_pairs;
      for (const [reason, value] of Object.entries(report.omissions))
        diagnostics.omissions[reason] = (diagnostics.omissions[reason] ?? 0) + value;
      for (const row of report.groups) {
        const { verified_matched_sent_pairs: pairs, ...dimensions } = row;
        const key = JSON.stringify([build, dimensions]);
        const group = diagnosticGroups.get(key) ?? { build, ...dimensions, verified_matched_sent_pairs: 0 };
        group.verified_matched_sent_pairs += pairs;
        diagnosticGroups.set(key, group);
      }
    }
    diagnostics.reasons = Object.fromEntries(Object.entries(diagnostics.reasons).sort());
    diagnostics.omissions = Object.fromEntries(Object.entries(diagnostics.omissions).sort());
    diagnostics.groups = [...diagnosticGroups.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, row]) => row);
    return {
      v: 1,
      runs,
      reasons: Object.fromEntries(Object.entries(reasons).sort()),
      totals,
      diagnostics,
      revisions: Object.fromEntries(Object.entries(revisions).sort()),
      groups: [...groups.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, { metrics, durations, ...key }]) => ({
          ...key,
          ...metrics,
          response_snapshot_elapsed_ms: timingPercentiles(durations),
        })),
    };
  } finally {
    db.close();
  }
}
