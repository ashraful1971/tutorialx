import { createHash } from 'node:crypto';
import {
  type BatchCreateInput,
  batchCreateInputSchema,
  canonicalJson,
  type JobRecord,
  type JsonObject,
  type WorkerCapability,
} from '@tutorialx/contracts';
import {
  BatchImportError,
  batchJobId,
  normalizeBatchItems,
  parseTopicCsv,
  parseTopicJson,
  planBatchCreate,
  resolveJobUsageScopes,
  type ScheduleCandidate,
  scheduleBatch,
  summarizeBatch,
} from '@tutorialx/core';
import { describe, expect, it } from 'vitest';

const identity = {
  fingerprint: (value: JsonObject) =>
    createHash('sha256').update(canonicalJson(value)).digest('hex'),
  now: () => '2026-11-11T10:00:00.000Z',
};
const input = (overrides: Record<string, unknown> = {}): BatchCreateInput =>
  batchCreateInputSchema.parse({
    batchId: 'batch_demo',
    source: { format: 'agent', items: [{ title: 'Placeholder', topic: 'x' }] },
    budgetUsdMicros: 1000,
    ...overrides,
  });
const plan = (
  topics: Parameters<typeof normalizeBatchItems>[1],
  settings = input(),
  existing = null as ReturnType<typeof planBatchCreate>['record'] | null,
) =>
  planBatchCreate(settings, normalizeBatchItems(settings, topics, identity), existing, {
    workspaceId: 'workspace_demo',
    identity,
  });

describe('batch manifests', () => {
  it('parses quoted CSV with requirements and rejects unknown columns', () => {
    const topics = parseTopicCsv(
      'key,title,topic,providers,browser_fixture,gpu_count,overrides\r\n' +
        'a,"Install, configure","Explain ""install""\nsecond line",speech;vision,wp-demo,1,"{""language"":""fr""}"\n',
    );
    expect(topics).toHaveLength(1);
    expect(topics[0]).toMatchObject({
      key: 'a',
      title: 'Install, configure',
      topic: 'Explain "install"\nsecond line',
      requirements: { providers: ['speech', 'vision'], browserFixture: 'wp-demo', gpuCount: 1 },
      overrides: { language: 'fr' },
    });
    expect(() => parseTopicCsv('title,topic,colour\nA,B,C')).toThrow(BatchImportError);
    expect(() => parseTopicCsv('title,topic\n')).toThrow(/no topics/);
  });

  it('accepts JSON arrays and wrapped item lists', () => {
    expect(parseTopicJson('[{"title":"A","topic":"B"}]')).toHaveLength(1);
    expect(parseTopicJson('{"items":[{"title":"A","topic":"B"}]}')).toHaveLength(1);
    expect(() => parseTopicJson('{"items":[{"title":"A"}]}')).toThrow(/invalid/);
  });

  it('assigns stable identities and merges shared defaults under per-item overrides', () => {
    const settings = input({ defaults: { language: 'de', brand: { name: 'Shared' } } });
    const result = plan(
      [
        { title: 'One', topic: 't', overrides: { language: 'es' } },
        { title: 'Two', topic: 't' },
      ],
      settings,
    );
    const again = plan(
      [
        { title: 'Two', topic: 't' },
        { title: 'One', topic: 't', overrides: { language: 'es' } },
      ],
      settings,
    );
    const ids = (value: typeof result) => value.record.items.map((item) => item.jobId).sort();
    expect(ids(result)).toEqual(ids(again));
    expect(result.record.items[0]!.brief.overrides).toMatchObject({
      language: 'es',
      brand: { name: 'Shared' },
    });
    expect(result.record.items[1]!.brief.overrides).toMatchObject({ language: 'de' });
    expect(result.record.items[0]!.jobId).toBe(
      batchJobId(identity, 'workspace_demo', 'batch_demo', result.record.items[0]!.itemId),
    );
  });

  it('makes reruns idempotent and handles duplicates explicitly', () => {
    const topics = [
      { title: 'One', topic: 't' },
      { title: 'Two', topic: 't' },
    ];
    const first = plan(topics);
    expect(first.create).toHaveLength(2);
    const rerun = plan(topics, input(), first.record);
    expect(rerun.create).toHaveLength(0);
    expect(rerun.replayed).toBe(true);
    expect(rerun.record.version).toBe(first.record.version);
    // Partially new submission with reject policy refuses before creating anything.
    expect(() => plan([...topics, { title: 'Three', topic: 't' }], input(), first.record)).toThrow(
      /already in this batch/,
    );
    const skipping = input({ duplicates: 'skip-existing' });
    const base = plan(topics, skipping);
    const extended = plan([...topics, { title: 'Three', topic: 't' }], skipping, base.record);
    expect(extended.create.map((item) => item.key)).toEqual(['three']);
    expect(extended.record.version).toBe(2);
    // Repeats inside one submission.
    expect(() => plan([...topics, topics[0]!])).toThrow(BatchImportError);
    expect(plan([...topics, topics[0]!], skipping).repeated).toEqual(['one']);
    // Same key, different content is never silently merged.
    expect(() => plan([topics[0]!, { title: 'One', topic: 'different' }], skipping)).toThrow(
      /differ/,
    );
    expect(() => plan([{ title: 'One', topic: 'changed' }], skipping, base.record)).toThrow(
      /different content/,
    );
    expect(() => plan(topics, input({ budgetUsdMicros: 5 }), first.record)).toThrow(
      /different shared settings/,
    );
  });
});

