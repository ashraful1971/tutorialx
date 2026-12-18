import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createLocalArtifactStaging,
  createSqlitePersistence,
  type SqlitePersistence,
} from '@tutorialx/adapters';
import type {
  ArtifactManifest,
  JobMutation,
  OperationContext,
  OperationRetryPolicy,
  WorkflowGraph,
} from '@tutorialx/contracts';
import {
  acceptStageArtifacts,
  createOperationExecutor,
  filterDispatchable,
  OperationFailure,
  ResumeRequired,
  reconcileInterruptedJob,
  resolveUncertainOutcome,
  reuseRetainedArtifacts,
  runProviderOperation,
} from '@tutorialx/core';
import { expect, it } from 'vitest';
import { fixtureAttempt, fixtureJob, fixtureMutation } from '../conformance/repository-suite.js';
import { digest, timestamp } from '../fixtures/contracts.js';

const afterExpiry = '2026-11-11T12:00:00Z';
const policy: OperationRetryPolicy = {
  maxAttempts: 3,
  baseDelayMs: 1000,
  maxDelayMs: 4000,
  deadlineAt: '2026-11-11T10:30:00Z',
};
const scopes = [
  { id: 'job_example', kind: 'job' as const, limitUsdMicros: 1000 },
  { id: 'batch_example', kind: 'batch' as const, limitUsdMicros: 400 },
];
async function* bytes(value: Uint8Array) {
  yield value;
}

