#!/usr/bin/env node
import { access, lstat, mkdir, opendir, readFile, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { checkCodex, ReviewLaunchError, validateReviewModel } from './codex-review.mjs';
import { modelReview, openLedger, scanReviews } from './review-dispatch.mjs';

const releaseRuntime = fileURLToPath(new URL('../dist/runtime.js', import.meta.url));
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const intervalMs = 5_000;
const inside = (parent, path) => {
  const part = relative(parent, path);
  return part && part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part);
};
const problem = (code) => Object.assign(new Error(code), { code });
const issues = new Set([
  'TARGET_NOT_AUTHORIZED',
  'REVIEWER_MISMATCH',
  'WORKSPACE_UNAVAILABLE',
  'EVIDENCE_UNAVAILABLE',
  'PROJECT_NOT_INDEPENDENT',
  'REVIEWER_NOT_AUTHORIZED',
  'REVIEW_EVIDENCE_INCOMPLETE',
  'REVIEW_INTERRUPTED',
  'REVIEW_NATIVE_EXECUTION',
  'REVIEW_MANUAL_REQUIRED',
  'REVIEW_DISPATCH_ERROR',
  'REVIEW_FAILED',
  'RECORD_FAILED',
  'PROVIDER_UNAVAILABLE',
  'REVIEW_WATCHER_BUSY',
]);
const issueCode = (error) => (issues.has(error?.code) ? error.code : 'REVIEW_DISPATCH_ERROR');
const reviewIssue = (code) =>
  issues.has(code)
    ? code
    : ['ENOENT', 'EACCES', 'EPERM', 'EAGAIN', 'EBUSY', 'RATE_LIMITED'].includes(code)
      ? 'PROVIDER_UNAVAILABLE'
      : 'REVIEW_FAILED';
const closeApp = (app) => Promise.all([app.storage.close(), app.searchAdapter.close()]);

async function hostConfig(input, dependencies) {
  const config = {
    runtime: releaseRuntime,
    storageAdapter: 'postgres',
    projectModels: {},
    ...input,
    reviewTransport: 'codex-cli',
  };
  if (
    !config.projectModels ||
    typeof config.projectModels !== 'object' ||
    Array.isArray(config.projectModels)
  )
    throw new Error('projectModels must be keyed by project UUID.');
  const models = new Map();
  for (const [id, settings] of Object.entries(config.projectModels)) {
    if (
      !uuid.test(id) ||
      models.has(id.toLowerCase()) ||
      !settings ||
      Object.keys(settings).some((key) => !['reviewModel', 'reviewEffort'].includes(key))
    )
      throw new Error(
        'Each projectModels entry requires a unique project UUID and only reviewModel and reviewEffort.',
      );
    const { reviewModel, reviewEffort } = settings;
    validateReviewModel(reviewModel, reviewEffort);
    models.set(id.toLowerCase(), { reviewModel, reviewEffort });
  }
  config.projectModels = models;
  if (!['sqlite', 'postgres'].includes(config.storageAdapter))
    throw new Error('storageAdapter must be sqlite or postgres.');
  for (const key of ['runtime', 'ledger', ...(config.storageAdapter === 'sqlite' ? ['sqlite'] : [])]) {
    if (typeof config[key] !== 'string' || !isAbsolute(config[key]))
      throw new Error(`${key} must be an absolute operator-owned local path.`);
  }
  if (typeof config.codexPath !== 'string' || !isAbsolute(config.codexPath))
    throw new Error('codexPath must be an absolute operator-owned native executable.');
  config.codexPath = await realpath(config.codexPath);
  config.runtime = await realpath(config.runtime);
  if (!dependencies.createRuntime && config.runtime !== (await realpath(releaseRuntime)))
    throw new Error('Launch the host from the same immutable release as its runtime.');
  if (config.storageAdapter === 'sqlite') config.sqlite = await realpath(config.sqlite);
  else {
    delete config.sqlite;
    config.databaseUrl = process.env.DATABASE_URL?.trim();
    if (!config.databaseUrl)
      throw new Error('Set DATABASE_URL for the operator-selected PostgreSQL database.');
  }
  await mkdir(dirname(config.ledger), { recursive: true, mode: 0o700 });
  config.ledger = join(await realpath(dirname(config.ledger)), basename(config.ledger));
  const existingLedger = await realpath(config.ledger).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return config.ledger;
  });
  if (existingLedger !== config.ledger || config.ledger === config.sqlite)
    throw new Error('Use a separate operator-owned ledger file without a symlink.');
  if (!config.targets || typeof config.targets !== 'object' || Array.isArray(config.targets))
    throw new Error('Configure operator-approved targets.');
  config.targets = Object.fromEntries(
    await Promise.all(
      Object.entries(config.targets).map(async ([alias, target]) => {
        if (!/^[a-z][a-z0-9_-]{0,63}$/.test(alias)) throw new Error('Invalid target alias.');
        if (!target || typeof target.workspaceRoot !== 'string' || !isAbsolute(target.workspaceRoot))
          throw new Error('Each target requires an absolute operator-owned workspaceRoot.');
        if (typeof target.reviewerId !== 'string' || !uuid.test(target.reviewerId))
          throw new Error('Each target requires an assigned reviewerId UUID.');
        if (target.provisionWorkspaces !== undefined && typeof target.provisionWorkspaces !== 'boolean')
          throw new Error('provisionWorkspaces must be boolean.');
        const workspaceRoot = await realpath(target.workspaceRoot);
        if (!(await stat(workspaceRoot)).isDirectory()) throw new Error('workspaceRoot must be a directory.');
        for (const path of [
          config.runtime,
          config.codexPath,
          config.sqlite,
          config.ledger,
          dependencies.configPath,
        ].filter(Boolean)) {
          if (path === workspaceRoot || inside(workspaceRoot, path))
            throw new Error(
              'Keep host configuration, executables, ticket database and dispatcher ledger outside target workspaces.',
            );
        }
        return [
          alias,
          {
            workspaceRoot,
            reviewerId: target.reviewerId,
            provisionWorkspaces: target.provisionWorkspaces === true,
          },
        ];
      }),
    ),
  );
  await checkCodex(config, dependencies.invokeCodex);
  return config;
}

