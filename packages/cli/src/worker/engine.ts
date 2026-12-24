import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import type { SqlitePersistence } from '@tutorialx/adapters';
import {
  type ArtifactManifest,
  canonicalJson,
  type DispatchRequest,
  type ExecutionEvent,
  type JobMutation,
  type JobRecord,
  type JobStatus,
  type JsonObject,
  type RepairPlan,
  type ResourceLease,
  type StageAttempt,
  type WorkspaceConfig,
} from '@tutorialx/contracts';
import { invalidateRepairAttempts } from '@tutorialx/core';
import { createActionService } from '../actions.js';
import { jobDirectory } from '../files.js';
import { defaultWorkerProviders } from '../providers.js';
import {
  fileDigest,
  PRODUCTION_STAGES,
  type ProducedFile,
  type StageDefinition,
  type StageEnvironment,
  StageFailure,
  type ToolPaths,
} from './production.js';
import {
  RepairRequested,
  StageWait,
  type SubmittedReview,
  type WorkerProviders,
} from './stage-kit.js';

export interface WorkerOptions {
  projectDirectory: string;
  workerId?: string;
  /** Resource lease for exclusive job driving; renewed by heartbeat while work runs. */
  leaseMs?: number;
  /** Fenced attempt lease; bounds how long one stage may run before it is considered lost. */
  stageLeaseMs?: number;
  now?(): string;
  log?(line: string): void;
  tools?: Partial<ToolPaths>;
  /** Replace individual provider factories (voice, alignment, capture), mainly for tests. */
  providers?: Partial<WorkerProviders>;
}

/** The identity under which the worker produces media. A reviewer may not share it. */
export const WORKER_ACTOR_ID = 'tutorialx_worker';

export interface WorkerSummary {
  handled: { jobId: string; request: string; outcome: string }[];
}

const REVISION_FREE_STAGES = new Set(['capture', 'speech']);
const REQUESTS = ['run', 'resume', 'retry', 'check', 'export'] as const;
type RequestKind = (typeof REQUESTS)[number];
type Outcome = 'finished' | 'waiting' | 'failed' | 'cancelled' | 'blocked' | 'busy' | 'skipped';

const sha = (value: unknown) =>
  createHash('sha256')
    .update(canonicalJson(value as JsonObject))
    .digest('hex');
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

/** Test and recovery drills kill the worker at a named point to prove restart safety. */
function faultPoint(name: string) {
  if (process.env.TUTORIALX_WORKER_FAULT === name) process.kill(process.pid, 'SIGKILL');
}

/** Windows can start neither a script file nor npx's .cmd shim directly, so both run through Node. */
function hyperframesCommand(custom: string | undefined): ToolPaths['hyperframes'] {
  if (custom)
    return /\.[cm]?js$/i.test(custom)
      ? { executable: process.execPath, prefixArgs: [custom] }
      : { executable: custom, prefixArgs: [] };
  const packageArgs = ['--yes', 'hyperframes@0.9.70'];
  const npx = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js');
  return process.platform === 'win32' && existsSync(npx)
    ? { executable: process.execPath, prefixArgs: [npx, ...packageArgs] }
    : { executable: 'npx', prefixArgs: packageArgs };
}

function defaultTools(overrides: Partial<ToolPaths> | undefined): ToolPaths {
  return {
    ffmpeg: overrides?.ffmpeg ?? process.env.TUTORIALX_FFMPEG ?? 'ffmpeg',
    ffprobe: overrides?.ffprobe ?? process.env.TUTORIALX_FFPROBE ?? 'ffprobe',
    hyperframes: overrides?.hyperframes ?? hyperframesCommand(process.env.TUTORIALX_HYPERFRAMES),
  };
}

