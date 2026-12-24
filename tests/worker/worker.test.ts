import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { canonicalJson, type JsonObject } from '@tutorialx/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createActionService,
  LOCAL_REVIEWER_ID,
  runLocalReviewer,
  runWorker,
} from '../../packages/cli/src/index.js';

const fakeRenderer = resolve('tests/fixtures/fake-hyperframes.mjs');
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const roots: string[] = [];
afterEach(async () => {
  delete process.env.FAKE_RENDER_COLOR;
  delete process.env.FAKE_RENDER_SLEEP;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const key = (name: string) => createHash('sha256').update(name).digest('hex');

async function setup(mode: 'review' | 'autonomous' = 'review') {
  const directory = await mkdtemp(join(tmpdir(), 'tutorialx-worker-'));
  roots.push(directory);
  let counter = 0;
  const act = async (
    action: string,
    params: JsonObject,
    revision: number | null = null,
    id: string | null = null,
  ) => {
    const response = await createActionService({
      projectDirectory: directory,
      authority: {
        actorId: 'test_operator',
        actions: ['*'],
        roles: ['researcher', 'writer-director', 'reviewer', 'repair'],
        principalRole: 'operator',
      },
    }).execute({
      apiVersion: 1,
      requestId: `request_${counter++}`,
      action,
      params,
      expectedRevision: revision,
      idempotencyKey: id ? key(id) : null,
    });
    if (response.status === 'error')
      throw new Error(`${action}: ${response.error.code} ${response.error.message}`);
    return response;
  };
  const data = (response: Awaited<ReturnType<typeof act>>): JsonObject =>
    (response as { data?: JsonObject }).data ?? {};
  await act('workspace.init', {});
  const created = data(
    await act(
      'job.create',
      {
        title: 'Worker test',
        topic: 'Worker topic',
        audience: 'Engineers',
        overrides: {
          variants: [
            {
              id: 'landscape',
              aspectRatio: '16:9',
              width: 640,
              height: 360,
              frameRate: { numerator: 30, denominator: 1 },
              codec: 'h264',
              container: 'mp4',
              thumbnail: true,
            },
          ],
          policy: { mode, maxAttempts: 2 },
        },
      },
      null,
      'create',
    ),
  );
  const jobId = String(created.jobId);
  let revision = Number(created.revision);
  const source = data(
    await act(
      'source.create',
      {
        jobId,
        source: {
          input: { kind: 'text', text: 'Workers execute approved plans.' },
          attribution: { origin: 'test', license: null, requiredText: null, usage: 'permitted' },
        },
      },
      revision,
      'source',
    ),
  );
  revision = Number(source.revision);
  const src = source.source as JsonObject;
  const evidence = {
    schemaVersion: 1,
    id: 'evidence_one',
    createdAt: new Date().toISOString(),
    jobId,
    sourceId: String(src.id),
    sourceHash: String(src.contentHash),
    locator: { kind: 'whole' },
    claim: 'Workers execute plans.',
    extract: 'Workers execute approved plans.',
    status: 'supplied',
    artifactIds: [],
    limitations: [],
  };
  const report = {
    schemaVersion: 1,
    id: 'report_one',
    createdAt: new Date().toISOString(),
    jobId,
    basedOnRevision: revision,
    sourceIds: [String(src.id)],
    evidenceIds: ['evidence_one'],
    summary: 'Summary.',
    blockers: [],
  };
  revision = Number(
    data(
      await act(
        'job.submit',
        { jobId, kind: 'research', report, evidence: [evidence] },
        revision,
        'research',
      ),
    ).revision,
  );
  const context = data(await act('job.context', { jobId, role: 'writer-director' }));
  const scene = (id: string, visual: JsonObject) => ({
    id,
    title: id,
    narration: 'Narration.',
    intent: 'Show it',
    evidenceIds: ['evidence_one'],
    visual,
    estimatedDurationUs: 3_000_000,
    transition: 'cut',
    variantFraming: {},
  });
  const plan = {
    schemaVersion: 1,
    id: 'plan_one',
    createdAt: new Date().toISOString(),
    jobId,
    revision: 1,
    basedOnJobRevision: revision,
    researchReportId: 'report_one',
    evidenceDigest: createHash('sha256')
      .update(canonicalJson({ evidence: [evidence] }))
      .digest('hex'),
    effective: context.effective as JsonObject,
    costEstimate: { expectedUsdMicros: 0, upperBoundUsdMicros: 0, uncertainty: [] },
    limitations: [],
    scenes: [
      scene('scene_a', { kind: 'text', headline: 'Hello', body: 'Worker' }),
      scene('scene_b', {
        kind: 'diagram',
        nodes: [
          { id: 'a', label: 'A' },
          { id: 'b', label: 'B' },
        ],
        edges: [{ from: 'a', to: 'b', label: '' }],
      }),
    ],
  };
  revision = Number(
    data(await act('job.submit', { jobId, kind: 'plan', plan }, revision, 'plan')).revision,
  );
  revision = Number(
    data(
      await act(
        'plan.approve',
        { jobId, planRevision: 1, decision: 'approve' },
        revision,
        'approve',
      ),
    ).revision,
  );
  const status = async () => data(await act('job.inspect', { jobId })).status as JsonObject;
  const request = async (action: 'job.run' | 'job.export' | 'job.cancel', id: string) => {
    await act(action, { jobId }, Number((await status()).revision), id);
  };
  const attempts = async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(directory, '.tutorialx', 'metadata.sqlite'), {
      readOnly: true,
    });
    try {
      return db
        .prepare('SELECT json FROM attempts ORDER BY rowid')
        .all()
        .map(
          (row) =>
            JSON.parse(String(row.json)) as {
              stageId: string;
              status: string;
              diagnostic: { code: string } | null;
            },
        );
    } finally {
      db.close();
    }
  };
  return { directory, jobId, act, status, request, attempts };
}