// Project keys reserve operator-provisioned directories; database values never supply a path.
async function authorizedTarget(
  storage,
  config,
  enrollment,
  { probe = false, provision = false, allowUnprovisioned = false } = {},
) {
  const target = Object.hasOwn(config.targets, enrollment.target)
    ? config.targets[enrollment.target]
    : undefined;
  if (!target) throw problem('TARGET_NOT_AUTHORIZED');
  if (enrollment.reviewer_id !== target.reviewerId) throw problem('REVIEWER_MISMATCH');
  const project = await storage.get('projects', enrollment.project_id);
  if (
    !project ||
    project.policy === 'self' ||
    (enrollment.authority === 'binding' && project.policy !== 'independent')
  )
    throw problem('PROJECT_NOT_INDEPENDENT');
  if (
    !['advisory', 'binding'].includes(enrollment.authority) ||
    enrollment.provider !== 'openai' ||
    enrollment.evidence_scope !== 'submission_and_project_evidence'
  )
    throw problem('TARGET_NOT_AUTHORIZED');
  if (!/^[A-Z][A-Z0-9]{1,11}$/.test(project.key)) throw problem('TARGET_NOT_AUTHORIZED');
  if (project.reviewer_actor_id !== target.reviewerId) throw problem('REVIEWER_MISMATCH');
  const [actor, members] = await Promise.all([
    storage.get('actors', target.reviewerId),
    storage.find('members', { where: { project_id: project.id, actor_id: target.reviewerId }, limit: 1 }),
  ]);
  if (actor?.kind !== 'agent' || !['admin', 'verifier'].includes(members[0]?.role))
    throw problem('REVIEWER_NOT_AUTHORIZED');
  if ((await realpath(target.workspaceRoot).catch(() => null)) !== target.workspaceRoot)
    throw problem('WORKSPACE_UNAVAILABLE');
  const workspace = join(target.workspaceRoot, project.key);
  if (allowUnprovisioned && target.provisionWorkspaces) {
    const absent = await lstat(workspace).then(
      () => false,
      (error) => error.code === 'ENOENT',
    );
    if (absent) {
      await access(target.workspaceRoot, constants.W_OK).catch(() => {
        throw problem('WORKSPACE_UNAVAILABLE');
      });
      return { workspace, evidenceRoot: join(workspace, '.review-evidence') };
    }
  }
  if (provision && target.provisionWorkspaces)
    await mkdir(workspace, { mode: 0o700 }).catch((error) => {
      if (error.code !== 'EEXIST') throw problem('WORKSPACE_UNAVAILABLE');
    });
  if ((await realpath(workspace).catch(() => null)) !== workspace || !(await stat(workspace)).isDirectory())
    throw problem('WORKSPACE_UNAVAILABLE');
  const evidenceRoot = join(workspace, '.review-evidence');
  if (provision && target.provisionWorkspaces)
    await mkdir(evidenceRoot, { mode: 0o700 }).catch((error) => {
      if (error.code !== 'EEXIST') throw problem('EVIDENCE_UNAVAILABLE');
    });
  if (
    (await realpath(evidenceRoot).catch(() => null)) !== evidenceRoot ||
    !(await stat(evidenceRoot)).isDirectory()
  )
    throw problem('EVIDENCE_UNAVAILABLE');
  const evidenceDirectory = await opendir(evidenceRoot).catch(() => {
    throw problem('EVIDENCE_UNAVAILABLE');
  });
  await evidenceDirectory.close();
  if (probe) return { workspace, evidenceRoot };
  const current = await storage.reviewDispatch(project.id);
  if (
    !current ||
    current.generation !== enrollment.generation ||
    current.target !== enrollment.target ||
    current.reviewer_id !== enrollment.reviewer_id
  )
    throw problem('REVIEW_DISPATCH_REVOKED');
  return { workspace, evidenceRoot };
}

