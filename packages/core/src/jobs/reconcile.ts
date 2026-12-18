import {
  type ArtifactManifest,
  type ArtifactStaging,
  type BeginOperation,
  type DispatchRequest,
  idSchema,
  type JobRepository,
  type OperationContext,
  type OperationOutcome,
  type OperationReceipt,
  type OperationRepository,
  type OperationRetryPolicy,
  positiveIntegerSchema,
  timestampSchema,
  usdMicrosSchema,
} from '@tutorialx/contracts';
import { verifyAcceptedArtifacts } from './artifact-acceptance.js';
import type { createOperationExecutor } from './operations.js';
import { releaseInterruptedAttempt } from './recovery.js';

/*
 * Worker-side recovery policy. Everything here is hook-based: the worker supplies
 * repositories, staging, clocks and a scope resolver; nothing depends on a particular
 * production pipeline, so capture/speech/delivery wiring can call it unchanged.
 */

const UNRESOLVED = ['reserved', 'in-flight', 'uncertain'] as const;
const unresolved = (state: OperationReceipt['state']) =>
  (UNRESOLVED as readonly string[]).includes(state);

async function allReceipts(operations: OperationRepository, jobId: string) {
  const result: OperationReceipt[] = [];
  let cursor: string | null = null;
  const seen = new Set<string>();
  do {
    const page = await operations.list(jobId, cursor, 100);
    result.push(...page.receipts);
    cursor = page.nextCursor;
    if (cursor !== null) {
      if (seen.has(cursor) || seen.size >= 1000)
        throw new Error('Receipt pagination did not finish.');
      seen.add(cursor);
    }
  } while (cursor !== null);
  return result;
}

export type UncertainAction =
  | 'record-observed-success'
  | 'record-observed-failure'
  | 'keep-uncertain'
  | 'authorize-risked-repeat';

/** Explicit operator choices for a receipt; none is ever taken automatically. */
export function uncertainOutcomeActions(receipt: OperationReceipt): readonly UncertainAction[] {
  if (receipt.state === 'uncertain' || receipt.state === 'in-flight')
    return [
      'record-observed-success',
      'record-observed-failure',
      'keep-uncertain',
      ...(receipt.state === 'uncertain' ? (['authorize-risked-repeat'] as const) : []),
    ];
  return [];
}

export type UncertainResolution =
  | {
      kind: 'succeeded';
      actualUsdMicros: number;
      providerRequestId?: string | null;
      observedBy: string;
    }
  | { kind: 'failed'; actualUsdMicros: number; observedBy: string; reason: string }
  | { kind: 'still-unknown' };

/** Record an operator- or provider-established outcome. Observed usage is mandatory; never invent zero. */
export async function resolveUncertainOutcome(input: {
  operations: OperationRepository;
  receiptId: string;
  expectedVersion: number;
  resolution: UncertainResolution;
}): Promise<OperationReceipt> {
  const receipt = await input.operations.read(idSchema.parse(input.receiptId));
  if (!receipt || receipt.version !== input.expectedVersion)
    throw new Error('Receipt changed or is missing; inspect it again.');
  if (!uncertainOutcomeActions(receipt).length)
    throw new Error('Only in-flight or uncertain receipts can be resolved.');
  const resolution = input.resolution;
  if (resolution.kind === 'still-unknown') return receipt;
  usdMicrosSchema.parse(resolution.actualUsdMicros);
  if (!resolution.observedBy.trim() || resolution.observedBy.length > 200)
    throw new Error('Record who or what established this outcome.');
  const outcome: OperationOutcome =
    resolution.kind === 'succeeded'
      ? {
          state: 'succeeded',
          actualUsdMicros: resolution.actualUsdMicros,
          providerRequestId: resolution.providerRequestId ?? null,
          diagnostic: null,
          nextAttemptAt: null,
        }
      : {
          state: 'failed',
          actualUsdMicros: resolution.actualUsdMicros,
          providerRequestId: null,
          diagnostic: {
            code: 'RECONCILED_FAILURE',
            message: `Established by ${resolution.observedBy.trim()}: ${resolution.reason.slice(0, 500)}`,
            classification: 'permanent',
            retryable: false,
          },
          nextAttemptAt: null,
        };
  return input.operations.reconcile(receipt.id, receipt.version, outcome);
}

