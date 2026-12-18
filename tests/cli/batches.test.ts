import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createLocalWorkspaceLayout, createSqlitePersistence } from '@tutorialx/adapters';
import { type ActionResponse, canonicalJson, type JsonObject } from '@tutorialx/contracts';
import { resolveJobUsageScopes } from '@tutorialx/core';
import { afterEach, describe, expect, it } from 'vitest';
import { createActionService } from '../../packages/cli/src/index.js';

const roots: string[] = [];
const key = (name: string) => createHash('sha256').update(name).digest('hex');
const data = (response: ActionResponse): JsonObject => {
  if (response.status !== 'ok') throw new Error(JSON.stringify(response));
  return response.data;
};
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function setup(principalRole: 'operator' | 'creative' = 'operator') {
  const directory = await mkdtemp(resolve(tmpdir(), 'tutorialx-batch-'));
  roots.push(directory);
  let counter = 0;
  const call = (
    action: string,
    params: JsonObject = {},
    revision: number | null = null,
    identity: string | null = null,
  ) =>
    createActionService({
      projectDirectory: directory,
      authority: {
        actorId: 'test_operator',
        actions: ['*'],
        roles: ['researcher', 'writer-director', 'reviewer', 'repair'],
        principalRole,
      },
    }).execute({
      apiVersion: 1,
      requestId: `request_${counter++}`,
      action,
      params,
      expectedRevision: revision,
      idempotencyKey: identity ? key(identity) : null,
    });
  data(await call('workspace.init'));
  return { directory, call };
}

/** Submit research and a plan through public actions so the job is awaiting approval. */
async function prepare(call: Awaited<ReturnType<typeof setup>>['call'], jobId: string) {
  const tag = jobId.slice(4, 20);
  const source = data(
    await call(
      'source.create',
      {
        jobId,
        source: {
          input: { kind: 'text', text: 'TutorialX documents a supplied claim.' },
          attribution: {
            origin: 'operator',
            license: null,
            requiredText: null,
            usage: 'permitted',
          },
        },
      },
      1,
      `source-${jobId}`,
    ),
  ).source as JsonObject;
  const evidence = {
    schemaVersion: 1,
    id: `evidence_${tag}`,
    createdAt: new Date().toISOString(),
    jobId,
    sourceId: source.id!,
    sourceHash: source.contentHash!,
    locator: { kind: 'whole' },
    claim: 'A supplied claim',
    extract: 'This is a supplied claim.',
    status: 'supplied',
    artifactIds: [],
    limitations: [],
  };
  const report = {
    schemaVersion: 1,
    id: `report_${tag}`,
    createdAt: new Date().toISOString(),
    jobId,
    basedOnRevision: 2,
    sourceIds: [source.id!],
    evidenceIds: [`evidence_${tag}`],
    summary: 'A supplied claim.',
    blockers: [],
  };
  data(
    await call(
      'job.submit',
      { jobId, kind: 'research', report, evidence: [evidence] },
      2,
      `research-${jobId}`,
    ),
  );
  const context = data(await call('job.context', { jobId, role: 'writer-director' }));
  const plan = {
    schemaVersion: 1,
    id: `plan_${tag}`,
    createdAt: new Date().toISOString(),
    jobId,
    revision: 1,
    basedOnJobRevision: 3,
    researchReportId: `report_${tag}`,
    evidenceDigest: createHash('sha256')
      .update(canonicalJson({ evidence: [evidence] }))
      .digest('hex'),
    effective: context.effective!,
    scenes: [
      {
        id: 'scene_one',
        title: 'Intro',
        narration: 'A supplied claim.',
        intent: 'Explain the supplied claim',
        evidenceIds: [`evidence_${tag}`],
        visual: { kind: 'text', headline: 'Claim', body: 'A supplied claim.' },
        estimatedDurationUs: 5_000_000,
        transition: 'cut',
        variantFraming: {},
      },
    ],
    costEstimate: { expectedUsdMicros: 0, upperBoundUsdMicros: 0, uncertainty: [] },
    limitations: [],
  };
  data(await call('job.submit', { jobId, kind: 'plan', plan }, 3, `plan-${jobId}`));
}
const approve = async (call: Awaited<ReturnType<typeof setup>>['call'], jobId: string) =>
  data(
    await call(
      'plan.approve',
      { jobId, planRevision: 1, decision: 'approve' },
      4,
      `approve-${jobId}`,
    ),
  );

