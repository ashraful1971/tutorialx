import type {
  BatchRepository,
  QueuedReason,
  ResourceRequirement,
  WorkerCapability,
} from '@tutorialx/contracts';

export interface ActiveAssignment {
  itemId: string;
  workerId: string;
  requirements: ResourceRequirement;
}
export interface ScheduleCandidate {
  itemId: string;
  jobId: string;
  requirements: ResourceRequirement;
  /** Gate decided outside scheduling (missing plan, approval, job wait). Blocked items never consume capacity. */
  blocked: QueuedReason | null;
}
export interface ScheduleInput {
  now: string;
  deadlineAt: string | null;
  concurrency: number;
  stopped: boolean;
  cancelled: boolean;
  budget: { limitUsdMicros: number; usedUsdMicros: number };
  workers: readonly WorkerCapability[];
  active: readonly ActiveAssignment[];
  candidates: readonly ScheduleCandidate[];
}
export interface ScheduleResult {
  assignments: { itemId: string; jobId: string; workerId: string }[];
  queued: { itemId: string; jobId: string; reason: QueuedReason }[];
}

const usd = (micros: number) => `$${(micros / 1_000_000).toFixed(6)}`;

function shortfalls(worker: WorkerCapability, need: ResourceRequirement): string[] {
  const missing: string[] = [];
  if (worker.cpuCores < need.cpuCores)
    missing.push(`${need.cpuCores} CPU cores (worker ${worker.workerId} has ${worker.cpuCores})`);
  if (worker.memoryMiB < need.memoryMiB)
    missing.push(`${need.memoryMiB} MiB RAM (worker ${worker.workerId} has ${worker.memoryMiB})`);
  if (worker.gpuCount < need.gpuCount)
    missing.push(`${need.gpuCount} GPU (worker ${worker.workerId} has ${worker.gpuCount})`);
  if (worker.diskMiB < need.diskMiB)
    missing.push(`${need.diskMiB} MiB disk (worker ${worker.workerId} has ${worker.diskMiB})`);
  if (need.browserFixture && !worker.browserFixtures.includes(need.browserFixture))
    missing.push(`browser fixture ${need.browserFixture} (worker ${worker.workerId} lacks it)`);
  for (const provider of need.providers)
    if (!(provider in worker.providerRates))
      missing.push(`provider ${provider} (worker ${worker.workerId} does not advertise it)`);
  return missing;
}

/**
 * Deterministic admission. Candidates are considered in order; one blocked or unplaceable item never
 * prevents a later independent item from being placed. Reasons name the cause and a next step.
 */