export interface ReconciliationReport {
  jobId: string;
  lifecycle: string;
  attempts: {
    attemptId: string;
    stageId: string;
    disposition: 'released' | 'releasable' | 'blocked' | 'not-applied';
    blockedBy: { receiptId: string; state: string; actions: readonly UncertainAction[] }[];
    cancelledUnsubmitted: string[];
  }[];
  /** Bytes with no accepted metadata. They are retained and never accepted by reconciliation. */
  orphans: { receiptId: string; phase: string; attemptId: string | null }[];
}

/**
 * Reconcile interrupted attempts. Never-submitted reservations are cancelled with zero usage
 * (nothing left the machine). In-flight/uncertain receipts block release. Orphan bytes are
 * reported and retained; only an authorized new attempt may produce accepted output.
 */
export async function reconcileInterruptedJob(input: {
  repository: JobRepository;
  operations: OperationRepository;
  staging?: ArtifactStaging;
  context?: OperationContext;
  jobId: string;
  apply: boolean;
  now(): string;
}): Promise<ReconciliationReport> {
  const now = timestampSchema.parse(input.now());
  const jobId = idSchema.parse(input.jobId);
  const job = await input.repository.read(jobId);
  if (!job) throw new Error('Job is not available in this workspace.');
  const report: ReconciliationReport = {
    jobId,
    lifecycle: job.status.lifecycle,
    attempts: [],
    orphans: [],
  };
  const attempts = (await input.repository.attempts(jobId)).filter(
    (attempt) =>
      attempt.status === 'running' &&
      (!attempt.lease || Date.parse(attempt.lease.expiresAt) <= Date.parse(now)),
  );
  for (const attempt of attempts) {
    const entry: ReconciliationReport['attempts'][number] = {
      attemptId: attempt.id,
      stageId: attempt.stageId,
      disposition: 'not-applied',
      blockedBy: [],
      cancelledUnsubmitted: [],
    };
    const receipts = (await allReceipts(input.operations, jobId)).filter(
      (receipt) => receipt.attemptId === attempt.id && unresolved(receipt.state),
    );
    for (const receipt of receipts) {
      if (receipt.state === 'reserved' && receipt.submittedAt === null) {
        if (input.apply) {
          await input.operations.reconcile(receipt.id, receipt.version, {
            state: 'cancelled',
            actualUsdMicros: 0,
            providerRequestId: null,
            diagnostic: null,
            nextAttemptAt: null,
          });
        }
        entry.cancelledUnsubmitted.push(receipt.id);
      } else
        entry.blockedBy.push({
          receiptId: receipt.id,
          state: receipt.state,
          actions: uncertainOutcomeActions(receipt),
        });
    }
    const legacyBlocked = (await input.repository.operations(jobId)).some(
      (operation) => operation.attemptId === attempt.id && unresolved(operation.status),
    );
    const blocked = entry.blockedBy.length > 0 || legacyBlocked;
    const releasable = !blocked && !['cancelled', 'finished'].includes(job.status.lifecycle);
    entry.disposition = blocked ? 'blocked' : releasable ? 'releasable' : 'not-applied';
    if (releasable && input.apply) {
      const current = await input.repository.read(jobId);
      await releaseInterruptedAttempt({
        repository: input.repository,
        operations: input.operations,
        jobId,
        attemptId: attempt.id,
        expectedRevision: current!.status.revision,
        now: input.now,
      });
      entry.disposition = 'released';
    }
    report.attempts.push(entry);
  }
  if (input.staging && input.context) {
    const accepted = new Set<string>();
    let artifactCursor: string | null = null;
    do {
      const page = await input.repository.artifacts(jobId, artifactCursor, 100);
      for (const artifact of page.artifacts) accepted.add(artifact.id);
      artifactCursor = page.nextCursor;
    } while (artifactCursor !== null);
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = await input.staging.retained({ cursor, limit: 100 }, input.context);
      for (const item of page.items) {
        const referenced = item.manifest !== null && accepted.has(item.manifest.id);
        if (!referenced)
          report.orphans.push({
            receiptId: item.receiptId,
            phase: item.phase,
            attemptId: item.manifest?.provenance.attemptId ?? null,
          });
      }
      cursor = page.nextCursor;
      if (++pages > 1000) throw new Error('Retained artifact inspection did not finish.');
    } while (cursor !== null);
  }
  return report;
}

export interface ProviderOperationSpec {
  /** Stable digest of the request; the same logical request always has the same key. */
  operationKey: string;
  providerId: string;
  sideEffect: OperationReceipt['sideEffect'];
  reservedUsdMicros: number;
  retryPolicy: OperationRetryPolicy;
}
export type ScopeResolver = (job: {
  jobId: string;
}) => Promise<BeginOperation['scopes']> | BeginOperation['scopes'];

