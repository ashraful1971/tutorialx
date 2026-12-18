// Headless remote worker used by the M4 integration gate. It runs as a separate OS process so the
// gate can kill it with SIGKILL. Configuration comes only from the environment.
import { createHash } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import {
  createAwsObjectStore,
  createBullmqDispatchQueue,
  createPostgresPersistence,
  createS3ArtifactStaging,
  createWorkerRuntime,
} from '@tutorialx/cloud';
import { acceptStageArtifacts, releaseInterruptedAttempt } from '@tutorialx/core';

const env = process.env;
const now = () => new Date().toISOString();
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const digest = 'a'.repeat(64);
const store = await createPostgresPersistence({
  connectionString: env.GATE_PG_URL,
  schema: env.GATE_SCHEMA,
  workspaceId: env.GATE_WORKSPACE,
  now,
});
await store.repository.initialize();
const queue = await createBullmqDispatchQueue({
  redisUrl: env.GATE_REDIS_URL,
  workspaceId: env.GATE_WORKSPACE,
  now,
  lockDurationMs: 2000,
  stalledIntervalMs: 1000,
});
const objects = await createAwsObjectStore({
  bucket: 'tutorialx',
  endpoint: env.GATE_S3_ENDPOINT,
  forcePathStyle: true,
  credentials: { accessKeyId: 'AKIAGATE', secretAccessKey: env.GATE_S3_SECRET },
});
const repo = store.repository;
const ctx = (job, attemptId) => ({
  operationId: `op_${attemptId}`,
  jobId: job,
  attemptId,
  outputDirectory: '/tmp',
  deadlineAt: new Date(Date.now() + 60_000).toISOString(),
  reservationId: null,
  signal: new AbortController().signal,
});
const graph = {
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
  provider: { id: 'gate-producer', version: '1' },
};
const mutation = (job, patch) => ({
  jobId: job.brief.id,
  expectedRevision: job.status.revision,
  job: { brief: job.brief, status: { ...job.status, revision: job.status.revision + 1, ...patch } },
  fence: null,
  attempts: [],
  artifacts: [],
  plans: [],
  approvals: [],
  operations: [],
  events: [],
  dispatch: [],
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function execute(request, { job, attempts }) {
  const jobId = request.jobId;
  const ordinal = attempts.length + 1;
  const attemptId = `attempt_${jobId}_${ordinal}`;
  const attempt = {
    schemaVersion: 1,
    id: attemptId,
    createdAt: now(),
    jobId,
    jobRevision: job.status.revision + 1,
    stageId: 'produce',
    stageKind: 'produce',
    attempt: ordinal,
    inputDigest: digest,
    status: 'running',
    lease: {
      workerId: env.GATE_WORKER_ID,
      token: ordinal,
      expiresAt: new Date(Date.now() + 4000).toISOString(),
    },
    waitReason: null,
    startedAt: now(),
    finishedAt: null,
    outputArtifactIds: [],
    diagnostic: null,
  };
  await repo.commit({
    ...mutation(job, { lifecycle: 'running', waitReason: null }),
    attempts: [attempt],
  });
  const claimed = await repo.read(jobId);
  if (jobId === env.GATE_CRASH_JOB && !existsSync(env.GATE_CRASH_MARKER)) {
    writeFileSync(env.GATE_CRASH_MARKER, 'crashed');
    process.kill(process.pid, 'SIGKILL'); // dies holding the lease, before producing anything
  }
  if (jobId === env.GATE_SLOW_JOB) await sleep(3500);
  if (jobId === env.GATE_FAIL_JOB) {
    const failed = {
      ...attempt,
      status: 'failed',
      lease: null,
      finishedAt: now(),
      diagnostic: {
        code: 'TOPIC_UNSUPPORTED',
        message: 'This topic cannot be produced.',
        classification: 'permanent',
        retryable: false,
      },
    };
    const current = await repo.read(jobId);
    await repo.commit({
      ...mutation(current, { lifecycle: 'failed', delivery: 'failed' }),
      attempts: [failed],
    });
    return;
  }
  const staging = createS3ArtifactStaging({
    store: objects,
    bucket: 'tutorialx',
    prefix: 'tx',
    workspaceId: env.GATE_WORKSPACE,
    jobId,
    now,
  });
  const bytes = Buffer.from(
    JSON.stringify({ package: 'upload', jobId, files: ['video.mp4 (fixture, not rendered)'] }),
  );
  const manifest = {
    schemaVersion: 1,
    id: `package_${jobId}`,
    createdAt: now(),
    workspaceId: env.GATE_WORKSPACE,
    jobId,
    kind: 'json',
    mimeType: 'application/json',
    storage: { kind: 'local', path: 'x/y' },
    digest: sha(bytes),
    sizeBytes: bytes.length,
    media: null,
    provenance: {
      stageId: 'produce',
      attemptId,
      inputDigests: [digest],
      provider: lineage.provider,
      settingsDigest: digest,
      templateDigest: null,
    },
  };
  const c = ctx(jobId, attemptId);
  const staged = await staging.stage(
    manifest,
    (async function* () {
      yield bytes;
    })(),
    c,
  );
  await acceptStageArtifacts({
    repository: repo,
    staging,
    graph,
    expectedRevision: claimed.status.revision,
    receiptIds: [staged.id],
    lineage,
    availableArtifactIds: [],
    fence: { workerId: env.GATE_WORKER_ID, token: ordinal },
    context: c,
    now,
  });
  const done = await repo.read(jobId);
  await repo.commit({
    ...mutation(done, { lifecycle: 'finished', delivery: 'ready', completedStages: 1 }),
  });
}

async function recoverStaleLeases(report) {
  for (const stale of report.staleLeases) {
    const job = await repo.read(stale.jobId);
    if (!job || job.status.lifecycle === 'cancelled') continue;
    try {
      const released = await releaseInterruptedAttempt({
        repository: repo,
        operations: store.operations,
        jobId: stale.jobId,
        attemptId: stale.attemptId,
        expectedRevision: job.status.revision,
        now,
      });
      await repo.commit({
        ...mutation(
          { brief: job.brief, status: released.status },
          { lifecycle: 'queued', waitReason: null },
        ),
        dispatch: [
          {
            id: `redispatch_${stale.attemptId}`,
            jobId: stale.jobId,
            stageId: stale.stageId,
            expectedRevision: released.status.revision + 1,
            capabilityRequirements: ['produce'],
            availableAt: now(),
          },
        ],
      });
    } catch {
      // Another reconciler or a state change won; the next pass re-evaluates.
    }
  }
}

const worker = createWorkerRuntime({
  repository: repo,
  queue,
  execute,
  context: () => ctx('worker', 'worker'),
  now,
  relayIntervalMs: 500,
  onReconcile: recoverStaleLeases,
});
worker.start();
console.log('worker-ready');
process.on('SIGTERM', async () => {
  await worker.stop();
  await queue.close();
  await repo.close();
  process.exit(0);
});
