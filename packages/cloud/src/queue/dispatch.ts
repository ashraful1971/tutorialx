import {
  type DispatchRequest,
  idSchema,
  type JobRecord,
  type JobRepository,
  type OperationContext,
  positiveIntegerSchema,
  type QueueProvider,
  type StageAttempt,
  timestampSchema,
} from '@tutorialx/contracts';

const REFERENCE_KEYS = 'availableAt,capabilityRequirements,expectedRevision,id,jobId,stageId';

/**
 * Queue messages carry references only: identities, a revision, capability labels, and a time.
 * Brief text, credentials, signed URLs, artifact bytes, and arbitrary metadata are rejected, so
 * a Redis dump or a leaked queue connection reveals neither secrets nor media.
 */
export function assertReferenceOnlyDispatch(value: DispatchRequest): DispatchRequest {
  if (Object.keys(value).sort().join(',') !== REFERENCE_KEYS)
    throw new Error('Dispatch payloads contain references only; unknown fields are forbidden.');
  for (const id of [value.id, value.jobId, value.stageId]) idSchema.parse(id);
  positiveIntegerSchema.parse(value.expectedRevision);
  timestampSchema.parse(value.availableAt);
  if (
    !Array.isArray(value.capabilityRequirements) ||
    value.capabilityRequirements.length > 100 ||
    value.capabilityRequirements.some(
      (entry) => typeof entry !== 'string' || !/^[a-z][a-z0-9:._-]{0,99}$/.test(entry),
    )
  )
    throw new Error('Invalid dispatch capabilities.');
  if (JSON.stringify(value).length > 8192) throw new Error('Dispatch payload is too large.');
  return value;
}

export type DeliveryDecision =
  | { action: 'run'; job: JobRecord; attempts: readonly StageAttempt[] }
  /** Acknowledge without executing. */
  | {
      action: 'skip';
      reason:
        | 'unknown-job'
        | 'stale-revision'
        | 'terminal-job'
        | 'paused-job'
        | 'stage-accepted'
        | 'attempt-in-progress';
    }
  /** Another worker holds a live lease: look again later, never run in parallel. */
  | { action: 'defer'; until: string }
  /** An expired lease needs reconciliation by the recovery workflow before any replay. */
  | { action: 'stale-lease'; attempt: StageAttempt };

/**
 * A delivery is a hint, not authority. Current metadata decides whether work may start, so
 * duplicates, redeliveries after a crash, and delayed messages never repeat an accepted stage.
 */
export async function decideDelivery(input: {
  repository: JobRepository;
  request: DispatchRequest;
  now(): string;
}): Promise<DeliveryDecision> {
  const request = assertReferenceOnlyDispatch(input.request);
  const now = Date.parse(timestampSchema.parse(input.now()));
  const job = await input.repository.read(request.jobId);
  if (!job) return { action: 'skip', reason: 'unknown-job' };
  const attempts = (await input.repository.attempts(request.jobId)).filter(
    (attempt) => attempt.stageId === request.stageId,
  );
  if (attempts.some((attempt) => attempt.status === 'succeeded'))
    return { action: 'skip', reason: 'stage-accepted' };
  const running = attempts.filter((attempt) => attempt.status === 'running');
  for (const attempt of running) {
    if (attempt.lease && Date.parse(attempt.lease.expiresAt) > now)
      return job.status.revision === request.expectedRevision
        ? { action: 'defer', until: attempt.lease.expiresAt }
        : { action: 'skip', reason: 'attempt-in-progress' };
  }
  const expired = running[0];
  if (expired) return { action: 'stale-lease', attempt: expired };
  if (['cancelled', 'finished', 'failed'].includes(job.status.lifecycle))
    return { action: 'skip', reason: 'terminal-job' };
  if (job.status.lifecycle === 'paused') return { action: 'skip', reason: 'paused-job' };
  if (job.status.revision !== request.expectedRevision)
    return { action: 'skip', reason: 'stale-revision' };
  return { action: 'run', job, attempts };
}

export interface RelayResult {
  enqueued: readonly string[];
  /** Left pending in metadata; a later relay retries them. */
  failed: readonly { id: string; reason: string }[];
}

/**
 * Transactional-outbox relay. Metadata is the source of truth: an entry is marked dispatched only
 * after the queue accepted it. A crash between enqueue and mark simply enqueues the same id
 * again, which the queue de-duplicates and the consumer checks against metadata. A queue outage
 * leaves entries pending, so nothing is lost and nothing needs the queue to be up at commit time.
 */
export async function relayOutbox(input: {
  repository: JobRepository;
  queue: QueueProvider;
  limit: number;
  context(): OperationContext;
}): Promise<RelayResult> {
  const enqueued: string[] = [];
  const failed: { id: string; reason: string }[] = [];
  for (const request of await input.repository.pendingDispatch(input.limit)) {
    try {
      await input.queue.enqueue(assertReferenceOnlyDispatch(request), input.context());
    } catch (error) {
      failed.push({ id: request.id, reason: error instanceof Error ? error.name : 'Error' });
      // Preserve ordering and avoid hammering an unavailable queue.
      break;
    }
    await input.repository.markDispatched(request.id);
    enqueued.push(request.id);
  }
  return { enqueued, failed };
}

export type DeliveryOutcome =
  | { kind: 'executed'; id: string }
  | { kind: 'skipped'; id: string; reason: string }
  | { kind: 'deferred'; id: string; until: string }
  | { kind: 'stale-lease'; id: string; attemptId: string }
  | { kind: 'failed'; id: string; retryAt: string | null }
  | { kind: 'idle' };

