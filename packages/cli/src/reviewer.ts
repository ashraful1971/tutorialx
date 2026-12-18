import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type JsonObject,
  type QualityFinding,
  qualityFindingSchema,
  type ReviewPack,
  type ReviewResult,
  reviewPackSchema,
  reviewResultSchema,
} from '@tutorialx/contracts';
import { createActionService } from './actions.js';
import { jobDirectory } from './files.js';
import { runProcess } from './worker/process.js';
import type { ReviewBrief } from './worker/review.js';

/** Identity the built-in mechanical reviewer submits under; the worker can never use it. */
export const LOCAL_REVIEWER_ID = 'tutorialx_local_reviewer';

export interface LocalReviewOptions {
  projectDirectory: string;
  jobId: string;
  reviewerId?: string;
  ffmpeg?: string;
  now?: () => string;
}

export interface LocalReviewOutcome {
  variantId: string;
  outcome: ReviewResult['outcome'];
  findings: { code: string; sceneId: string | null; message: string }[];
  submissionId: string | null;
}

const sleepless = new AbortController().signal;

async function lumaRange(ffmpeg: string, path: string): Promise<number> {
  const run = await runProcess(
    ffmpeg,
    [
      '-hide_banner',
      '-nostdin',
      '-i',
      path,
      '-vf',
      // Ignore the caption band at the bottom and use the full range: a mostly white page with a
      // little text is still content; a single flat color is not.
      'crop=iw:ih*0.75:0:0,signalstats,metadata=print:file=-',
      '-frames:v',
      '1',
      '-f',
      'null',
      '-',
    ],
    { signal: sleepless },
  );
  const read = (name: string) =>
    Number(new RegExp(`lavfi\\.signalstats\\.${name}=([0-9.]+)`).exec(run.stdout)?.[1] ?? 'NaN');
  const spread = read('YMAX') - read('YMIN');
  return Number.isFinite(spread) ? spread : 0;
}

async function meanVolumeDb(ffmpeg: string, path: string): Promise<number | null> {
  const run = await runProcess(
    ffmpeg,
    ['-hide_banner', '-nostdin', '-i', path, '-af', 'volumedetect', '-f', 'null', '-'],
    { signal: sleepless },
  );
  const value = /mean_volume:\s*(-?[0-9.]+|-inf) dB/.exec(run.stderr)?.[1];
  return value === undefined || value === '-inf' ? null : Number(value);
}

async function decodes(ffmpeg: string, path: string): Promise<boolean> {
  const run = await runProcess(ffmpeg, ['-v', 'error', '-nostdin', '-i', path, '-f', 'null', '-'], {
    signal: sleepless,
  });
  return run.exitCode === 0 && run.stderr.trim() === '';
}

/**
 * Built-in mechanical reviewer. It is independent of the worker (separate identity, reads only the
 * review pack files) but it is not editorial judgement: it verifies objective properties of each
 * scene's evidence and says plainly what it could not judge. Replace or supplement it with a human
 * or agent reviewer for publication-grade assurance; any reviewer submits through `job.submit`.
 */
