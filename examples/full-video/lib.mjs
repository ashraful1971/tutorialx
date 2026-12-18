// Shared helpers for the TutorialX full-video example and its recovery drills.
// End-to-end TutorialX demo: asset-only explainer with supplied narration -> checked MP4.
//
//   pnpm build
//   node examples/full-video/run.mjs [WORKSPACE_DIR]
//
// Needs: ffmpeg, ffprobe, espeak-ng (to synthesize the demo narration locally), a Chromium or
// Chrome install that HyperFrames can find, and network access for `npx hyperframes@0.9.70`.
// Everything runs through the public CLI: init, job create, source create, job submit, plan.approve,
// job.run, `worker run --once`, job.export, `worker run --once`. No hosted speech or API keys.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const cli = join(root, 'packages', 'cli', 'dist', 'bin.js');
const { canonicalJson } = await import(join(root, 'packages', 'contracts', 'dist', 'index.js'));
export let workspace = '';
export const useWorkspace = (path) => {
  workspace = resolve(path ?? mkdtempSync(join(tmpdir(), 'tutorialx-full-video-')));
  mkdirSync(workspace, { recursive: true });
  return workspace;
};
const key = (name) => createHash('sha256').update(`full-video-example:${name}`).digest('hex');
export const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
  if (result.status !== 0 && !options.allowFailure)
    throw new Error(`${command} ${args.join(' ')} failed:\n${result.stderr || result.stdout}`);
  return result;
};
export const log = (message) => process.stderr.write(`\n== ${message}\n`);

export function act(action, params, expectedRevision = null, idempotency = null) {
  const result = run('node', [cli, 'action', '--input', '-', '--json', '--workspace', workspace], {
    input: JSON.stringify({
      apiVersion: 1,
      requestId: `request_${createHash('sha256').update(`${action}${Math.random()}`).digest('hex').slice(0, 24)}`,
      action,
      params,
      expectedRevision,
      idempotencyKey: idempotency ? key(idempotency) : null,
    }),
    allowFailure: true,
  });
  const response = JSON.parse(result.stdout);
  if (response.status === 'error')
    throw new Error(
      `${action} failed: ${response.error.code} ${response.error.message} ${JSON.stringify(response.error.details)}`,
    );
  return response;
}
export const worker = (extraArgs = [], env = process.env) => {
  const result = run(
    'node',
    [cli, 'worker', 'run', '--once', '--json', ...extraArgs, '--workspace', workspace],
    {
      allowFailure: true,
      env,
    },
  );
  process.stderr.write(result.stderr);
  return result;
};

