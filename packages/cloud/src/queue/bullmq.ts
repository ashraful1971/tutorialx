import { randomUUID } from 'node:crypto';
import {
  type DispatchRequest,
  type OperationContext,
  type QueueProvider,
  timestampSchema,
} from '@tutorialx/contracts';
import { assertReferenceOnlyDispatch } from './dispatch.js';

export interface BullmqQueueOptions {
  /** `redis://` or `rediss://` (TLS) URL. */
  redisUrl: string;
  /** Per-workspace partition: queue and keys never mix workspaces. */
  workspaceId: string;
  queueName?: string;
  /** How long a delivery may go without a heartbeat before BullMQ treats it as stalled. */
  lockDurationMs?: number;
  stalledIntervalMs?: number;
  maxStalledCount?: number;
  /** Retain finished queue records this long to absorb duplicate enqueues. */
  retainCompletedSeconds?: number;
  /** Bound for each Redis round trip; an outage then fails fast and metadata stays pending. */
  commandTimeoutMs?: number;
  now(): string;
}

type Job = import('bullmq').Job<DispatchRequest>;
export interface BullmqDispatchQueue extends QueueProvider {
  extend(receipt: string): Promise<void>;
  /** Re-offer queue records that BullMQ failed (for example after repeated stalls). Idempotent. */
  recoverFailed(): Promise<number>;
  counts(): Promise<Record<string, number>>;
  /** Redis connection health for the readiness endpoint. */
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

/**
 * BullMQ is a dispatch mechanism with at-least-once delivery, not the source of truth. Messages
 * are de-duplicated by dispatch id, delivered at most to one holder at a time, and always
 * re-checked against metadata by the consumer.
 */
export async function createBullmqDispatchQueue(
  options: BullmqQueueOptions,
): Promise<BullmqDispatchQueue> {
  let bullmq: typeof import('bullmq');
  try {
    bullmq = await import('bullmq');
  } catch {
    throw new Error('Install the optional "bullmq" package to use Redis dispatch.');
  }
  const url = new URL(options.redisUrl);
  const connection = {
    host: url.hostname,
    port: Number(url.port || 6379),
    ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
    ...(url.username ? { username: decodeURIComponent(url.username) } : {}),
    ...(url.protocol === 'rediss:' ? { tls: {} } : {}),
    maxRetriesPerRequest: null as null,
    // Fail fast during an outage so callers can leave the outbox pending.
    retryStrategy: (times: number) => Math.min(times * 100, 2000),
    enableOfflineQueue: false,
  };
  const name = options.queueName ?? 'dispatch';
  const prefix = `tutorialx:${options.workspaceId}`;
  const queue = new bullmq.Queue<DispatchRequest>(name, { connection, prefix });
  const worker = new bullmq.Worker<DispatchRequest>(name, null as never, {
    connection: { ...connection, enableOfflineQueue: true },
    prefix,
    autorun: false,
    lockDuration: options.lockDurationMs ?? 30_000,
    stalledInterval: options.stalledIntervalMs ?? 15_000,
    maxStalledCount: options.maxStalledCount ?? 5,
  });
  const active = new Map<string, { job: Job; token: string }>();
  let stalledStarted = false;
  const limit = options.commandTimeoutMs ?? 3000;
  const bounded = <T>(work: Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Queue operation timed out.')), limit);
      work.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  const retain = options.retainCompletedSeconds ?? 24 * 3600;
  queue.on('error', () => undefined);
  worker.on('error', () => undefined);

  return {
    descriptor: {
      id: 'bullmq',
      kind: 'queue',
      version: '1.0.0',
      contractVersion: 1,
      configurationSchema: {
        type: 'object',
        properties: { redisUrl: { type: 'string', minLength: 1 } },
        required: ['redisUrl'],
        additionalProperties: false,
      },
      capabilities: {
        features: ['queue:reference-only', 'queue:at-least-once', 'queue:delayed'],
        languages: [],
        formats: [],
        modalities: [],
      },
      runtime: {
        platforms: ['linux', 'darwin', 'win32'],
        dependencies: [{ id: 'bullmq', versionRange: '^6', optional: false }],
        memoryMiB: 64,
        gpu: false,
      },
      execution: {
        location: 'remote',
        maxDurationMs: 30_000,
        cancellation: 'unsupported',
        sideEffect: 'idempotent',
        idempotency: 'supported',
        permissions: ['network'],
      },
      pricing: 'free',
    },
    validateConfiguration: (config) => ({
      ready: typeof config.redisUrl === 'string' && Object.keys(config).length === 1,
      diagnostics: [],
    }),
    readiness: async () => {
      const ready = await ping();
      return {
        ready,
        diagnostics: ready
          ? []
          : [
              {
                code: 'QUEUE_UNAVAILABLE',
                classification: 'transient',
                retryable: true,
                message: 'The dispatch queue is not reachable. Pending work stays in metadata.',
              },
            ],
      };
    },
    estimate: async (_operation, _input, context) => {
      context.signal.throwIfAborted();
      return { expectedUsdMicros: 0, upperBoundUsdMicros: 0, validUntil: null, uncertainty: [] };
    },
    async enqueue(request: DispatchRequest, context: OperationContext) {
      context.signal.throwIfAborted();
      assertReferenceOnlyDispatch(request);
      const delay = Math.max(
        0,
        Date.parse(timestampSchema.parse(request.availableAt)) - Date.parse(options.now()),
      );
      // A repeated id is ignored by BullMQ while its record exists.
      await bounded(
        queue.add('dispatch', request, {
          jobId: request.id,
          delay,
          attempts: 1,
          removeOnComplete: { age: retain },
          removeOnFail: false,
        }),
      );
    },
    async receive(context: OperationContext) {
      context.signal.throwIfAborted();
      if (!stalledStarted) {
        stalledStarted = true;
        await bounded(worker.startStalledCheckTimer());
      }
      const token = randomUUID();
      const job = (await bounded(worker.getNextJob(token, { block: false }))) as Job | undefined;
      if (!job?.id) return null;
      const request = assertReferenceOnlyDispatch(job.data);
      const receipt = `${job.id}|${token}`;
      active.set(receipt, { job, token });
      return { request, receipt };
    },
    async acknowledge(receipt: string) {
      const held = take(receipt);
      await bounded(held.job.moveToCompleted('done', held.token, false));
    },
    async retry(receipt: string, availableAt: string) {
      const held = take(receipt);
      await bounded(
        held.job.moveToDelayed(Date.parse(timestampSchema.parse(availableAt)), held.token),
      );
    },
    async extend(receipt: string) {
      const held = active.get(receipt);
      if (held) await bounded(held.job.extendLock(held.token, options.lockDurationMs ?? 30_000));
    },
    async recoverFailed() {
      let count = 0;
      for (const job of await bounded(queue.getFailed(0, 999))) {
        await bounded(job.retry('failed'));
        count += 1;
      }
      return count;
    },
    async counts() {
      return bounded(queue.getJobCounts('waiting', 'active', 'delayed', 'completed', 'failed'));
    },
    ping,
    async close() {
      await worker.close(true).catch(() => undefined);
      await queue.close().catch(() => undefined);
    },
  };

  async function ping(): Promise<boolean> {
    try {
      await bounded(queue.getJobCounts('waiting'));
      return true;
    } catch {
      return false;
    }
  }
  function take(receipt: string) {
    const held = active.get(receipt);
    if (!held) throw new Error('Unknown or already settled delivery receipt.');
    active.delete(receipt);
    return held;
  }
}
