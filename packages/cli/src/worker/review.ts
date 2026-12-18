import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createLocalDeliveryPackageStore,
  createLocalDeliveryPointerStore,
  probeMediaFile,
} from '@tutorialx/adapters';
import {
  type ArtifactManifest,
  type QualityProfile,
  qualityProfileSchema,
  type RepairPlan,
  type ReviewPack,
  reviewPackSchema,
  type WorkflowGraph,
  type StageDefinition as WorkflowStage,
  workflowGraphSchema,
} from '@tutorialx/contracts';
import {
  buildFreshReviewerTask,
  buildReviewPack,
  commitCurrentDelivery,
  createDeliveryPackage,
  createNarrationQualityProfile,
  type DeliveryReviewSubmission,
  deliveryPackageDirectory,
  planRepair,
  type SceneReviewMaterial,
  type TechnicalQualityReport,
  verifyDeliveryPackage,
} from '@tutorialx/core';
import { runProcess } from './process.js';
import {
  type CaptureResult,
  type FinalizeResult,
  type IngestResult,
  json,
  type ProducedFile,
  RepairRequested,
  rel,
  type StageDefinition,
  type StageEnvironment,
  StageFailure,
  StageWait,
  type SubmittedReview,
  sha256,
  type TimelineResult,
} from './stage-kit.js';

/** The profile every gate of this worker evaluates; audio is required only when audio is expected. */
export function qualityProfileFor(environment: Pick<StageEnvironment, 'settings'>): QualityProfile {
  const base = createNarrationQualityProfile({
    id: environment.settings.qualityProfileId,
    createdAt: '2026-01-01T00:00:00.000Z',
    channels: 2,
  });
  const audioExpected =
    environment.settings.voice.mode !== 'none' || environment.settings.audio.music.enabled;
  return qualityProfileSchema.parse({
    ...base,
    maxRepairs: environment.settings.policy.maxRepairs,
    requiredModalities: audioExpected ? ['image', 'audio', 'video'] : ['image', 'video'],
  });
}

const REVIEW_DIRECTORY = 'work/review/current';

export interface ReviewBrief {
  schemaVersion: 1;
  jobId: string;
  variantId: string;
  packId: string;
  packPath: string;
  producerActorId: string;
  finalVideoArtifactId: string;
  requiredChecks: readonly string[];
  requiredModalities: readonly string[];
  outputSchemaId: string;
  scenes: {
    sceneId: string;
    narration: string;
    range: { startUs: number; endUs: number };
    files: { frame: string; clip: string; audio: string | null; transcript: string | null };
    captureEvidence: string[];
  }[];
  instructions: string;
}

async function extract(
  environment: StageEnvironment,
  args: readonly string[],
  what: string,
): Promise<void> {
  const run = await runProcess(
    environment.tools.ffmpeg,
    ['-hide_banner', '-nostdin', '-y', ...args],
    { signal: environment.signal },
  );
  if (run.exitCode !== 0)
    throw new StageFailure(
      'REVIEW_EVIDENCE_FAILED',
      `Could not extract ${what}: ${run.stderr.slice(-400)}`,
    );
}

