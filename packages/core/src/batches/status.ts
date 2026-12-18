import type { BatchRecord, JobRecord, QueuedReason } from '@tutorialx/contracts';

export type ItemState =
  | 'waiting'
  | 'ready'
  | 'queued'
  | 'running'
  | 'paused'
  | 'succeeded'
  | 'needs-attention'
  | 'failed'
  | 'cancelled'
  | 'skipped';

export interface ItemStatus {
  itemId: string;
  key: string;
  jobId: string;
  state: ItemState;
  waitReason: string | null;
  assignedWorkerId: string | null;
  completedStages: number;
  totalStages: number;
  queuedReason: QueuedReason | null;
}
export type BatchState =
  | 'waiting'
  | 'running'
  | 'completed'
  | 'completed-with-failures'
  | 'stopped'
  | 'cancelled';
export interface BatchStatus {
  batchId: string;
  state: BatchState;
  policy: BatchRecord['policy'];
  counts: Record<ItemState, number>;
  progress: { completedStages: number; totalStages: number };
  budget: {
    limitUsdMicros: number;
    reservedUsdMicros: number;
    actualUsdMicros: number;
    remainingUsdMicros: number;
  };
  deadlineAt: string | null;
  items: ItemStatus[];
}

const TERMINAL: ReadonlySet<ItemState> = new Set([
  'succeeded',
  'needs-attention',
  'failed',
  'cancelled',
  'skipped',
]);

export function itemState(
  item: BatchRecord['items'][number],
  job: JobRecord | undefined,
): ItemState {
  if (item.skippedReason) return 'skipped';
  if (!job) return 'waiting';
  const { lifecycle, delivery } = job.status;
  if (lifecycle === 'finished') return delivery === 'ready' ? 'succeeded' : 'needs-attention';
  if (lifecycle === 'failed') return 'failed';
  if (lifecycle === 'cancelled') return 'cancelled';
  if (lifecycle === 'paused') return 'paused';
  if (lifecycle === 'running') return 'running';
  if (lifecycle === 'queued') return item.dispatchedAt ? 'queued' : 'ready';
  return 'waiting';
}

/** Aggregate view derived only from authoritative job records and usage. Items never infect each other. */
export function summarizeBatch(input: {
  batch: BatchRecord;
  jobs: ReadonlyMap<string, JobRecord>;
  usage: { reservedUsdMicros: number; actualUsdMicros: number };
  queued?: ReadonlyMap<string, QueuedReason>;
}): BatchStatus {
  const counts: Record<ItemState, number> = {
    waiting: 0,
    ready: 0,
    queued: 0,
    running: 0,
    paused: 0,
    succeeded: 0,
    'needs-attention': 0,
    failed: 0,
    cancelled: 0,
    skipped: 0,
  };
  let completed = 0;
  let total = 0;
  const items = input.batch.items.map((item): ItemStatus => {
    const job = input.jobs.get(item.jobId);
    const state = itemState(item, job);
    counts[state]++;
    completed += job?.status.completedStages ?? 0;
    total += job?.status.totalStages ?? 0;
    return {
      itemId: item.itemId,
      key: item.key,
      jobId: item.jobId,
      state,
      waitReason: job?.status.lifecycle === 'waiting' ? job.status.waitReason : null,
      assignedWorkerId: ['queued', 'running'].includes(state) ? item.assignedWorkerId : null,
      completedStages: job?.status.completedStages ?? 0,
      totalStages: job?.status.totalStages ?? 0,
      queuedReason: input.queued?.get(item.itemId) ?? null,
    };
  });
  const active = counts.running + counts.queued;
  const all = items.every((entry) => TERMINAL.has(entry.state));
  let state: BatchState;
  if (input.batch.cancelledAt && active === 0) state = 'cancelled';
  else if (all)
    state =
      counts.succeeded === items.length
        ? 'completed'
        : counts.skipped > 0
          ? 'stopped'
          : 'completed-with-failures';
  else if (active > 0) state = 'running';
  else if (input.batch.failurePolicy === 'stop' && counts.failed > 0) state = 'stopped';
  else state = 'waiting';
  const used = input.usage.reservedUsdMicros + input.usage.actualUsdMicros;
  return {
    batchId: input.batch.id,
    state,
    policy: input.batch.policy,
    counts,
    progress: { completedStages: completed, totalStages: total },
    budget: {
      limitUsdMicros: input.batch.budgetUsdMicros,
      reservedUsdMicros: input.usage.reservedUsdMicros,
      actualUsdMicros: input.usage.actualUsdMicros,
      remainingUsdMicros: Math.max(0, input.batch.budgetUsdMicros - used),
    },
    deadlineAt: input.batch.deadlineAt,
    items,
  };
}