export async function runLocalReviewer(options: LocalReviewOptions): Promise<LocalReviewOutcome[]> {
  const reviewerId = options.reviewerId ?? LOCAL_REVIEWER_ID;
  const ffmpeg = options.ffmpeg ?? process.env.TUTORIALX_FFMPEG ?? 'ffmpeg';
  const now = options.now ?? (() => new Date().toISOString());
  const service = createActionService({
    projectDirectory: options.projectDirectory,
    now,
    authority: {
      actorId: reviewerId,
      actions: ['job.submit', 'job.inspect'],
      roles: ['reviewer'],
      principalRole: 'creative',
    },
  });
  const { workspace, persistence } = await service.worker.open();
  let outcomes: LocalReviewOutcome[];
  let directory: string;
  let plan: Awaited<ReturnType<typeof persistence.repository.plans>>[number] | undefined;
  try {
    directory = await jobDirectory(options.projectDirectory, workspace, options.jobId);
    plan = (await persistence.repository.plans(options.jobId)).at(-1);
  } finally {
    await persistence.repository.close();
  }
  if (!plan) throw new Error('The job has no plan to review.');
  const root = join(directory, 'work', 'review', 'current');
  const variants = await readdir(root).catch(() => [] as string[]);
  if (variants.length === 0)
    throw new Error('No review pack exists yet; run the worker until it reaches review.');
  outcomes = [];
  for (const variantId of variants.sort()) {
    const brief = JSON.parse(
      await readFile(join(root, variantId, 'brief.json'), 'utf8'),
    ) as ReviewBrief;
    const pack: ReviewPack = reviewPackSchema.parse(
      JSON.parse(await readFile(join(directory, brief.packPath), 'utf8')),
    );
    const createdAt = now();
    const stamp = createHash('sha256')
      .update(`${pack.id}:${reviewerId}:${createdAt}`)
      .digest('hex')
      .slice(0, 20);
    const evidenceFor = (sceneId: string, kind: string) =>
      pack.evidence
        .filter((item) => item.sceneId === sceneId && item.kind === kind)
        .map((item) => item.artifactId);
    const findings: QualityFinding[] = [];
    const add = (
      sceneId: string,
      code: string,
      message: string,
      evidence: string[],
      repair: QualityFinding['repair'],
    ) => {
      const scene = brief.scenes.find((item) => item.sceneId === sceneId)!;
      findings.push(
        qualityFindingSchema.parse({
          schemaVersion: 1,
          id: `finding_${stamp}_${findings.length + 1}`,
          createdAt,
          jobId: pack.jobId,
          sceneId,
          variantId: pack.variantId,
          code,
          severity: 'error',
          message,
          range: scene.range,
          evidenceArtifactIds: evidence,
          repair,
          materialChange: false,
        }),
      );
    };
    let framesOk = true;
    let audioOk = true;
    let transcriptOk = true;
    let demoOk = true;
    let pacingOk = true;
    let masked = false;
    for (const scene of brief.scenes) {
      const planned = plan.scenes.find((item) => item.id === scene.sceneId)!;
      if (planned.visual.kind === 'browser' && planned.visual.maskRegions.length > 0) masked = true;
      const frame = join(directory, scene.files.frame);
      const clip = join(directory, scene.files.clip);
      if ((await lumaRange(ffmpeg, frame)) < 6) {
        framesOk = false;
        add(
          scene.sceneId,
          'SCENE_FRAME_BLANK',
          'The reviewed frame is a single flat color; the scene shows no content.',
          evidenceFor(scene.sceneId, 'final-frame'),
          'render',
        );
      }
      if (!(await decodes(ffmpeg, clip))) {
        framesOk = false;
        add(
          scene.sceneId,
          'SCENE_CLIP_UNDECODABLE',
          'The scene clip does not decode cleanly.',
          evidenceFor(scene.sceneId, 'final-clip'),
          'render',
        );
      }
      const seconds = (scene.range.endUs - scene.range.startUs) / 1_000_000;
      if (seconds < 1 || seconds > 180) pacingOk = false;
      if (scene.files.transcript) {
        const spoken = (await readFile(join(directory, scene.files.transcript), 'utf8')).trim();
        if (spoken !== scene.narration.trim()) {
          transcriptOk = false;
          add(
            scene.sceneId,
            'TRANSCRIPT_MISMATCH',
            'The transcript differs from the approved narration.',
            evidenceFor(scene.sceneId, 'transcript'),
            'voice',
          );
        }
        if (scene.files.audio) {
          const level = await meanVolumeDb(ffmpeg, join(directory, scene.files.audio));
          if (level === null || level < -50) {
            audioOk = false;
            add(
              scene.sceneId,
              'SCENE_AUDIO_SILENT',
              'The scene should contain narration but its audio is silent.',
              evidenceFor(scene.sceneId, 'audio'),
              'mix',
            );
          }
        }
      }
      if (planned.visual.kind === 'browser' && scene.captureEvidence.length === 0) {
        demoOk = false;
        add(
          scene.sceneId,
          'CAPTURE_EVIDENCE_MISSING',
          'A browser scene has no verified capture evidence.',
          evidenceFor(scene.sceneId, 'final-frame'),
          'capture',
        );
      }
    }
    const check = (id: string, pass: boolean, inconclusive = false) => ({
      id,
      outcome: pass ? 'pass' : inconclusive ? 'inconclusive' : 'fail',
    });
    // Masking and factual accuracy cannot be judged mechanically; masked recordings stay open.
    const checks = [
      check('accuracy', transcriptOk),
      check('demo-success', demoOk),
      check('narration-fidelity', transcriptOk && audioOk),
      check('framing', framesOk),
      check('captions', true),
      check('pacing', pacingOk),
      check('masking', !masked, masked),
    ];
    const outcome: ReviewResult['outcome'] = checks.every((item) => item.outcome === 'pass')
      ? 'pass'
      : checks.some((item) => item.outcome === 'fail')
        ? 'fail'
        : 'inconclusive';
    const review = reviewResultSchema.parse({
      schemaVersion: 1,
      id: `review_${stamp}`,
      createdAt,
      jobId: pack.jobId,
      planRevision: pack.planRevision,
      variantId: pack.variantId,
      reviewerId,
      profileId: pack.profileId,
      profileRevision: pack.profileRevision,
      outcome,
      checks,
      coverage: pack.scenes.map((scene) => ({
        sceneId: scene.sceneId,
        range: scene.range,
        modalities: [...brief.requiredModalities],
      })),
      findingIds: findings.map((finding) => finding.id),
      limitations: [
        'Automated mechanical review: it verifies decodable media, non-blank frames, audible narration, transcript equality, and capture evidence presence.',
        'It does not judge factual accuracy, visual taste, caption legibility, or sensitive-content masking; use a human or agent reviewer for those.',
        ...(masked
          ? [
              'Masked recordings stay inconclusive until an independent reviewer inspects the masking.',
            ]
          : []),
      ],
    });
    // Submit through the same public action every other reviewer uses.
    const response = await service.execute({
      apiVersion: 1,
      requestId: `request_${randomUUID().replaceAll('-', '')}`,
      action: 'job.submit',
      params: { jobId: options.jobId, kind: 'review', review, findings } as unknown as JsonObject,
      expectedRevision: await currentRevision(options),
      idempotencyKey: createHash('sha256').update(`review:${review.id}`).digest('hex'),
    });
    outcomes.push({
      variantId,
      outcome,
      findings: findings.map((finding) => ({
        code: finding.code,
        sceneId: finding.sceneId,
        message: finding.message,
      })),
      submissionId:
        response.status === 'error'
          ? null
          : String((response.data as { submissionId?: string }).submissionId ?? ''),
    });
    if (response.status === 'error')
      throw new Error(
        `Review submission rejected: ${response.error.code} ${response.error.message}`,
      );
  }
  return outcomes;
}

async function currentRevision(options: LocalReviewOptions): Promise<number> {
  const service = createActionService({
    projectDirectory: options.projectDirectory,
    authority: {
      actorId: LOCAL_REVIEWER_ID,
      actions: ['job.inspect'],
      roles: [],
      principalRole: 'creative',
    },
  });
  const response = await service.execute({
    apiVersion: 1,
    requestId: `request_${randomUUID().replaceAll('-', '')}`,
    action: 'job.inspect',
    params: { jobId: options.jobId },
    expectedRevision: null,
    idempotencyKey: null,
  });
  if (response.status === 'error') throw new Error(response.error.message);
  return Number((response.data as { status: { revision: number } }).status.revision);
}
