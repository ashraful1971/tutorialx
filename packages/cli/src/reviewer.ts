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

/** Luma extremes of the content area (caption band excluded); used for a rough contrast ratio. */
async function lumaExtremes(
  ffmpeg: string,
  path: string,
): Promise<{ min: number; max: number } | null> {
  const run = await runProcess(
    ffmpeg,
    [
      '-hide_banner',
      '-nostdin',
      '-i',
      path,
      '-vf',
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
  const min = read('YMIN');
  const max = read('YMAX');
  return Number.isFinite(min) && Number.isFinite(max) ? { min, max } : null;
}

/** WCAG-style contrast ratio between two 8-bit luma values (approximate: luma, not full RGB). */
export function lumaContrastRatio(low: number, high: number): number {
  const relative = (y: number) => (Math.min(255, Math.max(0, y)) / 255) ** 2.2;
  return (relative(high) + 0.05) / (relative(low) + 0.05);
}

async function peakVolumeDb(ffmpeg: string, path: string): Promise<number | null> {
  const run = await runProcess(
    ffmpeg,
    ['-hide_banner', '-nostdin', '-i', path, '-af', 'volumedetect', '-f', 'null', '-'],
    { signal: sleepless },
  );
  const value = /max_volume:\s*(-?[0-9.]+|-inf) dB/.exec(run.stderr)?.[1];
  return value === undefined || value === '-inf' ? null : Number(value);
}

async function durationSeconds(ffmpeg: string, path: string): Promise<number | null> {
  const run = await runProcess(ffmpeg, ['-hide_banner', '-nostdin', '-i', path], {
    signal: sleepless,
  });
  const match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(run.stderr);
  return match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) : null;
}

/** Thresholds of the built-in reviewer, exported so repair and tests share them. */
export const REVIEW_LIMITS = {
  maxNarrationSeconds: 30,
  maxOnScreenWords: 40,
  maxHeadlineWords: 12,
  maxBodyLines: 5,
  readingWordsPerSecond: 4,
  maxWordsPerSecond: 3.6,
  maxDeadAirSeconds: 6,
  minContrastRatio: 3,
  clippingDb: -0.3,
  maxCueCharacters: 84,
  maxCaptionWordCharacters: 24,
} as const;

const wordsOf = (text: string) => text.split(/\s+/).filter(Boolean);

/** Codes whose repair is a plan revision the orchestrator can perform (see repairPlanScenes). */
export const PLAN_REPAIRABLE_CODES = [
  'SCENE_NARRATION_TOO_LONG',
  'ONSCREEN_TEXT_TOO_DENSE',
] as const;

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
    const failedChecks = new Set<string>();
    const add = (
      sceneId: string,
      code: string,
      message: string,
      evidence: string[],
      repair: QualityFinding['repair'],
      severity: QualityFinding['severity'] = 'error',
      checkId = 'framing',
    ) => {
      if (severity === 'error') failedChecks.add(checkId);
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
          severity,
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
      // Legibility: text cards need real contrast against their background.
      if (planned.visual.kind === 'text' || planned.visual.kind === 'diagram') {
        const extremes = await lumaExtremes(ffmpeg, frame);
        if (
          extremes &&
          lumaContrastRatio(extremes.min, extremes.max) < REVIEW_LIMITS.minContrastRatio
        )
          add(
            scene.sceneId,
            'TEXT_LOW_CONTRAST',
            `On-screen text has low contrast (ratio about ${lumaContrastRatio(extremes.min, extremes.max).toFixed(1)}:1, need ${REVIEW_LIMITS.minContrastRatio}:1).`,
            evidenceFor(scene.sceneId, 'final-frame'),
            'none',
            'warning',
            'framing',
          );
      }
      // Density: text the viewer cannot read while the narration plays.
      if (planned.visual.kind === 'text') {
        const headlineWords = wordsOf(planned.visual.headline).length;
        const bodyLines = planned.visual.body.split('\n').filter(Boolean).length;
        const onScreenWords = headlineWords + wordsOf(planned.visual.body).length;
        const readSeconds = onScreenWords / REVIEW_LIMITS.readingWordsPerSecond;
        if (
          headlineWords > REVIEW_LIMITS.maxHeadlineWords ||
          bodyLines > REVIEW_LIMITS.maxBodyLines ||
          onScreenWords > REVIEW_LIMITS.maxOnScreenWords ||
          readSeconds > seconds
        )
          add(
            scene.sceneId,
            'ONSCREEN_TEXT_TOO_DENSE',
            `The on-screen text has ${onScreenWords} words in ${bodyLines} line(s) for a ${seconds.toFixed(1)}s scene; viewers cannot read it. Shorten it.`,
            evidenceFor(scene.sceneId, 'final-frame'),
            'plan',
            'error',
            'framing',
          );
      }
      // Narration against the scene: speed, length, and dead air.
      if (scene.files.audio && scene.narration.trim()) {
        const audioSeconds = await durationSeconds(ffmpeg, join(directory, scene.files.audio));
        const spokenWords = wordsOf(scene.narration).length;
        if (audioSeconds && audioSeconds > REVIEW_LIMITS.maxNarrationSeconds) {
          pacingOk = false;
          add(
            scene.sceneId,
            'SCENE_NARRATION_TOO_LONG',
            `The narration runs ${audioSeconds.toFixed(0)}s on one visual; split it into shorter scenes (limit ${REVIEW_LIMITS.maxNarrationSeconds}s).`,
            evidenceFor(scene.sceneId, 'audio'),
            'plan',
            'error',
            'pacing',
          );
        } else if (
          audioSeconds &&
          spokenWords >= 8 &&
          spokenWords / audioSeconds > REVIEW_LIMITS.maxWordsPerSecond
        )
          add(
            scene.sceneId,
            'NARRATION_TOO_FAST',
            `The narration runs ${(spokenWords / audioSeconds).toFixed(1)} words per second, faster than comfortable listening.`,
            evidenceFor(scene.sceneId, 'audio'),
            'none',
            'warning',
            'pacing',
          );
        if (
          audioSeconds &&
          planned.visual.kind !== 'browser' &&
          seconds - audioSeconds > REVIEW_LIMITS.maxDeadAirSeconds
        )
          add(
            scene.sceneId,
            'SCENE_DEAD_AIR',
            `The scene shows ${seconds.toFixed(1)}s but the narration ends after ${audioSeconds.toFixed(1)}s.`,
            evidenceFor(scene.sceneId, 'audio'),
            'none',
            'warning',
            'pacing',
          );
        // Captions are cut every 7 words or at a sentence end; flag cues and words that cannot fit.
        const captionWords = wordsOf(scene.narration);
        let cue: string[] = [];
        const cues: string[] = [];
        for (const word of captionWords) {
          cue.push(word);
          if (cue.length >= 7 || /[.!?]$/.test(word)) {
            cues.push(cue.join(' '));
            cue = [];
          }
        }
        if (cue.length) cues.push(cue.join(' '));
        const longest = Math.max(0, ...cues.map((text) => text.length));
        const longWord = captionWords.find(
          (word) => word.length > REVIEW_LIMITS.maxCaptionWordCharacters,
        );
        if (longest > REVIEW_LIMITS.maxCueCharacters || longWord)
          add(
            scene.sceneId,
            'CAPTION_LINE_TOO_LONG',
            longWord
              ? `The word "${longWord.slice(0, 40)}" is too long for a caption line.`
              : `A caption cue has ${longest} characters, more than fits on two lines.`,
            evidenceFor(scene.sceneId, 'transcript'),
            'none',
            'warning',
            'captions',
          );
        // Clipping in the final scene clip's audio.
        const peak = await peakVolumeDb(ffmpeg, clip);
        if (peak !== null && peak > REVIEW_LIMITS.clippingDb) {
          add(
            scene.sceneId,
            'AUDIO_CLIPPING',
            `The decoded scene audio peaks at ${peak.toFixed(1)} dB (sample peak after AAC decode); players may clip. The delivery gate's true-peak limit is what blocks, so this is advisory.`,
            evidenceFor(scene.sceneId, 'final-clip'),
            'none',
            'warning',
            'narration-fidelity',
          );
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
      outcome:
        pass && !failedChecks.has(id)
          ? 'pass'
          : inconclusive && !failedChecks.has(id)
            ? 'inconclusive'
            : 'fail',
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
        'Automated mechanical review: it verifies decodable media, non-blank frames, text contrast (luma-based estimate), on-screen text density against reading time, narration speed/length/dead air, caption cue length, audio clipping, audible narration, transcript equality, and capture evidence presence.',
        'It does not judge factual accuracy, visual taste, true caption rendering, or sensitive-content masking; use a human or agent reviewer for those.',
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