export type ProviderOperationResult<T> =
  | { status: 'succeeded'; receipt: OperationReceipt; result: T }
  | { status: 'already-succeeded'; receipt: OperationReceipt }
  | { status: 'failed'; receipt: OperationReceipt }
  | {
      status: 'needs-reconciliation';
      receipt: OperationReceipt;
      actions: readonly UncertainAction[];
    }
  | { status: 'blocked'; reason: string };

/**
 * Worker path for any external, possibly-paid provider call. Resolves budget scopes
 * (job plus batch via the supplied resolver), fences on the live attempt lease, derives
 * deterministic receipt identity so replays never re-submit, retries only explicit
 * transient failures within the policy, and refuses to repeat an unresolved or uncertain
 * operation unless the operator named that exact receipt in `repeatAuthorization`.
 */
export async function runProviderOperation<T>(input: {
  repository: JobRepository;
  operations: OperationRepository;
  executor: ReturnType<typeof createOperationExecutor>;
  resolveScopes: ScopeResolver;
  jobId: string;
  attemptId: string;
  fence: { workerId: string; token: number };
  spec: ProviderOperationSpec;
  context: Pick<OperationContext, 'outputDirectory' | 'deadlineAt' | 'signal'>;
  repeatAuthorization?: { receiptId: string; authorizedBy: string };
  execute(
    context: OperationContext,
    reportRequestId: (providerRequestId: string) => Promise<void>,
  ): Promise<{ result: T; actualUsdMicros: number; providerRequestId: string | null }>;
  now(): string;
  sleepUntil(iso: string, signal: AbortSignal): Promise<void>;
}): Promise<ProviderOperationResult<T>> {
  const { spec } = input;
  positiveIntegerSchema.parse(spec.retryPolicy.maxAttempts);
  usdMicrosSchema.parse(spec.reservedUsdMicros);
  let authorization = input.repeatAuthorization;
  for (let guard = 0; guard < spec.retryPolicy.maxAttempts + 2; guard++) {
    input.context.signal.throwIfAborted();
    const job = await input.repository.read(input.jobId);
    if (!job) return { status: 'blocked', reason: 'Job is not available.' };
    if (job.status.lifecycle !== 'running')
      return { status: 'blocked', reason: `Job is ${job.status.lifecycle}; no provider dispatch.` };
    const attempt = (await input.repository.attempts(input.jobId)).find(
      (value) => value.id === input.attemptId,
    );
    if (
      !attempt ||
      attempt.status !== 'running' ||
      attempt.lease?.workerId !== input.fence.workerId ||
      attempt.lease.token !== input.fence.token ||
      Date.parse(attempt.lease.expiresAt) <= Date.parse(input.now())
    )
      return { status: 'blocked', reason: 'Worker no longer owns this attempt lease.' };
    const previous = (await allReceipts(input.operations, input.jobId))
      .filter((receipt) => receipt.operationKey === spec.operationKey)
      .sort((a, b) => a.sequence - b.sequence)
      .at(-1);
    let sequence = 1;
    let uncertainRetryAuthorized = false;
    if (previous) {
      if (previous.state === 'succeeded') return { status: 'already-succeeded', receipt: previous };
      if (previous.state === 'cancelled')
        return { status: 'blocked', reason: 'Operation was cancelled; resume explicitly.' };
      if (unresolved(previous.state)) {
        if (
          previous.state === 'uncertain' &&
          authorization?.receiptId === previous.id &&
          authorization.authorizedBy.trim()
        ) {
          uncertainRetryAuthorized = true;
          // An authorized repeat still honors the recorded backoff.
          const delay = Math.min(
            previous.retryPolicy.maxDelayMs,
            previous.retryPolicy.baseDelayMs * 2 ** Math.min(previous.sequence - 1, 52),
          );
          await input.sleepUntil(
            new Date(Date.parse(previous.updatedAt) + delay).toISOString(),
            input.context.signal,
          );
        } else
          return {
            status: 'needs-reconciliation',
            receipt: previous,
            actions: uncertainOutcomeActions(previous),
          };
      } else if (previous.state === 'failed') {
        if (previous.nextAttemptAt === null) return { status: 'failed', receipt: previous };
        await input.sleepUntil(previous.nextAttemptAt, input.context.signal);
      }
      sequence = previous.sequence + 1;
      if (sequence > spec.retryPolicy.maxAttempts) return { status: 'failed', receipt: previous };
    }
    const suffix = `${spec.operationKey.slice(0, 32)}_${sequence}`;
    const begin: BeginOperation = {
      receipt: {
        schemaVersion: 1,
        id: `operation_${suffix}`,
        createdAt: input.now(),
        jobId: input.jobId,
        jobRevision: job.status.revision,
        attemptId: input.attemptId,
        leaseToken: input.fence.token,
        operationKey: spec.operationKey,
        providerId: spec.providerId,
        sideEffect: spec.sideEffect,
        state: 'reserved',
        sequence,
        version: 1,
        reservationId: `reservation_${suffix}`,
        reservedUsdMicros: spec.reservedUsdMicros,
        actualUsdMicros: null,
        providerRequestId: null,
        diagnostic: null,
        retryPolicy: spec.retryPolicy,
        nextAttemptAt: null,
        cancelRequestedAt: null,
        submittedAt: null,
        updatedAt: input.now(),
      },
      scopes: await input.resolveScopes({ jobId: input.jobId }),
      uncertainRetryAuthorized,
    };
    const execution = await input.executor.execute<T>({
      begin,
      context: {
        operationId: begin.receipt.id,
        jobId: input.jobId,
        attemptId: input.attemptId,
        reservationId: begin.receipt.reservationId,
        outputDirectory: input.context.outputDirectory,
        deadlineAt: input.context.deadlineAt,
        signal: input.context.signal,
      },
      execute: input.execute,
    });
    authorization = undefined;
    const receipt = execution.receipt;
    if (receipt.state === 'succeeded' && execution.result !== null)
      return { status: 'succeeded', receipt, result: execution.result };
    if (receipt.state === 'succeeded') return { status: 'already-succeeded', receipt };
    if (receipt.state === 'failed' && receipt.nextAttemptAt !== null) continue;
    if (receipt.state === 'failed') return { status: 'failed', receipt };
    if (receipt.state === 'cancelled')
      return { status: 'blocked', reason: 'Operation was cancelled.' };
    return {
      status: 'needs-reconciliation',
      receipt,
      actions: uncertainOutcomeActions(receipt),
    };
  }
  return { status: 'blocked', reason: 'Retry loop exceeded its bound.' };
}