export const reviewStage: StageDefinition = {
  id: 'review',
  async inputs(environment) {
    return json({
      finalize: sha256(JSON.stringify(environment.upstream.finalize ?? {})),
      quality: sha256(JSON.stringify(environment.upstream.quality ?? {})),
      capture: sha256(JSON.stringify(environment.upstream.capture ?? {})),
      narration: environment.plan.scenes.map((scene) => scene.narration),
    });
  },
  async run(environment) {
    const finalized = environment.upstream.finalize as unknown as FinalizeResult;
    const timelineResult = environment.upstream.timeline as unknown as TimelineResult;
    const captureResult = (environment.upstream.capture ?? {
      scenes: {},
    }) as unknown as CaptureResult;
    const speech = environment.upstream.speech as { receipts?: { timing: string }[] } | undefined;
    void (environment.upstream.ingest as unknown as IngestResult);
    const profile = qualityProfileFor(environment);
    const suffix = environment.attemptId.slice(-12);
    const files: ProducedFile[] = [];
    const variants: Record<string, { packPath: string; briefPath: string; packId: string }> = {};
    const limitations: string[] = [];
    if (speech?.receipts?.some((item) => item.timing === 'estimated-proportional'))
      limitations.push(
        'Word timing for some narration is an estimate across the audible span, not provider-native or aligned.',
      );
    for (const variant of environment.settings.variants) {
      const variantFinal = finalized.variants[variant.id]!;
      const video = join(environment.jobDirectory, variantFinal.video);
      const videoMedia = await probeMediaFile(video, {
        ffprobePath: environment.tools.ffprobe,
        signal: environment.signal,
      });
      const hasAudio = videoMedia.audioCodec !== null;
      const directory = join(environment.jobDirectory, REVIEW_DIRECTORY, variant.id);
      await rm(directory, { recursive: true, force: true });
      await mkdir(directory, { recursive: true });
      const timeline = timelineResult.variants[variant.id]!.timeline;
      const materials: SceneReviewMaterial[] = [];
      const brief: ReviewBrief['scenes'] = [];
      for (const [index, scene] of environment.plan.scenes.entries()) {
        const timing = timelineResult.scenes[index]!;
        const seconds = (timing.endUs - timing.startUs) / 1_000_000;
        const start = (timing.startUs / 1_000_000).toFixed(3);
        const stem = `${variant.id}_${scene.id}_${suffix}`;
        const framePath = join(directory, `${scene.id}.frame.png`);
        const clipPath = join(directory, `${scene.id}.clip.mp4`);
        await extract(
          environment,
          [
            '-ss',
            (timing.startUs / 1_000_000 + seconds / 2).toFixed(3),
            '-i',
            video,
            '-frames:v',
            '1',
            framePath,
          ],
          `the final frame of ${scene.id}`,
        );
        await extract(
          environment,
          [
            '-ss',
            start,
            '-t',
            seconds.toFixed(3),
            '-i',
            video,
            '-c:v',
            'libx264',
            '-preset',
            'veryfast',
            '-crf',
            '30',
            ...(hasAudio ? ['-c:a', 'aac', '-b:a', '96k'] : ['-an']),
            '-movflags',
            '+faststart',
            clipPath,
          ],
          `the final clip of ${scene.id}`,
        );
        const probe = (path: string) =>
          probeMediaFile(path, {
            ffprobePath: environment.tools.ffprobe,
            signal: environment.signal,
          });
        const frameId = `review_frame_${stem}`;
        const clipId = `review_clip_${stem}`;
        files.push(
          {
            id: frameId,
            path: framePath,
            kind: 'image',
            mimeType: 'image/png',
            media: await probe(framePath),
          },
          {
            id: clipId,
            path: clipPath,
            kind: 'video',
            mimeType: 'video/mp4',
            media: await probe(clipPath),
          },
        );
        let audioId: string | null = null;
        let audioPath: string | null = null;
        if (hasAudio) {
          audioPath = join(directory, `${scene.id}.audio.wav`);
          await extract(
            environment,
            [
              '-ss',
              start,
              '-t',
              seconds.toFixed(3),
              '-i',
              video,
              '-vn',
              '-ac',
              '1',
              '-ar',
              '16000',
              '-c:a',
              'pcm_s16le',
              audioPath,
            ],
            `the final audio of ${scene.id}`,
          );
          audioId = `review_audio_${stem}`;
          files.push({
            id: audioId,
            path: audioPath,
            kind: 'audio',
            mimeType: 'audio/wav',
            media: await probe(audioPath),
          });
        }
        let transcriptId: string | null = null;
        let transcriptPath: string | null = null;
        if (scene.narration.trim()) {
          transcriptPath = join(directory, `${scene.id}.transcript.txt`);
          await writeFile(transcriptPath, `${scene.narration.trim()}\n`);
          transcriptId = `review_transcript_${stem}`;
          files.push({
            id: transcriptId,
            path: transcriptPath,
            kind: 'text',
            mimeType: 'text/plain',
            media: null,
          });
        }
        const capture = captureResult.scenes[scene.id]?.evidenceArtifactIds ?? [];
        materials.push({
          sceneId: scene.id,
          finalFrameArtifactId: frameId,
          finalClipArtifactId: clipId,
          transcriptArtifactId: transcriptId,
          audioArtifactId: audioId,
          captureEvidenceArtifactIds: capture,
        });
        brief.push({
          sceneId: scene.id,
          narration: scene.narration,
          range: { startUs: timing.startUs, endUs: timing.endUs },
          files: {
            frame: rel(environment, framePath),
            clip: rel(environment, clipPath),
            audio: audioPath ? rel(environment, audioPath) : null,
            transcript: transcriptPath ? rel(environment, transcriptPath) : null,
          },
          captureEvidence: [...capture],
        });
      }
      const finalVideoArtifactId = variantFinal.artifactIds?.video;
      if (!finalVideoArtifactId)
        throw new StageFailure(
          'REVIEW_INPUT_MISSING',
          'Finalize recorded no final video artifact.',
        );
      const pack = buildReviewPack({
        id: `review_pack_${variant.id}_${suffix}`,
        createdAt: environment.now(),
        plan: environment.plan,
        timeline,
        profile,
        finalVideoArtifactId,
        materials,
        limitations,
      });
      const packPath = join(directory, 'pack.json');
      await writeFile(packPath, JSON.stringify(pack, null, 2));
      const briefDocument: ReviewBrief = {
        schemaVersion: 1,
        jobId: environment.jobId,
        variantId: variant.id,
        packId: pack.id,
        packPath: rel(environment, packPath),
        producerActorId: environment.services.producerActorId,
        finalVideoArtifactId,
        requiredChecks: [
          'accuracy',
          'demo-success',
          'narration-fidelity',
          'framing',
          'captions',
          'pacing',
          'masking',
        ],
        requiredModalities: profile.requiredModalities,
        outputSchemaId: 'urn:tutorialx:schema:1:ReviewResult',
        scenes: brief,
        instructions:
          'Inspect only the files listed per scene. Submit a ReviewResult (job.submit kind "review") under your own identity; findings need error severity to block delivery. The producer identity may not review its own output.',
      };
      const briefPath = join(directory, 'brief.json');
      await writeFile(briefPath, JSON.stringify(briefDocument, null, 2));
      variants[variant.id] = {
        packPath: rel(environment, packPath),
        briefPath: rel(environment, briefPath),
        packId: pack.id,
      };
      for (const [id, path] of [
        [`review_pack_file_${variant.id}_${suffix}`, packPath],
        [`review_brief_file_${variant.id}_${suffix}`, briefPath],
      ] as const)
        files.push({ id, path, kind: 'json', mimeType: 'application/json', media: null });
    }
    return { files, result: json({ variants }) };
  },
};