/** The CLI and isolated integration tests share this entry point; only the provider needs replacing. */
export async function createReviewHost(input, dependencies = {}) {
  const config = await hostConfig(input, dependencies);
  const createRuntime =
    dependencies.createRuntime ?? (await import(pathToFileURL(config.runtime).href)).createRuntime;
  const environment = {
    STORAGE_ADAPTER: config.storageAdapter,
    SQLITE_PATH: config.sqlite,
    DATABASE_URL: config.databaseUrl,
    EMBEDDING_PROVIDER: 'none',
  };
  const catalog = createRuntime(environment);
  if (
    !catalog.storage.reviewDispatches ||
    !catalog.storage.reviewDispatch ||
    !catalog.storage.heartbeatReviewDispatch
  ) {
    await closeApp(catalog);
    throw new Error('The configured runtime does not support automatic review enrollment.');
  }
  try {
    await catalog.storage.reviewDispatches(1);
  } catch (error) {
    await closeApp(catalog);
    throw error;
  }
  let db;
  try {
    db = openLedger(config.ledger);
  } catch (error) {
    await closeApp(catalog);
    throw error;
  }
  const now = dependencies.now ?? Date.now;
  const instanceId = randomUUID();
  let publishedTargets = false;
  const targetObservation = (alias, state = 'online') => {
    const target = config.targets[alias];
    return {
      target: alias,
      reviewer_id: target.reviewerId,
      instance_id: instanceId,
      scope: createHash('sha256').update(JSON.stringify(target)).digest('hex'),
      provision_workspaces: target.provisionWorkspaces,
      state,
      observed_at: new Date(now()).toISOString(),
    };
  };
  const preflight = async () => {
    if (!catalog.storage.publishReviewTarget || !catalog.storage.recordReviewTargetCheck) return;
    for (const alias of Object.keys(config.targets))
      await catalog.storage.publishReviewTarget(targetObservation(alias));
    publishedTargets = true;
    for (let offset = 0; ; offset += 100) {
      const projects = await catalog.storage.find('projects', { limit: 100, offset });
      for (const project of projects) {
        const enrollment = await catalog.storage.reviewDispatch(project.id);
        for (const [alias, target] of Object.entries(config.targets)) {
          if (!enrollment && (project.reviewer_actor_id !== target.reviewerId || project.policy === 'self'))
            continue;
          if (enrollment && enrollment.target !== alias) continue;
          const proposed = enrollment ?? {
            project_id: project.id,
            reviewer_id: project.reviewer_actor_id,
            target: alias,
            authority: 'advisory',
            provider: 'openai',
            evidence_scope: 'submission_and_project_evidence',
          };
          let issue = null;
          try {
            await authorizedTarget(catalog.storage, config, proposed, {
              probe: !enrollment,
              provision: !!enrollment,
              allowUnprovisioned: !enrollment,
            });
          } catch (error) {
            if (error.code === 'REVIEW_DISPATCH_REVOKED') continue;
            issue = [
              'REVIEWER_MISMATCH',
              'REVIEWER_NOT_AUTHORIZED',
              'PROJECT_NOT_INDEPENDENT',
              'WORKSPACE_UNAVAILABLE',
              'EVIDENCE_UNAVAILABLE',
            ].includes(error.code)
              ? error.code
              : 'REVIEW_DISPATCH_ERROR';
          }
          const advertised = targetObservation(alias);
          await catalog.storage.recordReviewTargetCheck({
            project_id: project.id,
            target: alias,
            generation: enrollment?.generation ?? null,
            instance_id: instanceId,
            scope: advertised.scope,
            checked_at: new Date(now()).toISOString(),
            issue,
          });
        }
      }
      if (projects.length < 100) break;
    }
  };
  const observed = new Map();
  const operations = new Map();
  const observation = (enrollment, state = 'healthy', active, operationId) => ({
    project_id: enrollment.project_id,
    source: 'shared',
    instance_id: instanceId,
    reviewer_id: enrollment.reviewer_id,
    authority: enrollment.authority,
    generation: enrollment.generation,
    state,
    active,
    operation_id: operationId,
    observed_at: new Date(now()).toISOString(),
  });
  const report =
    dependencies.report ??
    ((event, data) => console.log(JSON.stringify({ time: new Date(now()).toISOString(), event, ...data })));
  let active = false;
  let closed = false;
  return {
    async preflight() {
      if (closed || active) throw new Error('The review host is closed or already scanning.');
      active = true;
      try {
        await preflight();
      } finally {
        active = false;
      }
    },
    async runOnce() {
      if (closed || active) throw new Error('The review host is closed or already scanning.');
      active = true;
      const states = [];
      let heartbeat;
      let pulse = Promise.resolve();
      const beat = (selected = states) => {
        pulse = pulse.then(async () => {
          for (const alias of Object.keys(config.targets)) {
            try {
              // A liveness pulse cannot take another host's target or refresh its path checks.
              await catalog.storage.heartbeatReviewTarget?.(targetObservation(alias));
            } catch {
              report('target_observation_failed', { code: 'REVIEW_DISPATCH_ERROR' });
            }
          }
          await Promise.all(
            selected.map(async (state) => {
              try {
                await catalog.storage.heartbeatReviewDispatch(
                  state.enrollment.project_id,
                  state.enrollment.generation,
                  new Date(now()).toISOString(),
                  state.issue,
                );
                await catalog.storage.observeReviewWatcher?.(observation(state.enrollment));
                observed.set(state.enrollment.project_id, state.enrollment);
              } catch {
                report('heartbeat_failed', {
                  project: state.enrollment.project_id,
                  code: 'REVIEW_DISPATCH_ERROR',
                });
              }
            }),
          );
        });
        return pulse;
      };
      try {
        await preflight();
        for (let cursor; ;) {
          const page = await catalog.storage.reviewDispatches(100, cursor);
          states.push(...page.map((enrollment) => ({ enrollment, issue: enrollment.issue })));
          if (page.length < 100) break;
          cursor = page.at(-1).project_id;
        }
        const current = new Map(
          states.map(({ enrollment }) => [enrollment.project_id, enrollment.generation]),
        );
        for (const [projectId, operation] of operations) {
          const retired = current.get(projectId) !== operation.generation;
          if (!retired && !operation.pending) continue;
          try {
            await catalog.storage.observeReviewWatcher?.(
              observation(operation.enrollment, retired ? 'offline' : 'healthy', false, operation.id),
            );
            operation.pending = false;
            if (retired) {
              operations.delete(projectId);
              if (observed.get(projectId)?.generation === operation.generation) observed.delete(projectId);
            }
          } catch {
            report('watcher_observation_failed', { project: projectId, code: 'REVIEW_DISPATCH_ERROR' });
          }
        }
        for (const [projectId, prior] of observed) {
          if (current.get(projectId) === prior.generation) continue;
          if (operations.has(projectId)) continue;
          try {
            await catalog.storage.observeReviewWatcher?.(observation(prior, 'offline', false));
            observed.delete(projectId);
          } catch {
            report('watcher_observation_failed', { project: projectId, code: 'REVIEW_DISPATCH_ERROR' });
          }
        }
        await beat();
        heartbeat = setInterval(() => beat(), intervalMs);
        for (const state of states) {
          const { enrollment } = state;
          let app;
          let observedIssue = null;
          try {
            const paths = await authorizedTarget(catalog.storage, config, enrollment);
            const authorize = async () => {
              const paths = await authorizedTarget(catalog.storage, config, enrollment);
              const watchers = (await catalog.storage.reviewWatchers?.(enrollment.project_id)) ?? [];
              if (
                watchers.some(
                  (row) =>
                    (row.active && row.instance_id !== instanceId) ||
                    (row.conflict_at && Date.parse(row.conflict_at) > now() - 60_000),
                )
              )
                throw problem('REVIEW_WATCHER_BUSY');
              return paths;
            };
            app = createRuntime({
              ...environment,
              BINDING_REVIEW_PROJECT_ID: enrollment.project_id,
              BINDING_REVIEW_GENERATION: enrollment.generation,
            });
            const reviewConfig = {
              ...config,
              ...config.projectModels.get(enrollment.project_id.toLowerCase()),
              ...paths,
              bindingReviews: enrollment.authority === 'binding',
            };
            await scanReviews({
              app,
              db,
              projectId: enrollment.project_id,
              reviewerId: enrollment.reviewer_id,
              enrollmentGeneration: enrollment.generation,
              watcherInstanceId: instanceId,
              bindingReviews: enrollment.authority === 'binding',
              async eligibleSubmission(submission) {
                if (!enrollment.after_event_seq) return true;
                const [event] = await catalog.storage.find('events', {
                  where: {
                    project_id: enrollment.project_id,
                    entity_id: submission.ticket_id,
                    type: 'ticket.submitted',
                    seq: { gt: enrollment.after_event_seq },
                  },
                  order: [{ field: 'seq', direction: 'desc' }],
                  limit: 1,
                });
                return event?.data.submission_id === submission.id;
              },
              authorize,
              reportPending: ({ code }) => {
                observedIssue ??= reviewIssue(code);
              },
              now,
              async review(request) {
                const operationId = randomUUID();
                const operation = {
                  generation: enrollment.generation,
                  enrollment,
                  id: operationId,
                  pending: false,
                };
                let admitted = false;
                try {
                  return await modelReview(
                    {
                      ...reviewConfig,
                      async beforeReviewSend() {
                        await authorize();
                        if (
                          !(await app.beginReviewProvider(
                            enrollment.reviewer_id,
                            observation(enrollment, 'healthy', undefined, operationId),
                          ))
                        )
                          throw new ReviewLaunchError({
                            message: 'Another observed review call is active.',
                            code: 'REVIEW_WATCHER_BUSY',
                          });
                        admitted = true;
                        operations.set(enrollment.project_id, operation);
                      },
                    },
                    request,
                    undefined,
                    dependencies.invokeCodex,
                  );
                } finally {
                  if (admitted) {
                    operation.pending = true;
                    try {
                      const current = await catalog.storage.reviewDispatch(enrollment.project_id);
                      await catalog.storage.observeReviewWatcher?.(
                        observation(
                          enrollment,
                          current?.generation === enrollment.generation ? 'healthy' : 'yielded',
                          false,
                          operationId,
                        ),
                      );
                      operation.pending = false;
                    } catch {
                      report('watcher_observation_failed', {
                        project: enrollment.project_id,
                        code: 'REVIEW_DISPATCH_ERROR',
                      });
                    }
                  }
                }
              },
              report(event, data) {
                const code =
                  event === 'review_failed'
                    ? reviewIssue(data.code)
                    : event === 'review_progress_unavailable'
                      ? 'REVIEW_DISPATCH_ERROR'
                      : event === 'record_failed'
                        ? 'RECORD_FAILED'
                        : undefined;
                observedIssue ??= code ?? null;
                report(event, {
                  project: enrollment.project_id,
                  ticket: data.ticket,
                  ...(code ? { code } : {}),
                  ...(event === 'review_failed'
                    ? {
                        failure_code: data.code,
                        attempt: data.attempt,
                        retry_at: data.retryAt,
                      }
                    : {}),
                });
              },
            });
          } catch (error) {
            if (error?.code !== 'REVIEW_DISPATCH_REVOKED') {
              observedIssue = issueCode(error);
              report('project_failed', { project: enrollment.project_id, code: observedIssue });
            }
          } finally {
            if (app)
              await closeApp(app).catch(() => {
                observedIssue ??= 'REVIEW_DISPATCH_ERROR';
                report('project_failed', { project: enrollment.project_id, code: observedIssue });
              });
            state.issue = observedIssue;
            await beat([state]);
          }
        }
        return { projects: states.length, issues: states.filter((state) => state.issue).length };
      } finally {
        clearInterval(heartbeat);
        await pulse;
        active = false;
      }
    },
    async close() {
      if (active) throw new Error('Wait for the active scan before closing the review host.');
      if (!closed) {
        closed = true;
        try {
          if (publishedTargets)
            for (const alias of Object.keys(config.targets)) {
              try {
                await catalog.storage.publishReviewTarget?.(targetObservation(alias, 'offline'));
              } catch {
                report('target_observation_failed', { code: 'REVIEW_DISPATCH_ERROR' });
              }
            }
          const closing = new Map(observed);
          for (const [projectId, operation] of operations) closing.set(projectId, operation.enrollment);
          for (const enrollment of closing.values()) {
            try {
              const operation = operations.get(enrollment.project_id);
              await catalog.storage.observeReviewWatcher?.(
                observation(
                  enrollment,
                  'offline',
                  false,
                  operation?.generation === enrollment.generation ? operation.id : undefined,
                ),
              );
            } catch {
              report('watcher_observation_failed', {
                project: enrollment.project_id,
                code: 'REVIEW_DISPATCH_ERROR',
              });
            }
          }
        } finally {
          try {
            db.close();
          } finally {
            await closeApp(catalog);
          }
        }
      }
    },
  };
}