const worker = (overrides: Partial<WorkerCapability> = {}): WorkerCapability => ({
  workerId: 'worker_a',
  advertisedAt: '2026-11-11T10:00:00.000Z',
  expiresAt: '2026-11-11T11:00:00.000Z',
  cpuCores: 4,
  memoryMiB: 8192,
  gpuCount: 0,
  diskMiB: 100_000,
  maxConcurrentJobs: 4,
  browserFixtures: ['wp-demo'],
  providerRates: { speech: 1 },
  ...overrides,
});
const need = (overrides: Record<string, unknown> = {}) => ({
  cpuCores: 1,
  memoryMiB: 1024,
  gpuCount: 0,
  diskMiB: 1024,
  browserFixture: null,
  providers: [] as string[],
  estimatedUsdMicros: 0,
  ...overrides,
});
const candidate = (
  itemId: string,
  requirements = need(),
  blocked: ScheduleCandidate['blocked'] = null,
): ScheduleCandidate => ({
  itemId,
  jobId: `job_${itemId}`,
  requirements,
  blocked,
});
const base = {
  now: '2026-11-11T10:00:00.000Z',
  deadlineAt: null as string | null,
  concurrency: 10,
  stopped: false,
  cancelled: false,
  budget: { limitUsdMicros: 1000, usedUsdMicros: 0 },
  active: [] as Parameters<typeof scheduleBatch>[0]['active'],
};

describe('capability scheduling', () => {
  it('serializes conflicting browser fixtures while independent jobs run', () => {
    const result = scheduleBatch({
      ...base,
      workers: [worker()],
      candidates: [
        candidate('a', need({ browserFixture: 'wp-demo' })),
        candidate('b', need({ browserFixture: 'wp-demo' })),
        candidate('c'),
      ],
    });
    expect(result.assignments.map((entry) => entry.itemId)).toEqual(['a', 'c']);
    expect(result.queued[0]).toMatchObject({ itemId: 'b', reason: { code: 'fixture-busy' } });
    // Still serialized against a job already running on another worker.
    const later = scheduleBatch({
      ...base,
      workers: [worker(), worker({ workerId: 'worker_b' })],
      active: [
        { itemId: 'a', workerId: 'worker_a', requirements: need({ browserFixture: 'wp-demo' }) },
      ],
      candidates: [candidate('b', need({ browserFixture: 'wp-demo' }))],
    });
    expect(later.queued[0]!.reason.code).toBe('fixture-busy');
  });

  it('keeps incompatible assignments queued with actionable reasons', () => {
    const reason = (requirements: ReturnType<typeof need>, workers = [worker()]) =>
      scheduleBatch({ ...base, workers, candidates: [candidate('x', requirements)] }).queued[0]!
        .reason;
    expect(reason(need({ gpuCount: 1 }))).toMatchObject({
      code: 'capability-unavailable',
      message: expect.stringContaining('1 GPU (worker worker_a has 0)'),
    });
    expect(reason(need({ browserFixture: 'other' })).message).toContain('browser fixture other');
    expect(reason(need({ providers: ['vision'] })).message).toContain('provider vision');
    expect(reason(need({ memoryMiB: 99_999 })).message).toContain('RAM');
    expect(reason(need(), [])).toMatchObject({ code: 'no-workers' });
    expect(reason(need({ cpuCores: 5 })).action).toContain('Advertise');
  });

  it('enforces CPU, RAM, GPU, disk, worker slots and provider rates', () => {
    const small = worker({ cpuCores: 2, memoryMiB: 2048, providerRates: { speech: 1 } });
    const result = scheduleBatch({
      ...base,
      workers: [small],
      candidates: [
        candidate('a', need({ providers: ['speech'] })),
        candidate('b', need({ providers: ['speech'] })),
        candidate('c', need({ cpuCores: 2 })),
        candidate('d'),
      ],
    });
    expect(result.assignments.map((entry) => entry.itemId)).toEqual(['a', 'd']);
    expect(
      Object.fromEntries(result.queued.map((entry) => [entry.itemId, entry.reason.code])),
    ).toEqual({
      b: 'provider-rate',
      c: 'resources-busy',
    });
  });

  it('applies concurrency, deadline, shared budget, stop and cancel without blocking independents', () => {
    const run = (
      overrides: Partial<typeof base> & Record<string, unknown>,
      list: ScheduleCandidate[],
    ) => scheduleBatch({ ...base, workers: [worker()], ...overrides, candidates: list });
    expect(run({ concurrency: 1 }, [candidate('a'), candidate('b')]).queued[0]!.reason.code).toBe(
      'batch-concurrency',
    );
    expect(run({ deadlineAt: base.now }, [candidate('a')]).queued[0]!.reason.code).toBe('deadline');
    expect(run({ stopped: true }, [candidate('a')]).queued[0]!.reason.code).toBe(
      'stopped-by-policy',
    );
    expect(run({ cancelled: true }, [candidate('a')]).queued[0]!.reason.code).toBe(
      'batch-cancelled',
    );
    const budget = run({}, [
      candidate('a', need({ estimatedUsdMicros: 600 })),
      candidate('b', need({ estimatedUsdMicros: 600 })),
      candidate('c', need({ estimatedUsdMicros: 300 })),
    ]);
    expect(budget.assignments.map((entry) => entry.itemId)).toEqual(['a', 'c']);
    expect(budget.queued[0]).toMatchObject({ itemId: 'b', reason: { code: 'budget' } });
    const blocked = run({}, [
      candidate('a', need(), {
        code: 'awaiting-plan',
        message: 'x',
        action: 'y',
      }),
      candidate('b'),
    ]);
    expect(blocked.assignments.map((entry) => entry.itemId)).toEqual(['b']);
  });
});