// ---------------------------------------------------------------------------------------------
// Delivery

const STAGE_KIND: Record<string, { kind: string; phase: WorkflowStage['phase'] }> = {
  capture: { kind: 'capture', phase: 'production' },
  speech: { kind: 'voice', phase: 'production' },
  ingest: { kind: 'alignment', phase: 'production' },
  timeline: { kind: 'timeline', phase: 'production' },
  render: { kind: 'render', phase: 'production' },
  finalize: { kind: 'mix', phase: 'production' },
  quality: { kind: 'quality', phase: 'quality' },
  review: { kind: 'review', phase: 'quality' },
  deliver: { kind: 'deliver', phase: 'delivery' },
};

/** The production DAG this worker runs, shaped for the shared repair planner. */
async function workflowGraph(
  environment: StageEnvironment,
  stageIds: readonly string[],
): Promise<WorkflowGraph> {
  const attempts = await environment.services.attempts();
  const latest = new Map<string, string>();
  for (const attempt of attempts)
    if (attempt.status === 'succeeded') latest.set(attempt.stageId, attempt.inputDigest);
  const stages: WorkflowStage[] = [
    {
      id: 'plan',
      kind: 'plan',
      phase: 'planning',
      inputDigest: sha256('plan'),
      dependencies: [],
      requiredArtifactIds: [],
      required: true,
    },
  ];
  let previous = 'plan';
  for (const id of stageIds) {
    const info = STAGE_KIND[id];
    if (!info) continue;
    stages.push({
      id,
      kind: info.kind,
      phase: info.phase,
      inputDigest: latest.get(id) ?? sha256(`${id}:none`),
      dependencies: [previous],
      requiredArtifactIds: [],
      required: true,
    });
    previous = id;
  }
  return workflowGraphSchema.parse({ schemaVersion: 1, stages });
}

function pickReview(
  reviews: readonly SubmittedReview[],
  pack: ReviewPack,
  producer: string,
): { accepted: SubmittedReview[]; rejected: string[] } {
  const rejected: string[] = [];
  const accepted = reviews.filter((item) => {
    const { review } = item;
    if (
      review.jobId !== pack.jobId ||
      review.planRevision !== pack.planRevision ||
      review.variantId !== pack.variantId ||
      review.profileId !== pack.profileId ||
      review.profileRevision !== pack.profileRevision
    )
      return false;
    if (review.createdAt < pack.createdAt) return false; // reviewed an older candidate
    if (review.reviewerId === producer || item.actorId === producer) {
      rejected.push(`${review.id}: the producer cannot review its own output`);
      return false;
    }
    return true;
  });
  return { accepted, rejected };
}

