import {
  type BullmqDispatchQueue,
  createBullmqDispatchQueue,
  decideDelivery,
  processNextDelivery,
  reconcileDispatch,
  relayOutbox,
} from '@tutorialx/cloud';
import type { DispatchRequest, OperationContext } from '@tutorialx/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fixtureAttempt, fixtureJob, fixtureMutation } from '../conformance/repository-suite.js';
import { timestamp } from '../fixtures/contracts.js';
import { postgresFixture, postgresUrl } from './postgres-fixture.js';
import { redisAvailable, startRedis } from './redis-server.js';

const enabled = Boolean(postgresUrl) && redisAvailable;
const context = (): OperationContext => ({
  operationId: 'operation',
  jobId: 'job_example',
  attemptId: 'attempt_one',
  outputDirectory: '/tmp/unused',
  deadlineAt: '2099-01-01T00:00:00Z',
  reservationId: null,
  signal: new AbortController().signal,
});
const request = (id = 'dispatch_one', revision = 2): DispatchRequest => ({
  id,
  jobId: 'job_example',
  stageId: 'voice',
  expectedRevision: revision,
  capabilityRequirements: ['render'],
  availableAt: timestamp,
});

let redis: Awaited<ReturnType<typeof startRedis>>;
beforeAll(async () => {
  if (enabled) redis = await startRedis();
});
afterAll(async () => {
  await redis?.close();
});

async function setup(dispatchIds = ['dispatch_one']) {
  const pg = await postgresFixture();
  const job = fixtureJob();
  await pg.primary.repository.create(job);
  const mutation = fixtureMutation(job);
  mutation.job.status.lifecycle = 'queued';
  mutation.dispatch = dispatchIds.map((id) => request(id));
  await pg.primary.repository.commit(mutation);
  let executions = 0;
  const repo = pg.primary.repository;
  // Commits the same two fenced transitions a real worker makes: claim, then accepted success.
  const execute = async () => {
    executions += 1;
    const current = (await repo.read('job_example'))!;
    const attempt = {
      ...fixtureAttempt(),
      lease: { workerId: 'worker', token: 1, expiresAt: '2026-11-11T11:00:00Z' },
    };
    const claim = fixtureMutation(current);
    claim.job.status.lifecycle = 'running';
    claim.attempts = [attempt];
    await repo.commit(claim);
    const running = (await repo.read('job_example'))!;
    const done = fixtureMutation(running);
    done.fence = { attemptId: attempt.id, token: 1 };
    done.attempts = [{ ...attempt, status: 'succeeded', lease: null, finishedAt: timestamp }];
    await repo.commit(done);
  };
  const queues: BullmqDispatchQueue[] = [];
  const open = async (lockDurationMs = 30_000) => {
    const queue = await createBullmqDispatchQueue({
      redisUrl: redis.url,
      workspaceId: `workspace_${pg.schema}`,
      lockDurationMs,
      stalledIntervalMs: 300,
      now: () => timestamp,
    });
    queues.push(queue);
    return queue;
  };
  return {
    pg,
    repo,
    execute,
    executions: () => executions,
    open,
    deps: (queue: BullmqDispatchQueue, run = execute) => ({
      repository: repo,
      queue,
      execute: run,
      now: () => timestamp,
      context,
      retryDelayMs: 100,
    }),
    close: async () => {
      for (const queue of queues) await queue.close();
      await pg.close();
    },
  };
}