export async function main(args = process.argv.slice(2), dependencies = {}) {
  const { values } = parseArgs({
    args,
    options: { config: { type: 'string' }, once: { type: 'boolean' }, check: { type: 'boolean' } },
  });
  if (!values.config) throw new Error('Pass --config with the operator-owned host JSON file.');
  const configPath = await realpath(values.config);
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  dependencies = { ...dependencies, configPath };
  if (values.check) {
    const host = await createReviewHost(config, dependencies);
    await host.close();
    console.log(JSON.stringify({ ready: true, transport: 'codex-cli', authority: 'per_project_consent' }));
    return;
  }
  const host = await createReviewHost(config, dependencies);
  const stop = new AbortController();
  const shutdown = () => stop.abort();
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  try {
    do {
      try {
        const result = await host.runOnce();
        if (values.once && result.issues) process.exitCode = 1;
      } catch {
        (dependencies.report ?? ((event, data) => console.log(JSON.stringify({ event, ...data }))))(
          'scan_failed',
          { code: 'REVIEW_DISPATCH_ERROR' },
        );
        if (values.once) process.exitCode = 1;
      }
      if (!values.once && !stop.signal.aborted)
        await delay(intervalMs, undefined, { signal: stop.signal }).catch((error) => {
          if (error.name !== 'AbortError') throw error;
        });
    } while (!values.once && !stop.signal.aborted);
  } finally {
    process.removeListener('SIGINT', shutdown);
    process.removeListener('SIGTERM', shutdown);
    await host.close();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(await realpath(process.argv[1]).catch(() => process.argv[1])).href
) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