/**
 * Drop outbox requests that must not start production: cancelled/paused/finished/failed
 * jobs and requests bound to a superseded revision. Dropped requests are consumed so a
 * restarted dispatcher does not retry them; resume creates fresh authorized dispatch.
 */
export async function filterDispatchable(input: {
  repository: JobRepository;
  requests: readonly DispatchRequest[];
}): Promise<{
  dispatch: DispatchRequest[];
  dropped: { id: string; reason: 'job-not-runnable' | 'stale-revision' | 'unknown-job' }[];
}> {
  const dispatch: DispatchRequest[] = [];
  const dropped: { id: string; reason: 'job-not-runnable' | 'stale-revision' | 'unknown-job' }[] =
    [];
  for (const request of input.requests) {
    const job = await input.repository.read(request.jobId);
    const reason = !job
      ? 'unknown-job'
      : !['queued', 'running', 'waiting'].includes(job.status.lifecycle)
        ? 'job-not-runnable'
        : job.status.revision !== request.expectedRevision
          ? 'stale-revision'
          : null;
    if (reason === null) dispatch.push(request);
    else {
      dropped.push({ id: request.id, reason });
      await input.repository.markDispatched(request.id);
    }
  }
  return { dispatch, dropped };
}

export class ResumeRequired extends Error {
  readonly code = 'RESUME_REQUIRED';
}

/**
 * Retained accepted artifacts of a cancelled/paused job are reusable only after an explicit
 * resume moved the job out of cancelled/paused at the stated revision; bytes are re-verified.
 */
export async function reuseRetainedArtifacts(input: {
  repository: JobRepository;
  staging: ArtifactStaging;
  jobId: string;
  artifactIds: readonly string[];
  resume: { expectedRevision: number; authorizedBy: string };
  context: OperationContext;
}): Promise<readonly ArtifactManifest[]> {
  const job = await input.repository.read(input.jobId);
  if (!job) throw new Error('Job is not available.');
  if (!input.resume.authorizedBy.trim()) throw new ResumeRequired('Resume must be authorized.');
  if (['cancelled', 'paused', 'finished'].includes(job.status.lifecycle))
    throw new ResumeRequired(
      `Job is ${job.status.lifecycle}; resume it explicitly before reusing retained artifacts.`,
    );
  if (job.status.revision !== input.resume.expectedRevision)
    throw new ResumeRequired('Job changed after resume authorization; authorize again.');
  return verifyAcceptedArtifacts(input.repository, input.staging, input.artifactIds, input.context);
}
