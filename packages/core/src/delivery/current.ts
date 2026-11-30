import {
  type CurrentDeliveryPointer,
  currentDeliveryPointerSchema,
  type DeliveryPointerGuard,
  idSchema,
  type JobRepository,
  positiveIntegerSchema,
} from '@tutorialx/contracts';
import {
  type DeliveryPackageStore,
  type DeliveryPackageTarget,
  verifyDeliveryPackage,
} from './package.js';

/** The shared exclusive pointer guard, extended with an atomic read and replacement. */
export interface DeliveryCommitGuard extends DeliveryPointerGuard {
  read(): Promise<unknown | null>;
  /** Replace `output/current.json` atomically and durably; a failure leaves the old pointer. */
  commit(pointer: CurrentDeliveryPointer): Promise<void>;
}

export interface DeliveryCommitStore {
  lock(): Promise<DeliveryCommitGuard>;
}

export interface CurrentDeliveryCommit {
  pointer: CurrentDeliveryPointer;
  /** False when the identical ready pointer was already current. */
  advanced: boolean;
  externalPublishing: 'not-performed';
}

function fail(code: string): never {
  throw new Error(code);
}

/**
 * Advance the current-delivery pointer to complete, verified packages for every approved
 * variant. Package bytes are re-read from storage under the shared guard; any missing,
 * partial, failed, stale, or out-of-scope package leaves the last accepted pointer untouched.
 */
export async function commitCurrentDelivery(input: {
  repository: Pick<JobRepository, 'read' | 'plans'>;
  store: DeliveryPackageStore;
  pointers: DeliveryCommitStore;
  jobId: string;
  jobRevision: number;
  planRevision: number;
  packages: readonly DeliveryPackageTarget[];
}): Promise<CurrentDeliveryCommit> {
  const jobId = idSchema.parse(input.jobId);
  const jobRevision = positiveIntegerSchema.parse(input.jobRevision);
  const planRevision = positiveIntegerSchema.parse(input.planRevision);
  const job = await input.repository.read(jobId);
  if (!job || job.status.revision !== jobRevision) fail('DELIVERY_JOB_REVISION_CONFLICT');
  if (job.status.lifecycle === 'cancelled' || job.status.lifecycle === 'failed')
    fail('DELIVERY_JOB_NOT_COMMITTABLE');
  const plans = await input.repository.plans(jobId);
  const plan = plans.find((candidate) => candidate.revision === planRevision);
  if (!plan) fail('DELIVERY_PLAN_MISSING');
  if (plans.some((candidate) => candidate.revision > planRevision))
    fail('DELIVERY_PLAN_SUPERSEDED');

  // Exactly one package per approved variant; a partial set is never exposed as current.
  const requested = new Map(input.packages.map((item) => [item.variantId, item]));
  const variants = plan.effective.settings.variants.map((variant) => variant.id);
  if (
    requested.size !== input.packages.length ||
    requested.size !== variants.length ||
    variants.some((id) => !requested.has(id))
  )
    fail('DELIVERY_VARIANTS_INCOMPLETE');
  const ordered = variants.map((id) => requested.get(id)!);

  const guard = await input.pointers.lock();
  try {
    const manifestIds: string[] = [];
    for (const target of ordered) {
      const manifest = await verifyDeliveryPackage(input.store, target, {
        jobId,
        planId: plan.id,
        planRevision,
      });
      manifestIds.push(manifest.id);
    }
    const raw = await guard.read();
    const previous = raw === null ? null : currentDeliveryPointerSchema.parse(raw);
    if (previous) {
      if (previous.jobId !== jobId) fail('DELIVERY_POINTER_CONFLICT');
      if (previous.jobRevision > jobRevision) fail('DELIVERY_POINTER_STALE');
      if (previous.status === 'ready' && previous.jobRevision === jobRevision) {
        if (JSON.stringify(previous.manifestIds) !== JSON.stringify(manifestIds))
          fail('DELIVERY_POINTER_CONFLICT');
        return { pointer: previous, advanced: false, externalPublishing: 'not-performed' };
      }
    }
    const pointer = currentDeliveryPointerSchema.parse({
      schemaVersion: 1,
      jobId,
      jobRevision,
      status: 'ready',
      manifestIds,
    });
    await guard.commit(pointer);
    return { pointer, advanced: true, externalPublishing: 'not-performed' };
  } finally {
    await guard.release();
  }
}