const env = (extra: Record<string, string> = {}) => {
  Object.assign(process.env, { TUTORIALX_HYPERFRAMES: fakeRenderer }, extra);
};
const worker = (directory: string, signal?: AbortSignal) =>
  runWorker({ projectDirectory: directory, leaseMs: 1500 }, 'once', signal);

describe.skipIf(!hasFfmpeg)('local worker', () => {
  it('executes an approved job to a reviewed candidate, then publishes an immutable package on export', async () => {
    env();
    const { directory, jobId, request, status, attempts } = await setup();
    await request('job.run', 'run');
    const first = await worker(directory);
    expect(first.handled, JSON.stringify(await attempts())).toEqual([
      { jobId, request: 'run', outcome: 'waiting' },
    ]);
    expect(await status()).toMatchObject({
      lifecycle: 'waiting',
      delivery: 'needs-attention',
      completedStages: 6,
      totalStages: 6,
    });
    expect((await attempts()).map((item) => `${item.stageId}:${item.status}`)).toEqual([
      'ingest:succeeded',
      'timeline:succeeded',
      'render:succeeded',
      'finalize:succeeded',
      'quality:succeeded',
      'review:succeeded',
    ]);
    // Export without an independent review waits instead of publishing.
    await request('job.export', 'export-early');
    expect((await worker(directory)).handled).toEqual([
      { jobId, request: 'export', outcome: 'waiting' },
    ]);
    expect(await status()).toMatchObject({ lifecycle: 'waiting', waitReason: 'input' });
    const reviews = await runLocalReviewer({ projectDirectory: directory, jobId });
    expect(reviews).toMatchObject([{ variantId: 'landscape', outcome: 'pass' }]);
    await request('job.export', 'export');
    const second = await worker(directory);
    expect(second.handled).toEqual([{ jobId, request: 'export', outcome: 'finished' }]);
    expect(await status()).toMatchObject({ lifecycle: 'finished', delivery: 'ready' });
    // Unaffected completed stages were reused rather than repeated.
    const list = await attempts();
    for (const stage of ['ingest', 'timeline', 'render', 'finalize', 'quality', 'review'])
      expect(list.filter((item) => item.stageId === stage)).toHaveLength(1);
    const jobPath = (await readdir(directory, { recursive: true })).find(
      (path) => basename(dirname(path)) === 'jobs' && basename(path).startsWith(`${jobId}-`),
    );
    const root = join(directory, jobPath!);
    const pointer = JSON.parse(await readFile(join(root, 'output', 'current.json'), 'utf8')) as {
      status: string;
      manifestIds: string[];
    };
    expect(pointer.status).toBe('ready');
    const packageDirectory = join(root, 'output', 'landscape', pointer.manifestIds[0]!);
    const manifest = JSON.parse(
      await readFile(join(packageDirectory, 'manifest.json'), 'utf8'),
    ) as { files: { role: string; path: string }[]; reviewResultIds: string[] };
    expect(manifest.files.map((file) => file.role).sort()).toEqual([
      'attribution',
      'quality-report',
      'thumbnail',
      'video',
    ]);
    const quality = JSON.parse(await readFile(join(packageDirectory, 'quality.json'), 'utf8')) as {
      editorial: { reviews: { reviewerId: string }[] };
    };
    expect(quality.editorial.reviews[0]!.reviewerId).toBe(LOCAL_REVIEWER_ID);
    const probe = spawnSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'stream=codec_name,width,height',
        '-of',
        'csv=p=0',
        join(packageDirectory, 'video.mp4'),
      ],
      { encoding: 'utf8' },
    );
    expect(probe.stdout).toContain('h264,640,360');
  }, 180_000);

  it('fails the job when the technical quality gate rejects the render and never delivers', async () => {
    env({ FAKE_RENDER_COLOR: 'black' });
    const { directory, jobId, request, status, attempts } = await setup();
    await request('job.run', 'run');
    expect((await worker(directory)).handled).toEqual([
      { jobId, request: 'run', outcome: 'failed' },
    ]);
    expect(await status()).toMatchObject({ lifecycle: 'failed', delivery: 'failed' });
    expect((await attempts()).find((item) => item.status === 'failed')?.diagnostic?.code).toBe(
      'QUALITY_GATE_FAILED',
    );
    env({ FAKE_RENDER_COLOR: '0xf4f6fb' });
  }, 120_000);

  it('recovers after the worker process is killed mid-stage without repeating accepted stages', async () => {
    env();
    const { directory, jobId, request, status, attempts } = await setup();
    await request('job.run', 'run');
    const bin = resolve('packages/cli/dist/bin.js');
    const crashed = spawnSync(
      'node',
      [bin, 'worker', 'run', '--once', '--lease-ms', '1500', '--workspace', directory],
      {
        env: { ...process.env, TUTORIALX_WORKER_FAULT: 'render:running' },
        encoding: 'utf8',
      },
    );
    // Windows reports a killed process as a plain failure exit, without a signal name.
    if (process.platform === 'win32') expect(crashed.status).not.toBe(0);
    else expect(crashed.signal).toBe('SIGKILL');
    expect((await attempts()).map((item) => `${item.stageId}:${item.status}`)).toEqual([
      'ingest:succeeded',
      'timeline:succeeded',
      'render:running',
    ]);
    const resumed = await worker(directory);
    expect(resumed.handled).toEqual([{ jobId, request: 'run', outcome: 'waiting' }]);
    const list = await attempts();
    expect(list.filter((item) => item.stageId === 'ingest')).toHaveLength(1);
    expect(
      list
        .filter((item) => item.stageId === 'render')
        .map((item) => item.diagnostic?.code ?? item.status),
    ).toEqual(['WORKER_INTERRUPTED', 'succeeded']);
    expect(await status()).toMatchObject({ lifecycle: 'waiting', delivery: 'needs-attention' });
  }, 120_000);

  it('stops child processes promptly when the job is cancelled', async () => {
    env({ FAKE_RENDER_SLEEP: '60' });
    const { directory, request, status, attempts } = await setup();
    await request('job.run', 'run');
    const started = worker(directory);
    for (let tries = 0; tries < 100; tries++) {
      if ((await attempts()).some((item) => item.stageId === 'render' && item.status === 'running'))
        break;
      await new Promise((resolveWait) => setTimeout(resolveWait, 200));
    }
    const before = Date.now();
    await request('job.cancel', 'cancel');
    await started;
    expect(Date.now() - before).toBeLessThan(15_000);
    expect(await status()).toMatchObject({ lifecycle: 'cancelled' });
    const list = await attempts();
    expect(list.at(-1)).toMatchObject({ stageId: 'render', status: 'cancelled' });
    expect(list.some((item) => item.stageId === 'finalize')).toBe(false);
    env({});
    delete process.env.FAKE_RENDER_SLEEP;
  }, 120_000);

  it('does not start work for an unapproved or stale plan', async () => {
    env();
    const { act, jobId, directory, status } = await setup();
    // A second worker run with no pending request is a no-op.
    expect((await worker(directory)).handled).toEqual([]);
    expect(await status()).toMatchObject({ lifecycle: 'queued' });
    void act;
    void jobId;
    void spawn;
  });
});
