import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { canonicalJson, type JsonObject } from '@tutorialx/contracts';
import {
  createActionService,
  runWorker,
  type WorkerOptions,
} from '../../packages/cli/src/index.js';

export const fakeRenderer = resolve('tests/fixtures/fake-hyperframes.mjs');
export const key = (name: string) => createHash('sha256').update(name).digest('hex');
const roots: string[] = [];
export const cleanupHarness = async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
};

export interface HarnessOptions {
  overrides?: JsonObject;
  /** Files to create inside the workspace and register as sources. */
  files?: { path: string; content: Buffer | string; kind: 'media' | 'file' }[];
  scenes?: (context: { evidenceId: string }) => JsonObject[];
  ceiling?: JsonObject;
  width?: number;
  height?: number;
}

const scene = (id: string, visual: JsonObject, evidenceId: string, narration = 'Narration.') => ({
  id,
  title: id,
  narration,
  intent: 'Show it',
  evidenceIds: [evidenceId],
  visual,
  estimatedDurationUs: 3_000_000,
  transition: 'cut',
  variantFraming: {},
});

export { scene as harnessScene };

/** A workspace with an approved job; callers drive requests and the worker themselves. */
export async function createHarness(options: HarnessOptions = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'tutorialx-harness-'));
  roots.push(directory);
  let counter = 0;
  const act = async (
    action: string,
    params: JsonObject,
    revision: number | null = null,
    id: string | null = null,
    actor = 'test_operator',
  ) => {
    const response = await createActionService({
      projectDirectory: directory,
      authority: {
        actorId: actor,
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
      throw new Error(
        `${action}: ${response.error.code} ${response.error.message} ${JSON.stringify(response.error)}`,
      );
    return response;
  };
  const data = (response: Awaited<ReturnType<typeof act>>): JsonObject =>
    (response as { data?: JsonObject }).data ?? {};
  await act('workspace.init', options.ceiling ? { policyCeiling: options.ceiling } : {});
  const width = options.width ?? 640;
  const height = options.height ?? 360;
  const created = data(
    await act(
      'job.create',
      {
        title: 'Harness job',
        topic: 'Harness topic',
        audience: 'Engineers',
        overrides: {
          variants: [
            {
              id: 'landscape',
              aspectRatio: '16:9',
              width,
              height,
              frameRate: { numerator: 30, denominator: 1 },
              codec: 'h264',
              container: 'mp4',
              thumbnail: true,
            },
          ],
          policy: { mode: 'review', maxAttempts: 2 },
          ...options.overrides,
        },
      },
      null,
      'create',
    ),
  );
  const jobId = String(created.jobId);
  let revision = Number(created.revision);
  const attribution = { origin: 'test', license: null, requiredText: null, usage: 'permitted' };
  const source = data(
    await act(
      'source.create',
      {
        jobId,
        source: { input: { kind: 'text', text: 'Workers execute approved plans.' }, attribution },
      },
      revision,
      'source',
    ),
  );
  revision = Number(source.revision);
  const src = source.source as JsonObject;
  for (const file of options.files ?? []) {
    const absolute = join(directory, file.path);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, file.content);
    revision = Number(
      data(
        await act(
          'source.create',
          {
            jobId,
            source: { input: { kind: file.kind, path: file.path, copy: false }, attribution },
          },
          revision,
          `file-${file.path}`,
        ),
      ).revision,
    );
  }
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
  const defaultScenes = ({ evidenceId }: { evidenceId: string }) => [
    scene('scene_a', { kind: 'text', headline: 'Hello', body: 'Worker' }, evidenceId),
    scene(
      'scene_b',
      {
        kind: 'diagram',
        nodes: [
          { id: 'a', label: 'A' },
          { id: 'b', label: 'B' },
        ],
        edges: [{ from: 'a', to: 'b', label: '' }],
      },
      evidenceId,
    ),
  ];
  const scenes = (options.scenes ?? defaultScenes)({ evidenceId: 'evidence_one' });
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
    scenes,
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
  const events = async () =>
    ((data(await act('events', { jobId, afterCursor: 0 })).events ?? []) as JsonObject[]).map(
      (item) => item,
    );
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
              diagnostic: { code: string; message: string } | null;
            },
        );
    } finally {
      db.close();
    }
  };
  const worker = (extra: Partial<WorkerOptions> = {}, signal?: AbortSignal) =>
    runWorker({ projectDirectory: directory, leaseMs: 1500, ...extra }, 'once', signal);
  return { directory, jobId, act, data, status, request, events, attempts, worker };
}

export function useFakeRenderer() {
  Object.assign(process.env, { TUTORIALX_HYPERFRAMES: fakeRenderer });
}