const worker = {
  workerId: 'worker_local',
  cpuCores: 4,
  memoryMiB: 8192,
  gpuCount: 0,
  diskMiB: 100_000,
  maxConcurrentJobs: 4,
  browserFixtures: [],
  providerRates: {},
};
const topics = [
  {
    key: 'install',
    title: 'Install the plugin',
    topic: 'Explain installation',
    requirements: { estimatedUsdMicros: 300 },
  },
  {
    key: 'configure',
    title: 'Configure the plugin',
    topic: 'Explain configuration',
    requirements: { estimatedUsdMicros: 300 },
  },
  { key: 'missing', title: 'Undocumented feature', topic: 'No evidence exists yet' },
  { key: 'narrate', title: 'GPU narration', topic: 'Needs a GPU', requirements: { gpuCount: 1 } },
  {
    key: 'premium',
    title: 'Premium tour',
    topic: 'Expensive',
    requirements: { estimatedUsdMicros: 5000 },
  },
];
const byKey = (items: JsonObject[], itemKey: string) => items.find((item) => item.key === itemKey)!;

describe('batch actions', () => {
  it('imports idempotently from JSON, CSV, and agent submissions', async () => {
    const { call } = await setup();
    const params = {
      batchId: 'batch_import',
      source: { format: 'agent', items: topics },
      budgetUsdMicros: 1000,
      concurrency: 5,
    };
    const first = data(await call('batch.create', params, null, 'one'));
    expect((first.created as unknown[]).length).toBe(5);
    expect(first.jobsCreated).toBe(5);
    const rerun = data(await call('batch.create', params, null, 'two'));
    expect(rerun).toMatchObject({ replayed: true, jobsCreated: 0, version: 1 });
    expect((rerun.created as unknown[]).length).toBe(0);
    const jobs = data(await call('job.list', { limit: 100 })).items as unknown[];
    expect(jobs).toHaveLength(5);
    // Same topics supplied as JSON text and CSV text are the same identities when keys match.
    const json = data(
      await call(
        'batch.create',
        { ...params, source: { format: 'json', json: JSON.stringify(topics) } },
        null,
        'three',
      ),
    );
    expect(json.replayed).toBe(true);
    const csv = data(
      await call(
        'batch.create',
        {
          batchId: 'batch_csv',
          source: {
            format: 'csv',
            csv: 'key,title,topic\nalpha,Alpha,About alpha\nbeta,Beta,About beta\n',
          },
          budgetUsdMicros: 10,
        },
        null,
        'csv',
      ),
    );
    expect((csv.created as unknown[]).length).toBe(2);
    expect(
      (await call('batch.create', { ...params, budgetUsdMicros: 2 }, null, 'conflict')).status,
    ).toBe('error');
    const bad = await call(
      'batch.create',
      { ...params, batchId: 'batch_bad', source: { format: 'csv', csv: 'title\nx' } },
      null,
      'bad',
    );
    expect(bad.status === 'error' && bad.error.code).toBe('INVALID_INPUT');
    expect(data(await call('batch.list', {})).items).toHaveLength(2);
  });

  it('runs a mixed five-topic batch with independent outcomes under a constrained shared budget', async () => {
    const { call, directory } = await setup();
    const created = data(
      await call(
        'batch.create',
        {
          batchId: 'batch_mixed',
          source: { format: 'agent', items: topics },
          budgetUsdMicros: 1000,
          concurrency: 5,
        },
        null,
        'mixed',
      ),
    );
    const ids = Object.fromEntries(
      (created.created as JsonObject[]).map((item) => [String(item.key), String(item.jobId)]),
    );
    for (const name of ['install', 'configure', 'narrate', 'premium'])
      await prepare(call, ids[name]!);
    data(await call('worker.advertise', { worker }, null, 'worker'));
    // Review policy: nothing prepared may start before an operator approves its exact plan.
    let preview = data(
      await call('batch.run', { batchId: 'batch_mixed', dryRun: true }, null, 'dry'),
    );
    expect(preview.dispatched).toEqual([]);
    const reasons = (preview.queued as JsonObject[]).map(
      (entry) => (entry.reason as JsonObject).code,
    );
    expect(reasons.filter((code) => code === 'awaiting-approval')).toHaveLength(4);
    expect(reasons).toContain('awaiting-plan');
    for (const name of ['install', 'configure', 'narrate', 'premium'])
      await approve(call, ids[name]!);

    const ran = data(await call('batch.run', { batchId: 'batch_mixed' }, null, 'run'));
    expect((ran.dispatched as JsonObject[]).map((entry) => entry.jobId).sort()).toEqual(
      [ids.install, ids.configure].sort(),
    );
    const queued = Object.fromEntries(
      (ran.queued as JsonObject[]).map((entry) => [
        String(entry.jobId),
        (entry.reason as JsonObject).code,
      ]),
    );
    expect(queued).toEqual({
      [ids.missing!]: 'awaiting-plan',
      [ids.narrate!]: 'capability-unavailable',
      [ids.premium!]: 'budget',
    });

    // Shared durable budget: both running jobs reserve against one batch ceiling.
    const layout = createLocalWorkspaceLayout(directory);
    const workspace = (await layout.readConfiguration())!;
    const { workspaceDatabase } = await import('../../packages/cli/src/files.js');
    const persistence = await createSqlitePersistence({
      filename: await workspaceDatabase(directory),
      workspaceId: workspace.id,
      now: () => new Date().toISOString(),
    });
    await persistence.repository.initialize();
    try {
      const reserve = async (name: string, id: string, usd: number) =>
        persistence.coordinator.reserveUsage({
          id: `reservation_${id}`,
          operationId: `operation_${id}`,
          scopes: await resolveJobUsageScopes(persistence.batches, {
            jobId: ids[name]!,
            jobLimitUsdMicros: 900,
          }),
          reservedUsdMicros: usd,
          actualUsdMicros: null,
          state: 'reserved',
        });
      await reserve('install', 'install_one', 600);
      await expect(reserve('configure', 'configure_big', 600)).rejects.toThrow(/budget/);
      await reserve('configure', 'configure_small', 300);
      await persistence.coordinator.settleUsage('reservation_install_one', 550);
      expect(await persistence.coordinator.usage('batch_mixed')).toEqual({
        reservedUsdMicros: 300,
        actualUsdMicros: 550,
      });
      // One topic fails; its sibling and the waiting topics are unaffected.
      const failed = (await persistence.repository.read(ids.install!))!;
      const mutation = {
        jobId: ids.install!,
        expectedRevision: failed.status.revision,
        job: {
          brief: failed.brief,
          status: {
            ...failed.status,
            revision: failed.status.revision + 1,
            lifecycle: 'failed' as const,
          },
        },
        fence: null,
        attempts: [],
        artifacts: [],
        plans: [],
        approvals: [],
        operations: [],
        events: [],
        dispatch: [],
      } satisfies Parameters<typeof persistence.repository.commit>[0];
      await persistence.repository.commit(mutation);
    } finally {
      await persistence.repository.close();
    }
    const shown = data(await call('batch.show', { batchId: 'batch_mixed' }));
    expect(shown.state).toBe('running');
    expect(shown.counts).toMatchObject({ failed: 1, queued: 1, waiting: 1, ready: 2 });
    expect(shown.budget).toMatchObject({ limitUsdMicros: 1000, remainingUsdMicros: 150 });
    const items = shown.items as JsonObject[];
    expect(byKey(items, 'install').state).toBe('failed');
    expect(byKey(items, 'configure')).toMatchObject({
      state: 'queued',
      assignedWorkerId: 'worker_local',
    });
    expect((byKey(items, 'premium').queuedReason as JsonObject).code).toBe('budget');
    // Re-running admits nothing new and does not start the running sibling twice.
    const again = data(await call('batch.run', { batchId: 'batch_mixed' }, null, 'run-again'));
    expect(again.dispatched).toEqual([]);
  });

  it('lets an autonomous batch approve the exact plan at admission and cancel unfinished jobs', async () => {
    const { call } = await setup();
    const created = data(
      await call(
        'batch.create',
        {
          batchId: 'batch_auto',
          policy: 'autonomous',
          source: { format: 'agent', items: topics.slice(0, 2) },
          budgetUsdMicros: 1000,
          concurrency: 1,
        },
        null,
        'auto',
      ),
    );
    const ids = (created.created as JsonObject[]).map((item) => String(item.jobId));
    for (const id of ids) await prepare(call, id);
    data(await call('worker.advertise', { worker }, null, 'worker'));
    const ran = data(await call('batch.run', { batchId: 'batch_auto' }, null, 'run'));
    expect(ran.dispatched).toHaveLength(1);
    expect((ran.queued as JsonObject[])[0]!.reason).toMatchObject({ code: 'batch-concurrency' });
    const cancelled = data(await call('batch.cancel', { batchId: 'batch_auto' }, null, 'cancel'));
    expect(cancelled.cancelledJobs).toHaveLength(2);
    const shown = data(await call('batch.show', { batchId: 'batch_auto' }));
    expect(shown.state).toBe('cancelled');
    expect((await call('batch.run', { batchId: 'batch_auto' }, null, 'after')).status).toBe(
      'error',
    );
  });

  it('stops unstarted topics when the failure policy is stop', async () => {
    const { call, directory } = await setup();
    const created = data(
      await call(
        'batch.create',
        {
          batchId: 'batch_stop',
          failurePolicy: 'stop',
          source: { format: 'agent', items: topics.slice(0, 2) },
          budgetUsdMicros: 1000,
        },
        null,
        'stop',
      ),
    );
    const ids = (created.created as JsonObject[]).map((item) => String(item.jobId));
    const workspace = (await createLocalWorkspaceLayout(directory).readConfiguration())!;
    const { workspaceDatabase } = await import('../../packages/cli/src/files.js');
    const persistence = await createSqlitePersistence({
      filename: await workspaceDatabase(directory),
      workspaceId: workspace.id,
      now: () => new Date().toISOString(),
    });
    await persistence.repository.initialize();
    try {
      const record = (await persistence.repository.read(ids[0]!))!;
      await persistence.repository.commit({
        jobId: ids[0]!,
        expectedRevision: record.status.revision,
        job: {
          brief: record.brief,
          status: { ...record.status, revision: record.status.revision + 1, lifecycle: 'failed' },
        },
        fence: null,
        attempts: [],
        artifacts: [],
        plans: [],
        approvals: [],
        operations: [],
        events: [],
        dispatch: [],
      });
    } finally {
      await persistence.repository.close();
    }
    data(await call('worker.advertise', { worker }, null, 'worker'));
    const ran = data(await call('batch.run', { batchId: 'batch_stop' }, null, 'run'));
    expect(ran.dispatched).toEqual([]);
    const shown = data(await call('batch.show', { batchId: 'batch_stop' }));
    expect(shown.state).toBe('stopped');
    expect(shown.counts).toMatchObject({ failed: 1, skipped: 1 });
  });

  it('requires operator authority for dispatch, cancellation, and autonomy', async () => {
    const { call } = await setup('creative');
    const params = {
      batchId: 'batch_denied',
      source: { format: 'agent', items: topics.slice(0, 1) },
      budgetUsdMicros: 5,
    };
    expect(data(await call('batch.create', params, null, 'a')).totalItems).toBe(1);
    const denied = async (action: string, extra: JsonObject = {}) => {
      const response = await call(
        action,
        { batchId: 'batch_denied', ...extra },
        null,
        `d-${action}`,
      );
      expect(response.status === 'error' && response.error.code).toBe('POLICY_DENIED');
    };
    await denied('batch.run');
    await denied('batch.cancel');
    const auto = await call(
      'batch.create',
      { ...params, batchId: 'batch_auto2', policy: 'autonomous' },
      null,
      'b',
    );
    expect(auto.status === 'error' && auto.error.code).toBe('POLICY_DENIED');
    const advertise = await call('worker.advertise', { worker }, null, 'w');
    expect(advertise.status === 'error' && advertise.error.code).toBe('POLICY_DENIED');
  });
});