describe('aggregate status and shared scopes', () => {
  const batch = plan([
    { title: 'One', topic: 't' },
    { title: 'Two', topic: 't' },
    { title: 'Three', topic: 't' },
  ]).record;
  const job = (
    index: number,
    lifecycle: JobRecord['status']['lifecycle'],
    delivery: JobRecord['status']['delivery'] = null,
  ) =>
    ({
      brief: {} as JobRecord['brief'],
      status: {
        jobId: batch.items[index]!.jobId,
        revision: 2,
        lifecycle,
        waitReason: lifecycle === 'waiting' ? 'input' : null,
        delivery,
        completedStages: 1,
        totalStages: 2,
      },
    }) satisfies JobRecord;

  it('reports independent outcomes and a failed item does not change its siblings', () => {
    const jobs = new Map([
      [batch.items[0]!.jobId, job(0, 'finished', 'ready')],
      [batch.items[1]!.jobId, job(1, 'failed')],
      [batch.items[2]!.jobId, job(2, 'running')],
    ]);
    const status = summarizeBatch({
      batch,
      jobs,
      usage: { reservedUsdMicros: 100, actualUsdMicros: 200 },
    });
    expect(status.state).toBe('running');
    expect(status.counts).toMatchObject({ succeeded: 1, failed: 1, running: 1 });
    expect(status.budget.remainingUsdMicros).toBe(700);
    expect(status.progress).toEqual({ completedStages: 3, totalStages: 6 });
    jobs.set(batch.items[2]!.jobId, job(2, 'finished', 'ready'));
    expect(
      summarizeBatch({ batch, jobs, usage: { reservedUsdMicros: 0, actualUsdMicros: 0 } }).state,
    ).toBe('completed-with-failures');
  });

  it('resolves job and shared batch scopes from durable membership', async () => {
    const scopes = await resolveJobUsageScopes(
      {
        membership: async (jobId) =>
          jobId === 'job_member' ? { batchId: 'batch_demo', itemId: 'item_x' } : null,
        read: async () => batch,
      },
      { jobId: 'job_member', jobLimitUsdMicros: 400 },
    );
    expect(scopes).toEqual([
      { id: 'job_member', kind: 'job', limitUsdMicros: 400 },
      { id: 'batch_demo', kind: 'batch', limitUsdMicros: 1000 },
    ]);
    expect(
      await resolveJobUsageScopes(
        { membership: async () => null, read: async () => null },
        { jobId: 'job_solo', jobLimitUsdMicros: 5 },
      ),
    ).toHaveLength(1);
  });
});