describe.skipIf(!enabled)(
  'BullMQ/Redis reference-only dispatch (real Redis, real PostgreSQL)',
  () => {
    it('relays outbox entries as reference-only messages; no secret, brief text, or media reaches Redis', async () => {
      const t = await setup();
      try {
        const queue = await t.open();
        const result = await relayOutbox({ repository: t.repo, queue, limit: 10, context });
        expect(result.enqueued).toEqual(['dispatch_one']);
        expect(await t.repo.pendingDispatch(10)).toEqual([]);
        const dump = redis
          .dump()
          .map((entry) => entry.value)
          .join('\n');
        expect(dump).toContain('dispatch_one');
        expect(dump).toContain('expectedRevision');
        for (const forbidden of ['Beginners', 'sk-', 'secret', 'brief', 'signedUrl', 'bytes'])
          expect(dump).not.toContain(forbidden);
        await expect(
          queue.enqueue(
            { ...request('dispatch_x'), brief: 'text', apiKey: 'sk-live-1' } as never,
            context(),
          ),
        ).rejects.toThrow('references only');
        await expect(
          queue.enqueue(
            { ...request('dispatch_x'), capabilityRequirements: ['data:video/mp4;base64,AAAA'] },
            context(),
          ),
        ).rejects.toThrow();
      } finally {
        await t.close();
      }
    });

    it('absorbs duplicate enqueues and duplicate deliveries without repeating an accepted stage', async () => {
      const t = await setup(['dispatch_one', 'dispatch_two']);
      try {
        const queue = await t.open();
        await queue.enqueue(request('dispatch_one'), context());
        await queue.enqueue(request('dispatch_one'), context()); // same id: one queue record
        await relayOutbox({ repository: t.repo, queue, limit: 10, context });
        expect((await queue.counts()).waiting).toBe(2);
        const outcomes = [] as string[];
        for (let i = 0; i < 4; i++) {
          const outcome = await processNextDelivery(t.deps(queue));
          outcomes.push(outcome.kind === 'skipped' ? `skipped:${outcome.reason}` : outcome.kind);
        }
        expect(outcomes.filter((entry) => entry === 'executed')).toHaveLength(1);
        expect(outcomes).toContain('skipped:stage-accepted');
        expect(t.executions()).toBe(1);
      } finally {
        await t.close();
      }
    });

    it('does not repeat a stage when the worker crashed after committing but before acknowledging', async () => {
      const t = await setup();
      try {
        const first = await t.open(400);
        await relayOutbox({ repository: t.repo, queue: first, limit: 10, context });
        const delivery = await first.receive(context());
        expect(delivery?.request.id).toBe('dispatch_one');
        await t.execute(); // metadata committed ...
        await first.close(); // ... then the process dies without acknowledging.
        expect(t.executions()).toBe(1);
        const second = await t.open(400);
        let outcome = await processNextDelivery(t.deps(second));
        for (let i = 0; i < 40 && outcome.kind === 'idle'; i++) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          outcome = await processNextDelivery(t.deps(second));
        }
        expect(outcome).toMatchObject({ kind: 'skipped', reason: 'stage-accepted' });
        expect(t.executions()).toBe(1);
        expect((await second.counts()).active).toBe(0);
      } finally {
        await t.close();
      }
    });

    it('keeps pending work in metadata during a queue outage and delivers exactly once after recovery', async () => {
      const t = await setup();
      try {
        const queue = await t.open();
        await redis.stop();
        const down = await relayOutbox({ repository: t.repo, queue, limit: 10, context });
        expect(down.enqueued).toEqual([]);
        expect(down.failed).toHaveLength(1);
        expect((await t.repo.pendingDispatch(10)).map((entry) => entry.id)).toEqual([
          'dispatch_one',
        ]);
        expect((await queue.readiness()).ready).toBe(false);
        await redis.start();
        let result = await relayOutbox({ repository: t.repo, queue, limit: 10, context });
        for (let i = 0; i < 40 && result.enqueued.length === 0; i++) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          result = await relayOutbox({ repository: t.repo, queue, limit: 10, context });
        }
        expect(result.enqueued).toEqual(['dispatch_one']);
        expect(await processNextDelivery(t.deps(queue))).toMatchObject({ kind: 'executed' });
        expect(t.executions()).toBe(1);
        // Replaying the whole relay (crash between enqueue and mark) cannot run it again.
        await queue.enqueue(request(), context()); // same id: absorbed by the retained queue record
        expect(await processNextDelivery(t.deps(queue))).toMatchObject({ kind: 'idle' });
        await queue.enqueue(request('dispatch_replay'), context()); // new id: metadata refuses it
        expect(await processNextDelivery(t.deps(queue))).toMatchObject({
          kind: 'skipped',
          reason: 'stage-accepted',
        });
        expect(t.executions()).toBe(1);
      } finally {
        await redis.start().catch(() => undefined);
        await t.close();
      }
    });

    it('never runs beside a live lease, and reports expired leases for recovery instead of replaying', async () => {
      const t = await setup();
      try {
        const queue = await t.open();
        // Another worker holds a live lease on this stage.
        const job = (await t.repo.read('job_example'))!;
        const claim = fixtureMutation(job);
        claim.job.status.lifecycle = 'running';
        claim.attempts = [fixtureAttempt()]; // lease expires 11:00, now is 10:00
        await t.repo.commit(claim);
        await relayOutbox({ repository: t.repo, queue, limit: 10, context });
        const deferred = await processNextDelivery(t.deps(queue));
        expect(deferred.kind === 'deferred' || deferred.kind === 'skipped').toBe(true);
        expect(t.executions()).toBe(0);
        // The lease expires: the attempt is interrupted, not silently replayed.
        const expired = await decideDelivery({
          repository: t.repo,
          request: request('dispatch_one', 3),
          now: () => '2026-11-11T12:00:00Z',
        });
        expect(expired).toMatchObject({ action: 'stale-lease' });
        const report = await reconcileDispatch({
          repository: t.repo,
          queue,
          context,
          now: () => '2026-11-11T12:00:00Z',
          limit: 10,
        });
        expect(report.staleLeases).toEqual([
          expect.objectContaining({ jobId: 'job_example', attemptId: 'attempt_one' }),
        ]);
        expect(t.executions()).toBe(0);
      } finally {
        await t.close();
      }
    });
  },
);