export function scheduleBatch(input: ScheduleInput): ScheduleResult {
  const assignments: ScheduleResult['assignments'] = [];
  const queued: ScheduleResult['queued'] = [];
  const running: ActiveAssignment[] = [...input.active];
  const queue = (candidate: ScheduleCandidate, reason: QueuedReason) =>
    queued.push({ itemId: candidate.itemId, jobId: candidate.jobId, reason });
  let admittedEstimates = 0;
  for (const candidate of input.candidates) {
    if (candidate.blocked) {
      queue(candidate, candidate.blocked);
      continue;
    }
    if (input.cancelled) {
      queue(candidate, {
        code: 'batch-cancelled',
        message: 'The batch was cancelled.',
        action: 'Create a new batch to run this topic.',
      });
      continue;
    }
    if (input.stopped) {
      queue(candidate, {
        code: 'stopped-by-policy',
        message: 'A job failed and the batch failure policy is stop.',
        action: 'Inspect the failed job, then create a new batch with failurePolicy continue.',
      });
      continue;
    }
    if (input.deadlineAt !== null && Date.parse(input.deadlineAt) <= Date.parse(input.now)) {
      queue(candidate, {
        code: 'deadline',
        message: `The batch deadline ${input.deadlineAt} has elapsed.`,
        action: 'Create a new batch with a later deadline.',
      });
      continue;
    }
    if (running.length >= input.concurrency) {
      queue(candidate, {
        code: 'batch-concurrency',
        message: `The batch already has ${running.length} of ${input.concurrency} jobs active.`,
        action: 'Wait for an active job to finish; the next batch.run admits this topic.',
      });
      continue;
    }
    const remaining = input.budget.limitUsdMicros - input.budget.usedUsdMicros - admittedEstimates;
    if (candidate.requirements.estimatedUsdMicros > remaining) {
      queue(candidate, {
        code: 'budget',
        message: `Estimated ${usd(candidate.requirements.estimatedUsdMicros)} exceeds the ${usd(Math.max(0, remaining))} left in the shared batch budget.`,
        action: 'Increase the batch budget in a new batch, or reduce this topic scope.',
      });
      continue;
    }
    const need = candidate.requirements;
    if (input.workers.length === 0) {
      queue(candidate, {
        code: 'no-workers',
        message: 'No unexpired worker has advertised capabilities.',
        action: 'Start a worker and advertise it with worker.advertise.',
      });
      continue;
    }
    const compatible = input.workers.filter((worker) => shortfalls(worker, need).length === 0);
    if (compatible.length === 0) {
      const best = input.workers
        .map((worker) => shortfalls(worker, need))
        .sort((left, right) => left.length - right.length)[0]!;
      queue(candidate, {
        code: 'capability-unavailable',
        message: `No worker supports this job; missing ${best.join('; ')}.`,
        action: 'Advertise a worker with these capabilities, or change the topic requirements.',
      });
      continue;
    }
    if (need.browserFixture) {
      const holder = running.find(
        (entry) => entry.requirements.browserFixture === need.browserFixture,
      );
      if (holder) {
        queue(candidate, {
          code: 'fixture-busy',
          message: `Browser fixture ${need.browserFixture} is in use by item ${holder.itemId}.`,
          action:
            'Wait; fixture jobs run one at a time and this topic is admitted when it is free.',
        });
        continue;
      }
    }
    let placed: WorkerCapability | null = null;
    let busy = '';
    let rateBound = false;
    for (const worker of compatible) {
      const mine = running.filter((entry) => entry.workerId === worker.workerId);
      const used = mine.reduce(
        (sum, entry) => ({
          cpu: sum.cpu + entry.requirements.cpuCores,
          memory: sum.memory + entry.requirements.memoryMiB,
          gpu: sum.gpu + entry.requirements.gpuCount,
          disk: sum.disk + entry.requirements.diskMiB,
        }),
        { cpu: 0, memory: 0, gpu: 0, disk: 0 },
      );
      const blockers: string[] = [];
      if (mine.length >= worker.maxConcurrentJobs)
        blockers.push(
          `worker ${worker.workerId} runs ${mine.length} of ${worker.maxConcurrentJobs} jobs`,
        );
      if (used.cpu + need.cpuCores > worker.cpuCores)
        blockers.push(
          `CPU ${worker.cpuCores - used.cpu} free of ${worker.cpuCores}, needs ${need.cpuCores}`,
        );
      if (used.memory + need.memoryMiB > worker.memoryMiB)
        blockers.push(`RAM ${worker.memoryMiB - used.memory} MiB free, needs ${need.memoryMiB}`);
      if (used.gpu + need.gpuCount > worker.gpuCount)
        blockers.push(`GPU ${worker.gpuCount - used.gpu} free, needs ${need.gpuCount}`);
      if (used.disk + need.diskMiB > worker.diskMiB)
        blockers.push(`disk ${worker.diskMiB - used.disk} MiB free, needs ${need.diskMiB}`);
      for (const provider of need.providers) {
        const inUse = mine.filter((entry) =>
          entry.requirements.providers.includes(provider),
        ).length;
        if (inUse >= worker.providerRates[provider]!) {
          blockers.push(
            `provider ${provider} at its rate limit of ${worker.providerRates[provider]}`,
          );
          rateBound = true;
        }
      }
      if (blockers.length === 0) {
        placed = worker;
        break;
      }
      busy ||= `${worker.workerId}: ${blockers.join(', ')}`;
    }
    if (!placed) {
      queue(
        candidate,
        rateBound
          ? {
              code: 'provider-rate',
              message: `Provider rate limit reached (${busy}).`,
              action: 'Wait for running jobs using the provider to finish.',
            }
          : {
              code: 'resources-busy',
              message: `Compatible workers are busy (${busy}).`,
              action: 'Wait for running jobs to release resources or advertise another worker.',
            },
      );
      continue;
    }
    running.push({ itemId: candidate.itemId, workerId: placed.workerId, requirements: need });
    admittedEstimates += need.estimatedUsdMicros;
    assignments.push({
      itemId: candidate.itemId,
      jobId: candidate.jobId,
      workerId: placed.workerId,
    });
  }
  return { assignments, queued };
}

/** Scopes callers pass to `OperationRepository.begin` so every provider charge is bounded by both limits. */
export function jobUsageScopes(input: {
  jobId: string;
  jobLimitUsdMicros: number;
  batch: { id: string; budgetUsdMicros: number } | null;
}): { id: string; kind: 'job' | 'batch'; limitUsdMicros: number }[] {
  return [
    { id: input.jobId, kind: 'job', limitUsdMicros: input.jobLimitUsdMicros },
    ...(input.batch
      ? [
          {
            id: input.batch.id,
            kind: 'batch' as const,
            limitUsdMicros: input.batch.budgetUsdMicros,
          },
        ]
      : []),
  ];
}

/** Resolve budget scopes for any job, batch member or not, from durable batch membership. */
export async function resolveJobUsageScopes(
  batches: Pick<BatchRepository, 'membership' | 'read'>,
  job: { jobId: string; jobLimitUsdMicros: number },
): Promise<ReturnType<typeof jobUsageScopes>> {
  const member = await batches.membership(job.jobId);
  const batch = member ? await batches.read(member.batchId) : null;
  return jobUsageScopes({
    jobId: job.jobId,
    jobLimitUsdMicros: job.jobLimitUsdMicros,
    batch: batch ? { id: batch.id, budgetUsdMicros: batch.budgetUsdMicros } : null,
  });
}