export async function runWorker(
  options: WorkerOptions,
  mode: 'once' | 'watch',
  signal: AbortSignal = new AbortController().signal,
): Promise<WorkerSummary> {
  const now = options.now ?? (() => new Date().toISOString());
  const log = options.log ?? (() => undefined);
  const workerId = options.workerId ?? `worker_${process.pid}_${randomUUID().slice(0, 8)}`;
  const leaseMs = options.leaseMs ?? 15_000;
  const stageLeaseMs = options.stageLeaseMs ?? 2 * 3600_000;
  const tools = defaultTools(options.tools);
  const service = createActionService({
    projectDirectory: options.projectDirectory,
    now,
    authority: { actorId: WORKER_ACTOR_ID, actions: ['*'], roles: [], principalRole: 'worker' },
  });
  const { workspace, persistence } = await service.worker.open();
  const repository = persistence.repository;
  const summary: WorkerSummary = { handled: [] };

  const event = (
    record: JobRecord,
    attemptId: string | null,
    data: JsonObject,
    level: ExecutionEvent['level'] = 'info',
  ): ExecutionEvent => ({
    schemaVersion: 1,
    id: `event_${randomUUID().replaceAll('-', '')}`,
    createdAt: now(),
    workspaceId: record.brief.workspaceId,
    jobId: record.brief.id,
    attemptId,
    cursor: 1,
    requestId: 'worker_request',
    traceId: 'worker_trace',
    kind: 'worker',
    level,
    data,
  });

  interface Change {
    status?: Partial<JobStatus>;
    attempts?: StageAttempt[];
    artifacts?: ArtifactManifest[];
    events?: ExecutionEvent[];
    fence?: JobMutation['fence'];
  }
  /** Re-reads and rebuilds on revision races so operator mutations never lose to worker writes. */
  async function commit(jobId: string, build: (record: JobRecord) => Change): Promise<JobRecord> {
    let last: unknown;
    for (let tries = 0; tries < 8; tries++) {
      const record = await repository.read(jobId);
      if (!record) throw new Error('JOB_MISSING');
      const change = build(record);
      const status: JobStatus = {
        ...record.status,
        ...change.status,
        revision: record.status.revision + 1,
      };
      try {
        await repository.commit({
          jobId,
          expectedRevision: record.status.revision,
          job: { brief: record.brief, status },
          fence: change.fence ?? null,
          attempts: change.attempts ?? [],
          artifacts: change.artifacts ?? [],
          plans: [],
          approvals: [],
          operations: [],
          events: change.events ?? [],
          dispatch: [],
        });
        return { brief: record.brief, status };
      } catch (error) {
        last = error;
        if (
          !(
            error &&
            typeof error === 'object' &&
            'code' in error &&
            error.code === 'REVISION_CONFLICT'
          )
        )
          throw error;
        await sleep(25 * (tries + 1));
      }
    }
    throw last;
  }

  /** Attempts left running by a dead worker are released; they are only reusable as failed history. */
  async function reconcile(): Promise<void> {
    let cursor: string | null = null;
    do {
      const page = await repository.list(cursor, 100);
      for (const record of page.jobs) {
        const attempts = await repository.attempts(record.brief.id);
        const running = attempts.filter((attempt) => attempt.status === 'running');
        if (!running.length) continue;
        const lease = await persistence.coordinator.acquireResource(
          `drive_${record.brief.id}`,
          workerId,
          new Date(Date.parse(now()) + leaseMs).toISOString(),
        );
        if (!lease) continue; // a live worker still owns this job
        try {
          await commit(record.brief.id, (current) => ({
            status: {},
            attempts: running.map((attempt) => ({
              ...attempt,
              status: 'failed' as const,
              finishedAt: now(),
              diagnostic: {
                code: 'WORKER_INTERRUPTED',
                message:
                  'The worker stopped before this attempt finished; its partial output was discarded.',
                classification: 'transient' as const,
                retryable: true,
              },
            })),
            events: [
              event(
                current,
                null,
                { kind: 'attempts-recovered', attemptIds: running.map((attempt) => attempt.id) },
                'warning',
              ),
            ],
          }));
          log(`recovered ${running.length} interrupted attempt(s) for ${record.brief.id}`);
        } finally {
          await persistence.coordinator.releaseResource(lease).catch(() => undefined);
        }
      }
      cursor = page.nextCursor;
    } while (cursor);
  }

  async function drive(dispatch: DispatchRequest, kind: RequestKind): Promise<Outcome> {
    const jobId = dispatch.jobId;
    let record = await repository.read(jobId);
    if (!record) return 'skipped';
    if (['cancelled', 'paused'].includes(record.status.lifecycle)) return 'skipped';
    if (kind === 'run' && record.status.lifecycle === 'finished') return 'skipped';
    const lease = await persistence.coordinator.acquireResource(
      `drive_${jobId}`,
      workerId,
      new Date(Date.parse(now()) + leaseMs).toISOString(),
    );
    if (!lease) return 'busy';
    const control = new AbortController();
    let currentLease: ResourceLease = lease;
    let stopReason: 'cancelled' | 'lease-lost' | null = null;
    const abortFrom = signal;
    const onOuter = () => control.abort(new Error('WORKER_STOPPED'));
    abortFrom.addEventListener('abort', onOuter, { once: true });
    const heartbeat = setInterval(
      async () => {
        try {
          currentLease = await persistence.coordinator.renewResource(
            currentLease,
            new Date(Date.parse(now()) + leaseMs).toISOString(),
          );
          const latest = await repository.read(jobId);
          if (latest && ['cancelled', 'paused'].includes(latest.status.lifecycle)) {
            stopReason = 'cancelled';
            control.abort(new Error('JOB_STOPPED'));
          }
        } catch {
          stopReason = 'lease-lost';
          control.abort(new Error('LEASE_LOST'));
        }
      },
      Math.max(250, Math.floor(leaseMs / 3)),
    );
    try {
      return await driveWithLease(record, dispatch, kind, control.signal, lease, () => stopReason);
    } finally {
      clearInterval(heartbeat);
      abortFrom.removeEventListener('abort', onOuter);
      await persistence.coordinator.releaseResource(currentLease).catch(() => undefined);
    }
  }

  async function driveWithLease(
    initial: JobRecord,
    dispatch: DispatchRequest,
    kind: RequestKind,
    abort: AbortSignal,
    lease: ResourceLease,
    stopReason: () => 'cancelled' | 'lease-lost' | null,
  ): Promise<Outcome> {
    const jobId = initial.brief.id;
    const plans = await repository.plans(jobId);
    const plan = plans.at(-1);
    const waitWith = async (
      waitReason: JobStatus['waitReason'],
      message: string,
    ): Promise<Outcome> => {
      await commit(jobId, (record) => ({
        status: { lifecycle: 'waiting', waitReason },
        events: [
          event(
            record,
            null,
            { kind: 'waiting', reason: waitReason ?? 'input', message },
            'warning',
          ),
        ],
      }));
      return 'blocked';
    };
    if (!plan) return waitWith('input', 'No plan has been submitted for this job.');
    const authorization = await service.worker.authorization(persistence, initial, plan);
    if (!authorization.authorized) return waitWith('approval', authorization.reason);
    const receipts = await persistence.operations.list(jobId, null, 100);
    if (receipts.receipts.some((receipt) => receipt.state === 'uncertain'))
      return waitWith(
        'uncertain-outcome',
        'Reconcile uncertain provider outcomes before resuming work.',
      );

    const settings = service.worker.effective(workspace, initial).settings;
    const settingsDigest = sha(settings);
    const sources = await persistence.research.sources(jobId);
    const directory = await jobDirectory(options.projectDirectory, workspace, jobId);
    const publish =
      kind === 'export' || (kind !== 'check' && settings.policy.mode === 'autonomous');
    const stages: StageDefinition[] = PRODUCTION_STAGES.filter(
      (stage) =>
        (stage.id !== 'deliver' || publish) &&
        (!stage.applies || stage.applies({ plan, settings })),
    );
    const providers: WorkerProviders = { ...defaultWorkerProviders(), ...options.providers };
    const artifactsOf = async (): Promise<ArtifactManifest[]> => {
      const all: ArtifactManifest[] = [];
      let cursor: string | null = null;
      do {
        const page: Awaited<ReturnType<typeof repository.artifacts>> = await repository.artifacts(
          jobId,
          cursor,
          100,
        );
        all.push(...page.artifacts);
        cursor = page.nextCursor ?? null;
      } while (cursor);
      return all;
    };
    const reviewsOf = async (): Promise<SubmittedReview[]> =>
      (await service.worker.events(persistence, jobId)).flatMap((item) => {
        const payload = item.data.payload as
          | { kind?: string; review?: unknown; findings?: unknown }
          | undefined;
        if (item.data.kind !== 'review' || payload?.kind !== 'review') return [];
        return [
          {
            actorId: String(item.data.actorId ?? ''),
            review: payload.review as SubmittedReview['review'],
            findings: (payload.findings ?? []) as SubmittedReview['findings'],
          },
        ];
      });
    const repairsSpent = async () =>
      (await service.worker.events(persistence, jobId)).filter(
        (item) => item.data.kind === 'repair-round',
      ).length;
    const services = {
      artifacts: artifactsOf,
      attempts: () => repository.attempts(jobId),
      reviews: reviewsOf,
      jobRevision: async () => (await repository.read(jobId))!.status.revision,
      repository,
      resources: persistence.coordinator,
      producerActorId: WORKER_ACTOR_ID,
    };
    await commit(jobId, (record) => ({
      status: {
        lifecycle: 'running',
        waitReason: null,
        delivery: null,
        totalStages: stages.length,
        completedStages: 0,
      },
      events: [
        event(record, null, {
          kind: 'drive-started',
          request: kind,
          workerId,
          fencingToken: lease.token,
          stages: stages.map((stage) => stage.id),
        }),
      ],
    }));
    log(`driving ${jobId} (${kind})`);

    const upstream: Record<string, JsonObject> = {};
    let completed = 0;
    let repairsUsed = await repairsSpent();
    restart: for (;;) {
      for (const stage of stages) {
        if (abort.aborted) return await stopped(jobId, stopReason());
        const attemptsNow = await repository.attempts(jobId);
        const environmentBase = (attemptId: string): StageEnvironment => ({
          workspaceId: workspace.id,
          providers,
          services,
          repairsUsed,
          jobId,
          jobDirectory: directory,
          projectDirectory: options.projectDirectory,
          plan,
          settings,
          settingsDigest,
          sources,
          signal: abort,
          attemptId,
          tools,
          now,
          upstream,
          publish,
        });
        let inputs: JsonObject;
        try {
          inputs = await stage.inputs(environmentBase('attempt_probe'));
        } catch (error) {
          return failJob(jobId, null, stage, error);
        }
        // Recordings and narration depend only on their own inputs, so a revision that changes the
        // visuals keeps them; every later stage is bound to the exact plan revision.
        const inputDigest = sha({
          stage: stage.id,
          ...(REVISION_FREE_STAGES.has(stage.id) ? {} : { plan: plan.revision }),
          inputs,
        });
        const reusable = attemptsNow
          .filter(
            (attempt) =>
              attempt.stageId === stage.id &&
              attempt.status === 'succeeded' &&
              attempt.inputDigest === inputDigest,
          )
          .at(-1);
        if (reusable) {
          const result = await readResult(directory, reusable.id);
          if (result) {
            upstream[stage.id] = result;
            completed++;
            await commit(jobId, (record) => ({
              status: { completedStages: completed },
              events: [
                event(record, reusable.id, {
                  kind: 'stage-reused',
                  stage: stage.id,
                  attemptId: reusable.id,
                }),
              ],
            }));
            continue;
          }
        }
        for (;;) {
          const prior = (await repository.attempts(jobId)).filter(
            (attempt) => attempt.stageId === stage.id,
          );
          const failures = prior.filter(
            (attempt) =>
              attempt.status === 'failed' &&
              attempt.inputDigest === inputDigest &&
              attempt.createdAt >= dispatch.availableAt,
          ).length;
          if (failures >= settings.policy.maxAttempts)
            return failJob(
              jobId,
              null,
              stage,
              new StageFailure(
                'ATTEMPTS_EXHAUSTED',
                `${stage.id} failed ${failures} times; request a retry after fixing the cause.`,
              ),
            );
          const attemptId = `attempt_${randomUUID().replaceAll('-', '')}`;
          const attempt: StageAttempt = {
            schemaVersion: 1,
            id: attemptId,
            createdAt: now(),
            jobId,
            jobRevision: (await repository.read(jobId))!.status.revision,
            stageId: stage.id,
            stageKind: stage.id,
            attempt: Math.max(0, ...prior.map((item) => item.attempt)) + 1,
            inputDigest,
            status: 'running',
            lease: {
              workerId,
              token: lease.token,
              expiresAt: new Date(Date.parse(now()) + stageLeaseMs).toISOString(),
            },
            waitReason: null,
            startedAt: now(),
            finishedAt: null,
            outputArtifactIds: [],
            diagnostic: null,
          };
          await commit(jobId, (record) => ({
            attempts: [attempt],
            events: [
              event(record, attemptId, {
                kind: 'stage-started',
                stage: stage.id,
                attempt: attempt.attempt,
              }),
            ],
          }));
          faultPoint(`${stage.id}:running`);
          try {
            const product = await stage.run(environmentBase(attemptId));
            if (abort.aborted) throw abort.reason ?? new Error('ABORTED');
            faultPoint(`${stage.id}:before-accept`);
            const artifacts = await manifests(
              workspace,
              directory,
              jobId,
              attempt,
              settingsDigest,
              [...product.files, ...(await resultFile(directory, attemptId, product.result))],
            );
            const accepted: StageAttempt = {
              ...attempt,
              status: 'succeeded',
              finishedAt: now(),
              outputArtifactIds: artifacts.map((artifact) => artifact.id),
            };
            completed++;
            await commit(jobId, (record) => ({
              status: { completedStages: completed },
              attempts: [accepted],
              artifacts,
              fence: { attemptId, token: lease.token },
              events: [
                event(record, attemptId, {
                  kind: 'stage-succeeded',
                  stage: stage.id,
                  artifacts: artifacts.length,
                }),
              ],
            }));
            faultPoint(`${stage.id}:after-accept`);
            upstream[stage.id] = product.result;
            break;
          } catch (error) {
            if (error instanceof StageWait) {
              await commit(jobId, (record) => ({
                status: {
                  lifecycle: 'waiting',
                  waitReason: error.reason,
                  delivery: 'needs-attention',
                  completedStages: completed,
                  totalStages: stages.length,
                },
                attempts: [
                  {
                    ...attempt,
                    status: 'waiting',
                    waitReason: error.reason,
                    lease: null,
                    finishedAt: now(),
                  },
                ],
                events: [
                  event(
                    record,
                    attemptId,
                    {
                      kind: 'waiting-for-input',
                      stage: stage.id,
                      message: error.message.slice(0, 1500),
                    },
                    'warning',
                  ),
                ],
              }));
              log(`waiting ${jobId} at ${stage.id}: ${error.message.slice(0, 200)}`);
              return 'waiting';
            }
            if (error instanceof RepairRequested) {
              const plan = error.plan as unknown as RepairPlan;
              const invalidated = invalidateRepairAttempts({
                plan,
                attempts: await repository.attempts(jobId),
                now: now(),
              });
              repairsUsed += 1;
              await commit(jobId, (record) => ({
                attempts: invalidated,
                events: [
                  event(
                    record,
                    attemptId,
                    {
                      kind: 'repair-round',
                      round: repairsUsed,
                      rerunStageIds: [...error.rerunStageIds],
                      plan: error.plan,
                    },
                    'warning',
                  ),
                ],
              }));
              log(
                `repair round ${repairsUsed} for ${jobId}: rerun ${error.rerunStageIds.join(', ')}`,
              );
              for (const key of Object.keys(upstream)) delete upstream[key];
              completed = 0;
              continue restart;
            }
            const reason = stopReason();
            if (abort.aborted || reason) {
              await commit(jobId, (record) => ({
                attempts: [{ ...attempt, status: 'cancelled', finishedAt: now() }],
                events: [
                  event(
                    record,
                    attemptId,
                    { kind: 'stage-cancelled', stage: stage.id, reason: reason ?? 'stopped' },
                    'warning',
                  ),
                ],
              })).catch(() => undefined);
              return await stopped(jobId, reason);
            }
            const failure =
              error instanceof StageFailure
                ? error
                : new StageFailure(
                    'STAGE_FAILED',
                    error instanceof Error ? error.message.slice(0, 1500) : 'Stage failed.',
                    'transient',
                  );
            const retryable = failure.classification === 'transient';
            await commit(jobId, (record) => ({
              attempts: [
                {
                  ...attempt,
                  status: 'failed',
                  finishedAt: now(),
                  diagnostic: {
                    code: failure.code,
                    message: failure.message.slice(0, 3900),
                    classification: failure.classification,
                    retryable,
                  },
                },
              ],
              events: [
                event(
                  record,
                  attemptId,
                  {
                    kind: 'stage-failed',
                    stage: stage.id,
                    code: failure.code,
                    message: failure.message.slice(0, 1500),
                  },
                  'error',
                ),
              ],
            }));
            if (!retryable) return failJob(jobId, attemptId, stage, failure, true);
            await sleep(500);
          }
        }
      }
      break;
    }
    const done = publish;
    await commit(jobId, (record) => ({
      status: done
        ? {
            lifecycle: 'finished',
            waitReason: null,
            delivery: 'ready',
            completedStages: completed,
            totalStages: stages.length,
          }
        : {
            lifecycle: 'waiting',
            waitReason: 'approval',
            delivery: 'needs-attention',
            completedStages: completed,
            totalStages: stages.length,
          },
      events: [
        event(record, null, {
          kind: done ? 'delivery-ready' : 'checked-awaiting-export',
          request: kind,
        }),
      ],
    }));
    return done ? 'finished' : 'waiting';
  }

  async function stopped(
    jobId: string,
    reason: 'cancelled' | 'lease-lost' | null,
  ): Promise<Outcome> {
    if (reason === 'lease-lost') return 'busy';
    const record = await repository.read(jobId);
    return record && ['cancelled', 'paused'].includes(record.status.lifecycle)
      ? 'cancelled'
      : 'busy';
  }

  async function failJob(
    jobId: string,
    attemptId: string | null,
    stage: StageDefinition,
    error: unknown,
    alreadyRecorded = false,
  ): Promise<Outcome> {
    const failure =
      error instanceof StageFailure
        ? error
        : new StageFailure(
            'STAGE_FAILED',
            error instanceof Error ? error.message : 'Stage failed.',
          );
    await commit(jobId, (record) => ({
      status: { lifecycle: 'failed', waitReason: null, delivery: 'failed' },
      events: [
        event(
          record,
          attemptId,
          {
            kind: 'job-failed',
            stage: stage.id,
            code: failure.code,
            message: failure.message.slice(0, 1500),
            recorded: alreadyRecorded,
          },
          'error',
        ),
      ],
    }));
    log(`failed ${jobId} at ${stage.id}: ${failure.code}`);
    return 'failed';
  }

  async function pump(): Promise<Outcome[]> {
    const pending = await repository.pendingDispatch(20);
    const outcomes: Outcome[] = [];
    for (const item of pending) {
      const kind = REQUESTS.find((candidate) => item.stageId === `${candidate}_request`);
      if (!kind) {
        await repository.markDispatched(item.id);
        continue;
      }
      const outcome = await drive(item, kind);
      outcomes.push(outcome);
      if (outcome !== 'busy') {
        await repository.markDispatched(item.id);
        summary.handled.push({ jobId: item.jobId, request: kind, outcome });
      }
      if (signal.aborted) break;
    }
    return outcomes;
  }

  try {
    let busyWaits = 0;
    for (;;) {
      if (signal.aborted) break;
      await reconcile();
      const outcomes = await pump();
      const busy = outcomes.filter((outcome) => outcome === 'busy').length;
      if (mode === 'once') {
        if (busy === 0) {
          if (outcomes.length === 0 || (await repository.pendingDispatch(1)).length === 0) break;
        } else if (++busyWaits > Math.ceil((leaseMs * 2) / 1000) + 2) break;
        await sleep(1000, signal);
      } else await sleep(outcomes.length ? 250 : 2000, signal);
    }
  } finally {
    await persistence.repository.close();
  }
  return summary;
}