async function prepare() {
  const root = await mkdtemp(join(tmpdir(), 'tutorialx-reconcile-'));
  const jobDirectory = join(root, 'job');
  await mkdir(jobDirectory);
  let now = timestamp;
  const options = {
    filename: join(root, 'state.sqlite'),
    workspaceId: 'workspace_example',
    now: () => now,
  };
  let store: SqlitePersistence = await createSqlitePersistence(options);
  await store.repository.initialize();
  const job = fixtureJob();
  await store.repository.create(job);
  const attempt = { ...fixtureAttempt(), stageId: 'produce', stageKind: 'produce' };
  const mutation = fixtureMutation(job);
  mutation.job.status.lifecycle = 'running';
  mutation.job.status.totalStages = 1;
  mutation.attempts = [attempt];
  await store.repository.commit(mutation);
  const context: OperationContext = {
    operationId: 'operation',
    attemptId: attempt.id,
    jobId: job.brief.id,
    outputDirectory: jobDirectory,
    deadlineAt: '2099-01-01T00:00:00Z',
    reservationId: null,
    signal: new AbortController().signal,
  };
  const staging = await createLocalArtifactStaging({
    jobDirectory,
    workspaceId: job.brief.workspaceId,
    jobId: job.brief.id,
    now: () => now,
  });
  const graph: WorkflowGraph = {
    schemaVersion: 1,
    stages: [
      {
        id: 'produce',
        kind: 'produce',
        phase: 'production',
        inputDigest: digest,
        dependencies: [],
        requiredArtifactIds: [],
        required: true,
      },
    ],
  };
  const lineage = {
    inputDigest: digest,
    inputDigests: [digest],
    settingsDigest: digest,
    templateDigest: null,
    provider: { id: 'fixture-media', version: '1' },
  };
  const manifest = (value: Uint8Array): ArtifactManifest => ({
    schemaVersion: 1,
    id: 'artifact',
    createdAt: timestamp,
    workspaceId: job.brief.workspaceId,
    jobId: job.brief.id,
    kind: 'json',
    mimeType: 'application/json',
    storage: { kind: 'local', path: 'provider/result.json' },
    digest: createHash('sha256').update(value).digest('hex'),
    sizeBytes: value.byteLength,
    media: null,
    provenance: {
      stageId: 'produce',
      attemptId: attempt.id,
      inputDigests: [digest],
      provider: lineage.provider,
      settingsDigest: digest,
      templateDigest: null,
    },
  });
  const runtime = {
    now: () => now,
    schedule: () => null,
    clear: () => undefined,
  };
  const run = <T>(
    operationKey: string,
    execute: (c: OperationContext) => Promise<{
      result: T;
      actualUsdMicros: number;
      providerRequestId: string | null;
    }>,
    extra: { repeatAuthorization?: { receiptId: string; authorizedBy: string } } = {},
  ) =>
    runProviderOperation<T>({
      repository: store.repository,
      operations: store.operations,
      executor: createOperationExecutor(store.operations, runtime),
      resolveScopes: () => scopes,
      jobId: job.brief.id,
      attemptId: attempt.id,
      fence: { workerId: 'worker', token: 1 },
      spec: {
        operationKey,
        providerId: 'paid_video',
        sideEffect: 'reconcilable',
        reservedUsdMicros: 100,
        retryPolicy: policy,
      },
      context: {
        outputDirectory: jobDirectory,
        deadlineAt: '2026-11-11T10:20:00Z',
        signal: context.signal,
      },
      execute,
      now: () => now,
      sleepUntil: async (iso) => {
        now = iso;
      },
      ...extra,
    });
  return {
    job,
    attempt,
    context,
    staging,
    graph,
    lineage,
    manifest,
    run,
    get store() {
      return store;
    },
    setNow(value: string) {
      now = value;
    },
    async reopen() {
      await store.repository.close();
      store = await createSqlitePersistence(options);
      await store.repository.initialize();
    },
    async mutate(change: (m: JobMutation) => void) {
      const m = fixtureMutation((await store.repository.read(job.brief.id))!);
      change(m);
      await store.repository.commit(m);
    },
    close: async () => {
      await store.repository.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}
async function fixture(run: (f: Awaited<ReturnType<typeof prepare>>) => Promise<void>) {
  const f = await prepare();
  try {
    await run(f);
  } finally {
    await f.close();
  }
}
const unknownTimeout = () => {
  throw new Error('socket timeout after request was sent');
};

it('timeout after paid submission stays reserved, is never silently repeated, and a risked repeat reserves separately', async () => {
  await fixture(async (f) => {
    const key = 'a'.repeat(64);
    let submissions = 0;
    const charged = async () => {
      submissions++;
      return unknownTimeout();
    };
    const first = await f.run(key, charged);
    expect(first.status).toBe('needs-reconciliation');
    expect(submissions).toBe(1);
    // Worker restart: a fresh process replays the same logical request.
    await f.reopen();
    const replay = await f.run(key, charged);
    expect(replay.status).toBe('needs-reconciliation');
    expect(submissions).toBe(1);
    if (replay.status !== 'needs-reconciliation') throw new Error('unreachable');
    expect(replay.actions).toContain('authorize-risked-repeat');
    // Job and batch scopes both carry the unresolved reservation.
    for (const scope of ['job_example', 'batch_example'])
      expect(await f.store.coordinator.usage(scope)).toEqual({
        reservedUsdMicros: 100,
        actualUsdMicros: 0,
      });
    // A wrong authorization does not permit the repeat.
    const denied = await f.run(key, charged, {
      repeatAuthorization: { receiptId: 'operation_other', authorizedBy: 'operator' },
    });
    expect(denied.status).toBe('needs-reconciliation');
    expect(submissions).toBe(1);
    const repeated = await f.run(
      key,
      async () => {
        submissions++;
        return { result: 'video', actualUsdMicros: 90, providerRequestId: 'paid-2' };
      },
      { repeatAuthorization: { receiptId: replay.receipt.id, authorizedBy: 'operator' } },
    );
    expect(repeated.status).toBe('succeeded');
    expect(submissions).toBe(2);
    // Old unknown charge stays reserved next to the new actual spend: no untracked duplicate.
    expect(await f.store.coordinator.usage('batch_example')).toEqual({
      reservedUsdMicros: 100,
      actualUsdMicros: 90,
    });
  });
});

it('records explicit observed outcomes, refuses unobserved/zero-invented resolutions, and then permits release', async () => {
  await fixture(async (f) => {
    const key = 'b'.repeat(64);
    const result = await f.run(key, unknownTimeout);
    if (result.status !== 'needs-reconciliation') throw new Error('expected uncertain');
    await expect(
      resolveUncertainOutcome({
        operations: f.store.operations,
        receiptId: result.receipt.id,
        expectedVersion: result.receipt.version,
        resolution: { kind: 'failed', actualUsdMicros: 0, observedBy: ' ', reason: 'x' },
      }),
    ).rejects.toThrow('who or what');
    const unchanged = await resolveUncertainOutcome({
      operations: f.store.operations,
      receiptId: result.receipt.id,
      expectedVersion: result.receipt.version,
      resolution: { kind: 'still-unknown' },
    });
    expect(unchanged.state).toBe('uncertain');
    // Expire the worker, then reconcile.
    f.setNow(afterExpiry);
    const blocked = await reconcileInterruptedJob({
      repository: f.store.repository,
      operations: f.store.operations,
      jobId: f.job.brief.id,
      apply: true,
      now: () => afterExpiry,
    });
    expect(blocked.attempts[0]).toMatchObject({ disposition: 'blocked' });
    expect(blocked.attempts[0]!.blockedBy[0]!.actions).toContain('record-observed-success');
    await resolveUncertainOutcome({
      operations: f.store.operations,
      receiptId: result.receipt.id,
      expectedVersion: result.receipt.version,
      resolution: {
        kind: 'failed',
        actualUsdMicros: 25,
        observedBy: 'operator',
        reason: 'dashboard',
      },
    });
    const done = await reconcileInterruptedJob({
      repository: f.store.repository,
      operations: f.store.operations,
      jobId: f.job.brief.id,
      apply: true,
      now: () => afterExpiry,
    });
    expect(done.attempts[0]).toMatchObject({ disposition: 'released' });
    expect(await f.store.coordinator.usage('job_example')).toEqual({
      reservedUsdMicros: 0,
      actualUsdMicros: 25,
    });
  });
});

it('retries only bounded transient failures with backoff and stops at the attempt limit', async () => {
  await fixture(async (f) => {
    let calls = 0;
    const rateLimited = async () => {
      calls++;
      throw new OperationFailure({
        diagnostic: {
          code: 'RATE_LIMIT',
          message: 'slow down',
          classification: 'transient',
          retryable: true,
        },
        actualUsdMicros: 0,
        retryAfterMs: 2500,
      });
    };
    const result = await f.run('c'.repeat(64), rateLimited);
    expect(result.status).toBe('failed');
    expect(calls).toBe(3);
    const receipts = (await f.store.operations.list('job_example', null, 100)).receipts;
    expect(receipts.map((r) => [r.sequence, r.state])).toEqual([
      [1, 'failed'],
      [2, 'failed'],
      [3, 'failed'],
    ]);
    expect(await f.store.coordinator.usage('batch_example')).toEqual({
      reservedUsdMicros: 0,
      actualUsdMicros: 0,
    });
    // A permanent failure is not retried.
    let permanent = 0;
    const result2 = await f.run('d'.repeat(64), async () => {
      permanent++;
      throw new OperationFailure({
        diagnostic: {
          code: 'BAD_INPUT',
          message: 'no',
          classification: 'permanent',
          retryable: false,
        },
        actualUsdMicros: 0,
      });
    });
    expect(result2.status).toBe('failed');
    expect(permanent).toBe(1);
  });
});

it('reconciles crash-before-commit orphans and expired-worker completion without accepting partial or conflicting output', async () => {
  await fixture(async (f) => {
    const content = Buffer.from('{"ready":true}');
    const staged = await f.staging.stage(f.manifest(content), bytes(content), f.context);
    // Crash: bytes are published but metadata was never committed.
    f.setNow(afterExpiry);
    await f.reopen();
    const report = await reconcileInterruptedJob({
      repository: f.store.repository,
      operations: f.store.operations,
      staging: f.staging,
      context: f.context,
      jobId: f.job.brief.id,
      apply: true,
      now: () => afterExpiry,
    });
    expect(report.attempts[0]).toMatchObject({ disposition: 'released' });
    expect(report.orphans).toEqual([
      { receiptId: staged.id, phase: expect.any(String), attemptId: f.attempt.id },
    ]);
    expect((await f.store.repository.artifacts('job_example', null, 10)).artifacts).toEqual([]);
    // Expired worker finishes late: acceptance is refused and nothing is committed.
    await expect(
      acceptStageArtifacts({
        repository: f.store.repository,
        staging: f.staging,
        graph: f.graph,
        expectedRevision: (await f.store.repository.read('job_example'))!.status.revision,
        receiptIds: [staged.id],
        lineage: f.lineage,
        availableArtifactIds: [],
        fence: { workerId: 'worker', token: 1 },
        context: f.context,
        now: () => afterExpiry,
      }),
    ).rejects.toThrow();
    expect((await f.store.repository.artifacts('job_example', null, 10)).artifacts).toEqual([]);
  });
});

it('reconciliation cancels never-submitted reservations with zero usage and leaves in-flight work blocked', async () => {
  await fixture(async (f) => {
    const key = 'e'.repeat(64);
    const receipt = {
      schemaVersion: 1 as const,
      id: 'operation_unsent',
      createdAt: timestamp,
      jobId: 'job_example',
      jobRevision: 2,
      attemptId: f.attempt.id,
      leaseToken: 1,
      operationKey: key,
      providerId: 'paid_video',
      sideEffect: 'reconcilable' as const,
      state: 'reserved' as const,
      sequence: 1,
      version: 1,
      reservationId: 'reservation_unsent',
      reservedUsdMicros: 60,
      actualUsdMicros: null,
      providerRequestId: null,
      diagnostic: null,
      retryPolicy: policy,
      nextAttemptAt: null,
      cancelRequestedAt: null,
      submittedAt: null,
      updatedAt: timestamp,
    };
    await f.store.operations.begin({ receipt, scopes, uncertainRetryAuthorized: false });
    expect((await f.store.coordinator.usage('job_example')).reservedUsdMicros).toBe(60);
    const dry = await reconcileInterruptedJob({
      repository: f.store.repository,
      operations: f.store.operations,
      jobId: 'job_example',
      apply: false,
      now: () => afterExpiry,
    });
    expect(dry.attempts[0]).toMatchObject({
      disposition: 'releasable',
      cancelledUnsubmitted: ['operation_unsent'],
    });
    expect((await f.store.operations.read('operation_unsent'))!.state).toBe('reserved');
    await reconcileInterruptedJob({
      repository: f.store.repository,
      operations: f.store.operations,
      jobId: 'job_example',
      apply: true,
      now: () => afterExpiry,
    });
    expect((await f.store.operations.read('operation_unsent'))!.state).toBe('cancelled');
    expect(await f.store.coordinator.usage('job_example')).toEqual({
      reservedUsdMicros: 0,
      actualUsdMicros: 0,
    });
  });
});

it('cancelled jobs dispatch nothing downstream and retained artifacts need explicit resume', async () => {
  await fixture(async (f) => {
    const content = Buffer.from('{"ready":true}');
    const staged = await f.staging.stage(f.manifest(content), bytes(content), f.context);
    await acceptStageArtifacts({
      repository: f.store.repository,
      staging: f.staging,
      graph: f.graph,
      expectedRevision: 2,
      receiptIds: [staged.id],
      lineage: f.lineage,
      availableArtifactIds: [],
      fence: { workerId: 'worker', token: 1 },
      context: f.context,
      now: () => timestamp,
    });
    await f.mutate((m) => {
      m.job.status.lifecycle = 'waiting';
      m.job.status.waitReason = 'input';
      m.dispatch = [
        {
          id: 'dispatch_render',
          jobId: 'job_example',
          stageId: 'render',
          expectedRevision: 4,
          capabilityRequirements: [],
          availableAt: timestamp,
        },
      ];
    });
    // Cancel before the queued render stage is dispatched.
    await f.mutate((m) => {
      m.job.status.lifecycle = 'cancelled';
      m.job.status.delivery = 'cancelled';
    });
    const pending = await f.store.repository.pendingDispatch(10);
    expect(pending).toHaveLength(1);
    const filtered = await filterDispatchable({
      repository: f.store.repository,
      requests: pending,
    });
    expect(filtered.dispatch).toEqual([]);
    expect(filtered.dropped).toEqual([{ id: 'dispatch_render', reason: 'job-not-runnable' }]);
    expect(await f.store.repository.pendingDispatch(10)).toEqual([]);
    // Provider work is refused for a cancelled job.
    let calls = 0;
    const refused = await f.run('f'.repeat(64), async () => {
      calls++;
      return { result: 1, actualUsdMicros: 0, providerRequestId: null };
    });
    expect(refused.status).toBe('blocked');
    expect(calls).toBe(0);
    // Retained bytes are not reusable while cancelled or without matching resume authorization.
    const revision = (await f.store.repository.read('job_example'))!.status.revision;
    await expect(
      reuseRetainedArtifacts({
        repository: f.store.repository,
        staging: f.staging,
        jobId: 'job_example',
        artifactIds: ['artifact'],
        resume: { expectedRevision: revision, authorizedBy: 'operator' },
        context: f.context,
      }),
    ).rejects.toBeInstanceOf(ResumeRequired);
    await f.mutate((m) => {
      m.job.status.lifecycle = 'queued';
      m.job.status.delivery = null;
    });
    const resumed = (await f.store.repository.read('job_example'))!.status.revision;
    await expect(
      reuseRetainedArtifacts({
        repository: f.store.repository,
        staging: f.staging,
        jobId: 'job_example',
        artifactIds: ['artifact'],
        resume: { expectedRevision: revision, authorizedBy: 'operator' },
        context: f.context,
      }),
    ).rejects.toBeInstanceOf(ResumeRequired);
    const reused = await reuseRetainedArtifacts({
      repository: f.store.repository,
      staging: f.staging,
      jobId: 'job_example',
      artifactIds: ['artifact'],
      resume: { expectedRevision: resumed, authorizedBy: 'operator' },
      context: f.context,
    });
    expect(reused.map((a) => a.id)).toEqual(['artifact']);
  });
});
