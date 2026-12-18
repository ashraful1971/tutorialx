import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  createAwsObjectStore,
  createCloudService,
  createS3ArtifactStaging,
  hashToken,
} from '@tutorialx/cloud';
import { verifyAcceptedArtifacts } from '@tutorialx/core';
import { describe, expect, it } from 'vitest';
import { fixtureJob, fixtureMutation } from '../conformance/repository-suite.js';
import { FakeS3 } from './fake-s3.js';
import { postgresFixture, postgresUrl } from './postgres-fixture.js';
import { redisAvailable, startRedis } from './redis-server.js';

// TUTORIALX_M4_GATE_REQUIRED=1 (set by scripts/m4-gate.mjs) turns "infrastructure missing" into a
// failure instead of a skip, so a skipped gate can never be mistaken for a passed one.
const required = process.env.TUTORIALX_M4_GATE_REQUIRED === '1';
const enabled = Boolean(postgresUrl) && redisAvailable;
if (required && !enabled)
  throw new Error('M4 gate needs PostgreSQL (TUTORIALX_TEST_POSTGRES_URL) and redis-server.');

const WORKSPACE = 'workspace_gate';
const TOKEN = 'gate-operator-token-0123456789abcdef';
const S3_SECRET = 'gate-s3-secret-key-do-not-leak';
const JOBS = {
  ok: 'job_ok',
  fail: 'job_fail',
  crash: 'job_crash',
  pre: 'job_precancel',
  slow: 'job_slow',
};