export const deliverStage: StageDefinition = {
  id: 'deliver',
  async inputs(environment) {
    return json({
      finalize: sha256(JSON.stringify(environment.upstream.finalize ?? {})),
      quality: sha256(JSON.stringify(environment.upstream.quality ?? {})),
      review: sha256(JSON.stringify(environment.upstream.review ?? {})),
      published: environment.publish,
    });
  },
  async run(environment) {
    const finalized = environment.upstream.finalize as unknown as FinalizeResult;
    const timelineResult = environment.upstream.timeline as unknown as TimelineResult;
    const quality = environment.upstream.quality as unknown as {
      reports: Record<string, TechnicalQualityReport>;
    };
    const reviewed = environment.upstream.review as unknown as {
      variants: Record<string, { packPath: string; packId: string }>;
    };
    const profile = qualityProfileFor(environment);
    const store = await createLocalDeliveryPackageStore({ jobDirectory: environment.jobDirectory });
    const producer = environment.services.producerActorId;
    const allReviews = await environment.services.reviews();
    const artifacts = new Map(
      (await environment.services.artifacts()).map((artifact) => [artifact.id, artifact]),
    );
    const speechVersion = (environment.upstream.speech as { providerId?: string } | undefined)
      ?.providerId;
    const targets: { variantId: string; packageId: string }[] = [];
    const blockers: string[] = [];
    const repairs: { variantId: string; plan: RepairPlan; findings: number }[] = [];

    for (const variant of environment.settings.variants) {
      const pack = reviewPackSchema.parse(
        JSON.parse(
          await readFile(
            join(environment.jobDirectory, reviewed.variants[variant.id]!.packPath),
            'utf8',
          ),
        ),
      );
      const { accepted, rejected } = pickReview(allReviews, pack, producer);
      if (accepted.length === 0) {
        blockers.push(
          `${variant.id}: waiting for a fresh review of ${pack.id} (see work/review/current/${variant.id}/brief.json)${rejected.length ? `; ${rejected.join('; ')}` : ''}`,
        );
        continue;
      }
      const submissions: DeliveryReviewSubmission[] = [];
      for (const item of accepted) {
        const modalities = [
          ...new Set(item.review.coverage.flatMap((coverage) => coverage.modalities)),
        ];
        try {
          const task = buildFreshReviewerTask({
            id: `reviewer_task_${item.review.id}`.slice(0, 128),
            createdAt: pack.createdAt,
            pack,
            profile,
            reviewerId: item.review.reviewerId,
            producerActorId: producer,
            reviewerModalities: modalities.length ? modalities : ['text'],
          });
          submissions.push({ task, review: item.review, findings: item.findings });
        } catch (error) {
          blockers.push(
            `${variant.id}: review ${item.review.id} is not acceptable (${error instanceof Error ? error.message : 'invalid'})`,
          );
        }
      }
      if (submissions.length === 0) continue;
      const latest = submissions
        .sort((a, b) => (a.review.createdAt < b.review.createdAt ? -1 : 1))
        .at(-1)!;
      const blocking = latest.findings.filter((finding) => finding.severity === 'error');
      if (latest.review.outcome !== 'pass' || blocking.length > 0) {
        if (blocking.length === 0) {
          blockers.push(
            `${variant.id}: review ${latest.review.id} did not pass (${latest.review.outcome}) but listed no blocking finding; submit a corrected review.`,
          );
          continue;
        }
        const stageIds = [
          'capture',
          'speech',
          'ingest',
          'timeline',
          'render',
          'finalize',
          'quality',
          'review',
          'deliver',
        ].filter((id) => id in environment.upstream || id === 'deliver');
        const graph = await workflowGraph(environment, stageIds);
        const plan = planRepair({
          jobId: environment.jobId,
          variantId: variant.id,
          graph,
          profile,
          // The composition is built by the timeline stage in this worker.
          findings: blocking.map((finding) =>
            finding.repair === 'composition'
              ? { ...finding, repair: 'timeline' as const }
              : finding,
          ),
          attempts: await environment.services.attempts(),
          repairsUsed: environment.repairsUsed,
          authorization: { repair: profile.maxRepairs > 0, renewedPlan: false },
        });
        if (plan.decision === 'repair') {
          repairs.push({ variantId: variant.id, plan, findings: blocking.length });
          continue;
        }
        const directory = join(environment.jobDirectory, 'work', 'review');
        await mkdir(directory, { recursive: true });
        await writeFile(
          join(directory, `repair-plan.${variant.id}.json`),
          JSON.stringify(plan, null, 2),
        );
        blockers.push(
          `${variant.id}: ${plan.decision}${'reason' in plan ? ` (${plan.reason})` : ''}; findings: ${blocking.map((finding) => `${finding.code}${finding.sceneId ? `@${finding.sceneId}` : ''}`).join(', ')}. Details: work/review/repair-plan.${variant.id}.json`,
        );
        continue;
      }
      // A passing, independent review exists: build the immutable package.
      const finalArtifact = (id: string | undefined): ArtifactManifest => {
        const found = id ? artifacts.get(id) : undefined;
        if (!found)
          throw new StageFailure(
            'DELIVERY_ARTIFACT_MISSING',
            `Accepted artifact ${id ?? '(none)'} is missing.`,
          );
        return found;
      };
      const record = finalized.variants[variant.id]!;
      const video = finalArtifact(record.artifactIds?.video);
      const subtitles: Partial<Record<'srt' | 'vtt', ArtifactManifest>> = {};
      for (const format of ['srt', 'vtt'] as const)
        if (record.artifactIds?.[format])
          subtitles[format] = finalArtifact(record.artifactIds[format]);
      const thumbnail = record.artifactIds?.thumbnail
        ? finalArtifact(record.artifactIds.thumbnail)
        : null;
      const packageId = `package_${createHash('sha256')
        .update(`${video.id}:${latest.review.id}`)
        .digest('hex')
        .slice(0, 20)}`;
      const target = { variantId: variant.id, packageId };
      const existing = await store.inspect(target);
      if (!existing) {
        const attribution = environment.sources.flatMap((source) =>
          source.attribution.requiredText ? [source.attribution.requiredText] : [],
        );
        const timeline = timelineResult.variants[variant.id]!;
        await createDeliveryPackage(store, {
          packageId,
          createdAt: environment.now(),
          plan: environment.plan,
          variantId: variant.id,
          settingsDigest: environment.settingsDigest,
          profile,
          video,
          subtitles,
          thumbnail,
          technical: { videoArtifactId: video.id, report: quality.reports[variant.id]! },
          reviewPack: pack,
          reviews: [latest],
          attribution: [...new Set(attribution)],
          providerVersions: {
            renderer: 'hyperframes@0.9.70',
            ...(speechVersion ? { voice: speechVersion } : {}),
          },
          templateDigests: [timeline.graph.template.digest],
        });
      }
      await verifyDeliveryPackage(store, target, {
        jobId: environment.jobId,
        planId: environment.plan.id,
        planRevision: environment.plan.revision,
      });
      targets.push(target);
    }

    if (repairs.length > 0)
      throw new RepairRequested(
        json(repairs[0]!.plan),
        repairs[0]!.plan.decision === 'repair' ? repairs[0]!.plan.rerunStageIds : [],
      );
    if (blockers.length > 0 || targets.length !== environment.settings.variants.length)
      throw new StageWait('input', blockers.join(' | ') || 'Delivery is waiting for review.', {
        blockers,
      });

    // Every approved variant has a verified package; advance the current pointer atomically.
    // The drive lease makes this worker the only publisher; a lock this old survived a crash.
    const lock = join(environment.jobDirectory, 'output', '.current-delivery.lock');
    const held = await stat(lock).catch(() => null);
    if (held && Date.now() - held.mtimeMs > 120_000) await rm(lock, { force: true });
    const committed = await commitCurrentDelivery({
      repository: environment.services.repository,
      store,
      pointers: createLocalDeliveryPointerStore(environment.jobDirectory, environment.jobId),
      jobId: environment.jobId,
      jobRevision: await environment.services.jobRevision(),
      planRevision: environment.plan.revision,
      packages: targets,
    });
    return {
      files: [],
      result: json({
        pointer: committed.pointer,
        advanced: committed.advanced,
        packages: targets.map((target) => ({
          ...target,
          directory: deliveryPackageDirectory(target),
        })),
        externalPublishing: committed.externalPublishing,
      }),
    };
  },
};