async function readResult(directory: string, attemptId: string): Promise<JsonObject | null> {
  try {
    return JSON.parse(
      await readFile(join(directory, 'work', 'results', `${attemptId}.json`), 'utf8'),
    ) as JsonObject;
  } catch {
    return null;
  }
}

async function resultFile(
  directory: string,
  attemptId: string,
  result: JsonObject,
): Promise<ProducedFile[]> {
  const folder = join(directory, 'work', 'results');
  await mkdir(folder, { recursive: true });
  const path = join(folder, `${attemptId}.json`);
  await writeFile(path, JSON.stringify(result));
  return [
    { id: `result_${attemptId}`, path, kind: 'json', mimeType: 'application/json', media: null },
  ];
}

async function manifests(
  workspace: WorkspaceConfig,
  directory: string,
  jobId: string,
  attempt: StageAttempt,
  settingsDigest: string,
  files: ProducedFile[],
): Promise<ArtifactManifest[]> {
  const result: ArtifactManifest[] = [];
  for (const file of files) {
    const path = relative(directory, file.path).split(sep).join('/');
    result.push({
      schemaVersion: 1,
      id: file.id,
      createdAt: new Date().toISOString(),
      workspaceId: workspace.id,
      jobId,
      kind: file.kind,
      mimeType: file.mimeType,
      storage: { kind: 'local', path },
      digest: await fileDigest(file.path),
      sizeBytes: (await stat(file.path)).size,
      media: file.media,
      provenance: {
        stageId: attempt.stageId,
        attemptId: attempt.id,
        inputDigests: [attempt.inputDigest],
        provider: null,
        settingsDigest,
        templateDigest: null,
      },
    });
  }
  return result;
}

export type { SqlitePersistence };