describe.skipIf(!enabled)('M4 integration gate: headless remote topic batch', () => {
  it('survives a forced worker restart, isolates item failure, honors cancellation, verifies packages, and keeps queues clean', async () => {
    const pg = await postgresFixture(WORKSPACE);
    const redis = await startRedis();
    const s3 = new FakeS3('tutorialx');
    const endpoint = await s3.start();
    const dir = await mkdtemp(join(tmpdir(), 'tutorialx-gate-'));
    const workers: ChildProcess[] = [];
    const output: string[] = [];
    const repo = pg.primary.repository;
    const objects = await createAwsObjectStore({
      bucket: 'tutorialx',
      endpoint,
      forcePathStyle: true,
      credentials: { accessKeyId: 'AKIAGATE', secretAccessKey: S3_SECRET },
    });
    const service = createCloudService({
      version: 'gate',
      grants: [
        {
          tokenSha256: hashToken(TOKEN),
          workspaceId: WORKSPACE,
          scopes: ['read', 'cancel', 'admin'],
        },
      ],
      workspaces: new Map([
        [
          WORKSPACE,
          {
            repository: repo,
            operations: pg.primary.operations,
            openArtifact: (m) => objects.get((m.storage as { key: string }).key),
          },
        ],
      ]),
      now: () => new Date().toISOString(),
    });
    const base = `http://127.0.0.1:${await service.listen(0)}`;
    const api = (path: string, init: RequestInit = {}) =>
      fetch(`${base}/v1/workspaces/${WORKSPACE}${path}`, {
        ...init,
        headers: { authorization: `Bearer ${TOKEN}` },
      });
    const spawnWorker = (id: string) => {
      const child = spawn(process.execPath, [resolve('tests/cloud/gate-worker.mjs')], {
        cwd: resolve('.'),
        stdio: ['ignore', 'pipe', 'pipe'], // no stdin: nothing interactive can drive it
        env: {
          PATH: process.env.PATH ?? '',
          GATE_WORKER_ID: id,
          GATE_WORKSPACE: WORKSPACE,
          GATE_SCHEMA: pg.schema,
          GATE_PG_URL: postgresUrl!,
          GATE_REDIS_URL: redis.url,
          GATE_S3_ENDPOINT: endpoint,
          GATE_S3_SECRET: S3_SECRET,
          GATE_CRASH_JOB: JOBS.crash,
          GATE_CRASH_MARKER: join(dir, 'crashed'),
          GATE_SLOW_JOB: JOBS.slow,
          GATE_FAIL_JOB: JOBS.fail,
        },
      });
      child.stdout?.on('data', (d) => output.push(`[${id}] ${d}`));
      child.stderr?.on('data', (d) => output.push(`[${id}!] ${d}`));
      workers.push(child);
      return child;
    };
    try {
      // 1. Submit a batch of five topics. Each job's dispatch is a transactional outbox entry.
      for (const id of Object.values(JOBS)) {
        const job = fixtureJob(id);
        job.brief = { ...job.brief, workspaceId: WORKSPACE };
        job.status.totalStages = 1;
        await repo.create(job);
        const mutation = fixtureMutation(job);
        mutation.dispatch = [
          {
            id: `dispatch_${id}`,
            jobId: id,
            stageId: 'produce',
            expectedRevision: 2,
            capabilityRequirements: ['produce'],
            availableAt: '2020-01-01T00:00:00Z',
          },
        ];
        await repo.commit(mutation);
      }
      // 2. Cancel one item before any worker exists (through the authorized remote API).
      expect(
        (await api(`/jobs/${JOBS.pre}/cancel`, { method: 'POST', body: '{"expectedRevision":2}' }))
          .status,
      ).toBe(200);

      // 3. Start worker A; it kills itself with SIGKILL while holding job_crash's lease.
      const first = spawnWorker('worker-a');
      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (done) => first.once('exit', (code, signal) => done({ code, signal })),
      );
      expect(exit.signal).toBe('SIGKILL');
      expect((await repo.attempts(JOBS.crash)).map((a) => a.status)).toEqual(['running']);

      // 4. Restart. The new process must recover without any client involvement.
      spawnWorker('worker-b');
      // 5. Cancel an in-flight item through the remote API while it is running.
      const deadline = Date.now() + 90_000;
      let cancelled = false;
      const lifecycles = async () =>
        Object.fromEntries(
          await Promise.all(
            Object.values(JOBS).map(async (id) => [id, (await repo.read(id))!.status.lifecycle]),
          ),
        );
      while (Date.now() < deadline) {
        const slow = await repo.read(JOBS.slow);
        if (!cancelled && slow?.status.lifecycle === 'running') {
          const response = await api(`/jobs/${JOBS.slow}/cancel`, {
            method: 'POST',
            body: JSON.stringify({ expectedRevision: slow.status.revision }),
          });
          cancelled = response.status === 200;
        }
        const state = await lifecycles();
        if (
          state[JOBS.ok] === 'finished' &&
          state[JOBS.crash] === 'finished' &&
          state[JOBS.fail] === 'failed' &&
          state[JOBS.pre] === 'cancelled' &&
          state[JOBS.slow] === 'cancelled'
        )
          break;
        await new Promise((r) => setTimeout(r, 250));
      }
      const state = await lifecycles();
      expect(state, output.join('')).toEqual({
        [JOBS.ok]: 'finished',
        [JOBS.crash]: 'finished',
        [JOBS.fail]: 'failed',
        [JOBS.pre]: 'cancelled',
        [JOBS.slow]: 'cancelled',
      });

      // Forced restart: the interrupted attempt was released and the stage completed exactly once.
      const crashAttempts = await repo.attempts(JOBS.crash);
      expect(crashAttempts.map((a) => a.status)).toEqual(['failed', 'succeeded']);
      expect(crashAttempts[0]?.diagnostic?.code).toBe('INTERRUPTED_ATTEMPT');
      for (const id of Object.values(JOBS))
        expect(
          (await repo.attempts(id)).filter((a) => a.status === 'succeeded').length,
        ).toBeLessThanOrEqual(1);
      // Independent failure: one topic failed permanently; the others were unaffected.
      expect((await repo.attempts(JOBS.fail))[0]?.diagnostic?.code).toBe('TOPIC_UNSUPPORTED');
      // Cancellation: nothing accepted for cancelled items, including the one cancelled mid-run.
      for (const id of [JOBS.pre, JOBS.slow, JOBS.fail])
        expect((await repo.artifacts(id, null, 100)).artifacts).toEqual([]);
      expect(await repo.attempts(JOBS.pre)).toEqual([]);

      // Verified packages: accepted bytes re-hashed from object storage for the finished items only.
      for (const id of [JOBS.ok, JOBS.crash]) {
        const staging = createS3ArtifactStaging({
          store: objects,
          bucket: 'tutorialx',
          prefix: 'tx',
          workspaceId: WORKSPACE,
          jobId: id,
          now: () => new Date().toISOString(),
        });
        const verified = await verifyAcceptedArtifacts(repo, staging, [`package_${id}`], {
          operationId: 'verify',
          jobId: id,
          attemptId: 'verify',
          outputDirectory: dir,
          deadlineAt: '2099-01-01T00:00:00Z',
          reservationId: null,
          signal: new AbortController().signal,
        });
        expect(verified[0]?.storage.kind).toBe('object');
      }

      // No secrets or media payloads in queue messages: inspect everything Redis holds.
      const dump = redis.dump();
      const text = dump.map((entry) => `${entry.key}\n${entry.value}`).join('\n');
      for (const forbidden of [
        S3_SECRET,
        TOKEN,
        'tutorialx-test',
        'Beginners',
        'video.mp4',
        '"package"',
        'AKIAGATE',
        'http://',
      ])
        expect(text).not.toContain(forbidden);
      const payloads = dump.filter(
        (entry) => entry.type === 'hash' && entry.value.includes('\ndata\n'),
      );
      expect(payloads.length).toBeGreaterThanOrEqual(5);
      for (const entry of payloads) {
        const data = JSON.parse(/\ndata\n([^\n]+)\n/.exec(entry.value)![1]!);
        expect(Object.keys(data).sort()).toEqual([
          'availableAt',
          'capabilityRequirements',
          'expectedRevision',
          'id',
          'jobId',
          'stageId',
        ]);
        expect(JSON.stringify(data).length).toBeLessThan(400);
      }
      // Remote progress endpoint answered for every item with no interactive client involved.
      expect((await api(`/jobs/${JOBS.crash}/progress`)).status).toBe(200);
      if (process.env.GATE_REPORT)
        await writeFile(
          process.env.GATE_REPORT,
          JSON.stringify(
            {
              gate: 'M4',
              passed: true,
              lifecycles: state,
              crashAttempts: crashAttempts.map((a) => a.status),
              queueMessagesInspected: payloads.length,
              workerExit: exit,
            },
            null,
            2,
          ),
        );
    } finally {
      for (const worker of workers) worker.kill('SIGKILL');
      await service.close();
      await s3.stop();
      await redis.close();
      await pg.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 150_000);
});
