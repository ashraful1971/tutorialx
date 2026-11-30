import {
  type EditorialReviewCheck,
  type QualityFinding,
  type QualityProfile,
  qualityFindingSchema,
  qualityProfileSchema,
  type ReviewerTaskPack,
  type ReviewModality,
  type ReviewPack,
  type ReviewResult,
  reviewerTaskPackSchema,
  reviewPackSchema,
  reviewResultSchema,
  type TimeRange,
} from '@tutorialx/contracts';
import { assessReviewPackCoverage } from './review-pack.js';

export const EDITORIAL_REVIEW_CHECKS: readonly EditorialReviewCheck[] = [
  'accuracy',
  'demo-success',
  'narration-fidelity',
  'framing',
  'captions',
  'pacing',
  'masking',
];

export function buildFreshReviewerTask(input: {
  id: string;
  createdAt: string;
  pack: ReviewPack;
  profile: QualityProfile;
  reviewerId: string;
  producerActorId: string;
  reviewerModalities: readonly ReviewModality[];
}): ReviewerTaskPack {
  const pack = reviewPackSchema.parse(input.pack);
  const profile = qualityProfileSchema.parse(input.profile);
  if (input.reviewerId === input.producerActorId)
    throw new Error('EDITORIAL_REVIEW_NOT_INDEPENDENT');
  const coverage = assessReviewPackCoverage({
    pack,
    profile,
    reviewerModalities: input.reviewerModalities,
  });
  if (!coverage.ready) throw new Error('EDITORIAL_REVIEW_CAPABILITY_MISSING');
  return reviewerTaskPackSchema.parse({
    schemaVersion: 1,
    id: input.id,
    createdAt: input.createdAt,
    jobId: pack.jobId,
    planRevision: pack.planRevision,
    variantId: pack.variantId,
    profileId: pack.profileId,
    profileRevision: pack.profileRevision,
    reviewPackId: pack.id,
    reviewerId: input.reviewerId,
    producerActorId: input.producerActorId,
    reviewerModalities: input.reviewerModalities,
    requiredChecks: EDITORIAL_REVIEW_CHECKS,
    requiredCoverage: pack.scenes.map((scene) => ({
      sceneId: scene.sceneId,
      range: scene.range,
      modalities: profile.requiredModalities,
    })),
    evidenceArtifactIds: [...new Set(pack.evidence.map((item) => item.artifactId))],
    producerAssertionsAccepted: false,
    outputSchemaId: 'urn:tutorialx:schema:1:ReviewResult',
  });
}

function covers(range: TimeRange, candidates: readonly TimeRange[]) {
  let cursor = range.startUs;
  for (const candidate of [...candidates].sort((left, right) => left.startUs - right.startUs)) {
    if (candidate.endUs <= cursor || candidate.startUs > cursor) continue;
    cursor = Math.max(cursor, candidate.endUs);
    if (cursor >= range.endUs) return true;
  }
  return false;
}

/** Accepts observations for later readiness resolution; never promotes delivery on its own. */
export function validateEditorialReviewSubmission(input: {
  task: ReviewerTaskPack;
  review: ReviewResult;
  findings: readonly QualityFinding[];
}): { accepted: true; marksDeliveryReady: false } {
  const task = reviewerTaskPackSchema.parse(input.task);
  const review = reviewResultSchema.parse(input.review);
  const findings = input.findings.map((finding) => qualityFindingSchema.parse(finding));
  if (
    review.jobId !== task.jobId ||
    review.planRevision !== task.planRevision ||
    review.variantId !== task.variantId ||
    review.profileId !== task.profileId ||
    review.profileRevision !== task.profileRevision ||
    review.reviewerId !== task.reviewerId
  )
    throw new Error('EDITORIAL_REVIEW_TASK_MISMATCH');
  const checks = new Map(review.checks.map((check) => [check.id, check.outcome]));
  if (
    checks.size !== review.checks.length ||
    task.requiredChecks.some((check) => !checks.has(check))
  )
    throw new Error('EDITORIAL_REVIEW_CHECKS_INCOMPLETE');
  for (const required of task.requiredCoverage)
    for (const modality of required.modalities) {
      const ranges = review.coverage
        .filter(
          (coverage) =>
            coverage.sceneId === required.sceneId && coverage.modalities.includes(modality),
        )
        .map((coverage) => coverage.range);
      if (!covers(required.range, ranges)) throw new Error('EDITORIAL_REVIEW_COVERAGE_INCOMPLETE');
    }
  const allowedEvidence = new Set(task.evidenceArtifactIds);
  if (
    findings.some(
      (finding) =>
        finding.jobId !== task.jobId ||
        finding.variantId !== task.variantId ||
        finding.evidenceArtifactIds.some((id) => !allowedEvidence.has(id)),
    )
  )
    throw new Error('EDITORIAL_REVIEW_FINDING_INVALID');
  const findingIds = new Set(findings.map((finding) => finding.id));
  if (review.findingIds.some((id) => !findingIds.has(id)))
    throw new Error('EDITORIAL_REVIEW_FINDING_INVALID');
  return { accepted: true, marksDeliveryReady: false };
}