export interface DeliveryDependencies {
  repository: JobRepository;
  queue: QueueProvider & { extend?(receipt: string): Promise<void> };
  /**
   * Claim the stage, run it, and commit through the normal fenced attempt/artifact services.
   * It receives only the dispatch reference and current metadata.
   */
  execute(
    request: DispatchRequest,
    current: { job: JobRecord; attempts: readonly StageAttempt[] },
    context: OperationContext,
  ): Promise<void>;
  now(): string;
  context(): OperationContext;
  /** Delay before a failed execution is offered again. */
  retryDelayMs?: number;
  maxExecutionFailures?: number;
  /** Keeps the queue lock alive while a long stage runs. */
  heartbeatMs?: number;
}

/** Process at most one delivery. Acknowledgement happens only after the decision is durable. */
export async function processNextDelivery(deps: DeliveryDependencies): Promise<DeliveryOutcome> {
  const delivery = await deps.queue.receive(deps.context());
  if (!delivery) return { kind: 'idle' };
  const { request, receipt } = delivery;
  const decision = await decideDelivery({ repository: deps.repository, request, now: deps.now });
  const later = (ms: number) => new Date(Date.parse(deps.now()) + ms).toISOString();
  switch (decision.action) {
    case 'skip':
      await deps.queue.acknowledge(receipt, deps.context());
      return { kind: 'skipped', id: request.id, reason: decision.reason };
    case 'defer': {
      const until = new Date(
        Math.max(Date.parse(decision.until), Date.parse(later(1000))),
      ).toISOString();
      await deps.queue.retry(receipt, until, deps.context());
      return { kind: 'deferred', id: request.id, until };
    }
    case 'stale-lease':
      await deps.queue.acknowledge(receipt, deps.context());
      return { kind: 'stale-lease', id: request.id, attemptId: decision.attempt.id };
    case 'run': {
      const beat = deps.queue.extend
        ? setInterval(
            () => void deps.queue.extend?.(receipt).catch(() => undefined),
            deps.heartbeatMs ?? 10_000,
          )
        : null;
      try {
        await deps.execute(request, decision, deps.context());
      } catch {
        // Metadata decides whether the work happened; offer it again only if it did not complete.
        const after = await decideDelivery({ repository: deps.repository, request, now: deps.now });
        if (after.action === 'skip' && after.reason === 'stage-accepted') {
          await deps.queue.acknowledge(receipt, deps.context());
          return { kind: 'executed', id: request.id };
        }
        const retryAt = later(deps.retryDelayMs ?? 5000);
        await deps.queue.retry(receipt, retryAt, deps.context());
        return { kind: 'failed', id: request.id, retryAt };
      } finally {
        if (beat) clearInterval(beat);
      }
      await deps.queue.acknowledge(receipt, deps.context());
      return { kind: 'executed', id: request.id };
    }
  }
}

/** Loop until aborted. Errors from the queue (an outage) back off instead of ending the worker. */
export async function runDeliveryLoop(
  deps: DeliveryDependencies & {
    signal: AbortSignal;
    idleMs?: number;
    onOutcome?(outcome: DeliveryOutcome): void;
    onError?(error: unknown): void;
  },
): Promise<void> {
  let backoff = 250;
  while (!deps.signal.aborted) {
    try {
      const outcome = await processNextDelivery(deps);
      backoff = 250;
      if (outcome.kind !== 'idle') deps.onOutcome?.(outcome);
      else await sleep(deps.idleMs ?? 500, deps.signal);
    } catch (error) {
      deps.onError?.(error);
      await sleep(backoff, deps.signal);
      backoff = Math.min(backoff * 2, 10_000);
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
  });
}

export interface ReconciliationReport extends RelayResult {
  /** Running attempts whose lease expired. They need reconciliation, never an automatic replay. */
  staleLeases: readonly { jobId: string; stageId: string; attemptId: string; expiredAt: string }[];
  /** Queue records BullMQ-style queues failed and the reconciler re-offered. */
  recoveredQueueRecords: number;
}

/**
 * One reconciliation pass: relay pending outbox entries, re-offer failed queue records, and list
 * interrupted attempts. Replaying an interrupted attempt stays with the explicit recovery
 * workflow (`releaseInterruptedAttempt`), because external operations must be reconciled first.
 */
export async function reconcileDispatch(input: {
  repository: JobRepository;
  queue: QueueProvider & { recoverFailed?(): Promise<number> };
  context(): OperationContext;
  now(): string;
  limit: number;
}): Promise<ReconciliationReport> {
  const relay = await relayOutbox({ ...input });
  let recoveredQueueRecords = 0;
  try {
    recoveredQueueRecords = (await input.queue.recoverFailed?.()) ?? 0;
  } catch {
    // Queue unavailable: metadata stays authoritative and the next pass retries.
  }
  const now = Date.parse(timestampSchema.parse(input.now()));
  const staleLeases: { jobId: string; stageId: string; attemptId: string; expiredAt: string }[] =
    [];
  let cursor: string | null = null;
  do {
    const page = await input.repository.list(cursor, 100);
    for (const job of page.jobs) {
      if (['cancelled', 'finished', 'failed'].includes(job.status.lifecycle)) continue;
      for (const attempt of await input.repository.attempts(job.brief.id))
        if (
          attempt.status === 'running' &&
          attempt.lease &&
          Date.parse(attempt.lease.expiresAt) <= now
        )
          staleLeases.push({
            jobId: attempt.jobId,
            stageId: attempt.stageId,
            attemptId: attempt.id,
            expiredAt: attempt.lease.expiresAt,
          });
    }
    cursor = page.nextCursor;
  } while (cursor !== null);
  return { ...relay, staleLeases, recoveredQueueRecords };
}
