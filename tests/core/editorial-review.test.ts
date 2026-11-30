import type { QualityFinding, ReviewResult, Timeline } from '@tutorialx/contracts';
import {
  buildFreshReviewerTask,
  buildReviewPack,
  createNarrationQualityProfile,
  EDITORIAL_REVIEW_CHECKS,
  validateEditorialReviewSubmission,
} from '@tutorialx/core';
import { expect, it } from 'vitest';
import { digest, samplePlan, timestamp } from '../fixtures/contracts.js';

function fixture() {
  const plan = samplePlan();
  const timeline: Timeline = {
    schemaVersion: 1,
    id: 'timeline_editorial',
    createdAt: timestamp,
    jobId: plan.jobId,
    planId: plan.id,
    planRevision: plan.revision,
    settingsDigest: digest,
    variantId: 'landscape',
    frameRate: { numerator: 30, denominator: 1 },
    durationUs: 5_000_000,
    clips: [
      {
        id: 'visual_editorial',
        sceneId: 'intro',
        artifactId: 'final_video',
        track: 'visual',
        range: { startUs: 0, endUs: 5_000_000 },
        sourceStartUs: 0,
        playbackRate: 1,
        gainDb: 0,
      },
    ],
    captionTrackId: null,
    intentionalIntervals: [],
  };
  const profile = createNarrationQualityProfile({
    id: 'standard',
    createdAt: timestamp,
    channels: 2,
  });
  const pack = buildReviewPack({
    id: 'pack_editorial',
    createdAt: timestamp,
    plan,
    timeline,
    profile,
    finalVideoArtifactId: 'final_video',
    materials: [
      {
        sceneId: 'intro',
        finalFrameArtifactId: 'frame_intro',
        finalClipArtifactId: 'clip_intro',
        transcriptArtifactId: 'transcript_intro',
        audioArtifactId: 'audio_intro',
        captureEvidenceArtifactIds: [],
      },
    ],
  });
  const task = buildFreshReviewerTask({
    id: 'task_editorial',
    createdAt: timestamp,
    pack,
    profile,
    reviewerId: 'independent_reviewer',
    producerActorId: 'video_producer',
    reviewerModalities: ['text', 'image', 'audio', 'video'],
  });
  const review: ReviewResult = {
    schemaVersion: 1,
    id: 'review_editorial',
    createdAt: timestamp,
    jobId: plan.jobId,
    planRevision: plan.revision,
    variantId: 'landscape',
    reviewerId: 'independent_reviewer',
    profileId: profile.id,
    profileRevision: profile.revision,
    outcome: 'pass',
    checks: EDITORIAL_REVIEW_CHECKS.map((id) => ({ id, outcome: 'pass' as const })),
    coverage: [
      {
        sceneId: 'intro',
        range: { startUs: 0, endUs: 5_000_000 },
        modalities: ['text', 'image', 'audio', 'video'],
      },
    ],
    findingIds: [],
    limitations: [],
  };
  return { pack, profile, task, review };
}

it('creates fresh independent review work for every required editorial concern', () => {
  const { task } = fixture();
  expect(task.requiredChecks).toEqual([
    'accuracy',
    'demo-success',
    'narration-fidelity',
    'framing',
    'captions',
    'pacing',
    'masking',
  ]);
  expect(task.producerAssertionsAccepted).toBe(false);
  expect(task.evidenceArtifactIds).toEqual(
    expect.arrayContaining(['frame_intro', 'clip_intro', 'transcript_intro', 'audio_intro']),
  );
});

it('accepts a complete reviewer submission without letting it directly finalize delivery', () => {
  const { task, review } = fixture();
  expect(validateEditorialReviewSubmission({ task, review, findings: [] })).toEqual({
    accepted: true,
    marksDeliveryReady: false,
  });
});

it('rejects producer self-review, incomplete checks, incomplete coverage, and foreign evidence', () => {
  const { pack, profile, task, review } = fixture();
  expect(() =>
    buildFreshReviewerTask({
      id: 'task_self_review',
      createdAt: timestamp,
      pack,
      profile,
      reviewerId: 'video_producer',
      producerActorId: 'video_producer',
      reviewerModalities: ['text', 'image', 'audio', 'video'],
    }),
  ).toThrow('EDITORIAL_REVIEW_NOT_INDEPENDENT');
  expect(() =>
    validateEditorialReviewSubmission({
      task,
      review: { ...review, outcome: 'fail', checks: review.checks.slice(0, 6) },
      findings: [],
    }),
  ).toThrow('EDITORIAL_REVIEW_CHECKS_INCOMPLETE');
  expect(() =>
    validateEditorialReviewSubmission({
      task,
      review: { ...review, outcome: 'fail', coverage: [] },
      findings: [],
    }),
  ).toThrow('EDITORIAL_REVIEW_COVERAGE_INCOMPLETE');
  const finding: QualityFinding = {
    schemaVersion: 1,
    id: 'finding_caption',
    createdAt: timestamp,
    jobId: task.jobId,
    sceneId: 'intro',
    variantId: task.variantId,
    code: 'CAPTION_OVERLAP',
    severity: 'error',
    message: 'Caption covers the demonstrated control.',
    range: { startUs: 1_000_000, endUs: 2_000_000 },
    evidenceArtifactIds: ['foreign_artifact'],
    repair: 'composition',
    materialChange: false,
  };
  expect(() =>
    validateEditorialReviewSubmission({
      task,
      review: { ...review, outcome: 'fail', findingIds: [finding.id] },
      findings: [finding],
    }),
  ).toThrow('EDITORIAL_REVIEW_FINDING_INVALID');
});