export function createDemoJob() {
  // 1. Demo assets: two still images and per-scene narration with exact word timings.
  log('Generating demo assets (images + espeak-ng narration)');
  const assets = join(workspace, 'assets');
  mkdirSync(assets, { recursive: true });
  const palette = ['0xdbe7ff', '0xfff0d6'];
  ['intro_image', 'detail_image'].forEach((name, index) =>
    run('ffmpeg', [
      '-y',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      `color=c=${palette[index]}:s=1280x720`,
      '-vf',
      `drawbox=x=160:y=160:w=960:h=400:color=0x176bff@0.85:t=fill,drawbox=x=220:y=220:w=840:h=280:color=white@0.9:t=fill`,
      '-frames:v',
      '1',
      join(assets, `${name}.png`),
    ]),
  );
  const scenes = [
    { id: 'scene_title', words: 'Welcome to TutorialX. This video was produced locally.' },
    { id: 'scene_intro', words: 'A worker rendered every scene with HyperFrames.' },
    { id: 'scene_flow', words: 'Narration, captions, quality checks and delivery follow.' },
    { id: 'scene_detail', words: 'Review the checked package and publish it with export.' },
  ];
  const narrationDir = join(assets, 'narration');
  mkdirSync(narrationDir, { recursive: true });
  const probeSeconds = (path) =>
    Number(
      run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path])
        .stdout,
    );
  const segments = scenes.map((scene) => {
    const pieces = scene.words.split(' ');
    const parts = [];
    const words = [];
    let at = 0;
    pieces.forEach((word, index) => {
      const wav = join(narrationDir, `${scene.id}_${index}.wav`);
      run('espeak-ng', ['-s', '150', '-w', wav, word.replaceAll(/[.,]/g, '')]);
      const microseconds = Math.round(probeSeconds(wav) * 1_000_000);
      words.push({ text: word, startUs: at, endUs: at + microseconds });
      at += microseconds + 120_000;
      parts.push(wav);
    });
    const list = join(narrationDir, `${scene.id}.txt`);
    const gap = join(narrationDir, 'gap.wav');
    run('ffmpeg', [
      '-y',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=22050:cl=mono',
      '-t',
      '0.12',
      gap,
    ]);
    writeFileSync(
      list,
      parts
        .map(
          (part, index) => `file '${part}'\n${index < parts.length - 1 ? `file '${gap}'\n` : ''}`,
        )
        .join(''),
    );
    const joined = join(narrationDir, `${scene.id}.wav`);
    run('ffmpeg', [
      '-y',
      '-loglevel',
      'error',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      list,
      '-ar',
      '22050',
      '-ac',
      '1',
      joined,
    ]);
    return { sceneId: scene.id, path: `${scene.id}.wav`, words };
  });
  writeFileSync(
    join(narrationDir, 'narration_manifest.json'),
    JSON.stringify({ segments }, null, 2),
  );

  // 2. Workspace, job, sources.
  log('Creating workspace and job');
  act('workspace.init', {});
  const variant = {
    id: 'landscape',
    aspectRatio: '16:9',
    width: 1280,
    height: 720,
    frameRate: { numerator: 30, denominator: 1 },
    codec: 'h264',
    container: 'mp4',
    thumbnail: true,
  };
  const created = act(
    'job.create',
    {
      title: 'TutorialX full video demo',
      topic: 'How TutorialX turns approved plans into checked videos',
      audience: 'First-time TutorialX users',
      overrides: {
        variants: [variant],
        voice: { mode: 'supplied', assetId: 'narration_manifest' },
        captions: { mode: 'both', formats: ['srt', 'vtt'] },
      },
    },
    null,
    'create',
  );
  const jobId = created.data.jobId;
  let revision = created.data.revision;
  const attribution = {
    origin: 'examples/full-video',
    license: null,
    requiredText: null,
    usage: 'permitted',
  };
  const register = (name, input) => {
    const response = act(
      'source.create',
      { jobId, source: { input, attribution } },
      revision,
      name,
    );
    revision = response.data.revision;
    return response.data.source;
  };
  const brief = register('brief', {
    kind: 'text',
    text: 'TutorialX turns an approved plan into a rendered, quality-checked MP4.',
  });
  register('intro', { kind: 'media', path: 'assets/intro_image.png', copy: false });
  register('detail', { kind: 'media', path: 'assets/detail_image.png', copy: false });
  register('narration', {
    kind: 'file',
    path: 'assets/narration/narration_manifest.json',
    copy: false,
  });

  // 3. Research, plan, approval.
  log('Submitting research and plan, then approving');
  const evidence = {
    schemaVersion: 1,
    id: 'evidence_brief',
    createdAt: new Date().toISOString(),
    jobId,
    sourceId: brief.id,
    sourceHash: brief.contentHash,
    locator: { kind: 'whole' },
    claim: 'TutorialX renders approved plans into checked videos.',
    extract: brief.input.text,
    status: 'supplied',
    artifactIds: [],
    limitations: [],
  };
  const report = {
    schemaVersion: 1,
    id: 'report_brief',
    createdAt: new Date().toISOString(),
    jobId,
    basedOnRevision: revision,
    sourceIds: [brief.id],
    evidenceIds: [evidence.id],
    summary: 'The brief describes the local production path.',
    blockers: [],
  };
  revision = act(
    'job.submit',
    { jobId, kind: 'research', report, evidence: [evidence] },
    revision,
    'research',
  ).data.revision;
  const context = act('job.context', { jobId, role: 'writer-director' }).data;
  const scene = (id, title, visual, narration, seconds = 4) => ({
    id,
    title,
    narration,
    intent: title,
    evidenceIds: [evidence.id],
    visual,
    estimatedDurationUs: seconds * 1_000_000,
    transition: 'cut',
    variantFraming: {},
  });
  const plan = {
    schemaVersion: 1,
    id: 'plan_demo',
    createdAt: new Date().toISOString(),
    jobId,
    revision: 1,
    basedOnJobRevision: revision,
    researchReportId: report.id,
    evidenceDigest: createHash('sha256')
      .update(canonicalJson({ evidence: [evidence] }))
      .digest('hex'),
    effective: context.effective,
    scenes: [
      scene(
        'scene_title',
        'Welcome',
        { kind: 'text', headline: 'TutorialX', body: 'Plan, approve, render, check, deliver.' },
        scenes[0].words,
      ),
      scene(
        'scene_intro',
        'Rendered locally',
        { kind: 'image', assetId: 'intro_image', fit: 'contain' },
        scenes[1].words,
      ),
      scene(
        'scene_flow',
        'The pipeline',
        {
          kind: 'diagram',
          nodes: [
            { id: 'plan', label: 'Plan' },
            { id: 'render', label: 'Render' },
            { id: 'check', label: 'Check' },
            { id: 'deliver', label: 'Deliver' },
          ],
          edges: [
            { from: 'plan', to: 'render', label: '' },
            { from: 'render', to: 'check', label: '' },
            { from: 'check', to: 'deliver', label: '' },
          ],
        },
        scenes[2].words,
      ),
      scene(
        'scene_detail',
        'Publish',
        { kind: 'image', assetId: 'detail_image', fit: 'contain' },
        scenes[3].words,
      ),
    ],
    costEstimate: { expectedUsdMicros: 0, upperBoundUsdMicros: 0, uncertainty: [] },
    limitations: ['Narration is supplied audio; no speech provider is used.'],
  };
  revision = act('job.submit', { jobId, kind: 'plan', plan }, revision, 'plan').data.revision;
  revision = act(
    'plan.approve',
    { jobId, planRevision: 1, decision: 'approve' },
    revision,
    'approve',
  ).data.revision;
  return { jobId, revision };
}

export function jobDirectory(jobId) {
  return run('bash', [
    '-c',
    `ls -d "${workspace}"/*/jobs/${jobId}-* "${workspace}"/jobs/${jobId}-* 2>/dev/null | head -1`,
  ]).stdout.trim();
}
export const status = (jobId) => act('job.inspect', { jobId }).data.status;
export function probe(path) {
  return JSON.parse(
    run('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path]).stdout,
  );
}

/** Read-only view of attempt history, for drills and operators (never used to decide anything). */
export async function attempts() {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(workspace, '.tutorialx', 'metadata.sqlite'), { readOnly: true });
  try {
    return db
      .prepare('SELECT json FROM attempts ORDER BY rowid')
      .all()
      .map((row) => JSON.parse(row.json))
      .map((attempt) => ({
        stage: attempt.stageId,
        attempt: attempt.attempt,
        status: attempt.status,
        code: attempt.diagnostic?.code ?? null,
      }));
  } finally {
    db.close();
  }
}

/** Independent review step: the built-in mechanical reviewer submits through job.submit. */
export async function review(jobId) {
  const { runLocalReviewer } = await import(join(root, 'packages', 'cli', 'dist', 'index.js'));
  return runLocalReviewer({ projectDirectory: workspace, jobId });
}
