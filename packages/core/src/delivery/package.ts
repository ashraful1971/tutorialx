import {
  type ArtifactManifest,
  artifactManifestSchema,
  type DeliveryManifest,
  type DeliveryQualityManifest,
  deliveryManifestSchema,
  deliveryQualityManifestSchema,
  digestSchema,
  idSchema,
  type PlanRevision,
  planRevisionSchema,
  type QualityFinding,
  type QualityProfile,
  qualityProfileSchema,
  type ReviewerTaskPack,
  type ReviewPack,
  type ReviewResult,
  reviewPackSchema,
  timestampSchema,
} from '@tutorialx/contracts';
import {
  EDITORIAL_REVIEW_CHECKS,
  validateEditorialReviewSubmission,
} from '../quality/editorial-review.js';
import { assessReviewPackCoverage } from '../quality/review-pack.js';
import { TECHNICAL_QUALITY_CHECKS, type TechnicalQualityReport } from '../quality/technical.js';

export interface MeasuredPackageFile {
  digest: string;
  sizeBytes: number;
}

export interface DeliveryPackageTarget {
  variantId: string;
  packageId: string;
}

/** Exclusive, uncommitted package area. Nothing in it is visible as a delivery until `seal`. */
export interface DeliveryPackageWriter {
  /** Copy complete, previously accepted artifact bytes and report the bytes actually written. */
  copyArtifact(path: string, artifact: ArtifactManifest): Promise<MeasuredPackageFile>;
  writeText(path: string, content: string): Promise<MeasuredPackageFile>;
  /** Atomically expose the whole directory as `output/<variant>/<package>/`; never overwrites. */
  seal(): Promise<void>;
  /** Discard every staged byte; a sealed package is not affected. */
  abort(): Promise<void>;
}

export interface InspectedDeliveryPackage {
  /** Every file in the sealed package, measured from stored bytes, including `manifest.json`. */
  files: readonly (MeasuredPackageFile & { path: string })[];
}

/** Local delivery destination. It deliberately has no upload, notification, or publish operation. */
export interface DeliveryPackageStore {
  /** Fails if the package identity already exists. */
  begin(target: DeliveryPackageTarget): Promise<DeliveryPackageWriter>;
  inspect(target: DeliveryPackageTarget): Promise<InspectedDeliveryPackage | null>;
  readText(target: DeliveryPackageTarget, path: string): Promise<string>;
}

export interface DeliveryReviewSubmission {
  task: ReviewerTaskPack;
  review: ReviewResult;
  findings: readonly QualityFinding[];
}

export interface DeliveryPackageInput {
  packageId: string;
  createdAt: string;
  plan: PlanRevision;
  variantId: string;
  settingsDigest: string;
  profile: QualityProfile;
  /** Accepted final video for exactly this variant. */
  video: ArtifactManifest;
  /** Accepted sidecar subtitle artifacts keyed by requested format. */
  subtitles: Partial<Record<'srt' | 'vtt', ArtifactManifest>>;
  thumbnail: ArtifactManifest | null;
  technical: { videoArtifactId: string; report: TechnicalQualityReport };
  reviewPack: ReviewPack;
  reviews: readonly DeliveryReviewSubmission[];
  attribution: readonly string[];
  providerVersions: Readonly<Record<string, string>>;
  templateDigests: readonly string[];
}

export interface DeliveryPackageReceipt {
  target: DeliveryPackageTarget;
  /** Package directory relative to the job root. */
  directory: string;
  manifest: DeliveryManifest;
  manifestDigest: string;
  /** Packaging never uploads or notifies; any publisher is a separate authorized capability. */
  externalPublishing: 'not-performed';
}

export const DELIVERY_MANIFEST_PATH = 'manifest.json';
export const DELIVERY_QUALITY_PATH = 'quality.json';
export const DELIVERY_ATTRIBUTION_PATH = 'attribution.txt';
const NO_ATTRIBUTION = 'No third-party attribution was declared for this video.\n';

export function deliveryPackageDirectory(target: DeliveryPackageTarget): string {
  return `output/${idSchema.parse(target.variantId)}/${idSchema.parse(target.packageId)}`;
}

function fail(code: string): never {
  throw new Error(code);
}

function sameRate(
  left: { numerator: number; denominator: number },
  right: { numerator: number; denominator: number },
) {
  return (
    BigInt(left.numerator) * BigInt(right.denominator) ===
    BigInt(right.numerator) * BigInt(left.denominator)
  );
}

function imageExtension(mimeType: string): string {
  const extension: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
  };
  return extension[mimeType] ?? fail('DELIVERY_THUMBNAIL_FORMAT_UNSUPPORTED');
}

const SUBTITLE_MIME: Record<'srt' | 'vtt', readonly string[]> = {
  srt: ['application/x-subrip', 'text/srt'],
  vtt: ['text/vtt'],
};
const VIDEO_MIME = { mp4: 'video/mp4', webm: 'video/webm' } as const;

interface PlannedFile {
  role: DeliveryManifest['files'][number]['role'];
  path: string;
  artifact: ArtifactManifest | null;
}

/** Validate every readiness gate and return the exact package layout; performs no I/O. */
export function planDeliveryPackage(input: DeliveryPackageInput): {
  files: readonly PlannedFile[];
  quality: DeliveryQualityManifest;
  attributionText: string;
} {
  const plan = planRevisionSchema.parse(input.plan);
  const profile = qualityProfileSchema.parse(input.profile);
  const pack = reviewPackSchema.parse(input.reviewPack);
  const video = artifactManifestSchema.parse(input.video);
  const packageId = idSchema.parse(input.packageId);
  const createdAt = timestampSchema.parse(input.createdAt);
  const settingsDigest = digestSchema.parse(input.settingsDigest);
  const settings = plan.effective.settings;
  const variant = settings.variants.find((candidate) => candidate.id === input.variantId);
  if (!variant) fail('DELIVERY_VARIANT_UNKNOWN');
  if (settings.qualityProfileId !== profile.id) fail('DELIVERY_PROFILE_MISMATCH');

  const subtitles = (['srt', 'vtt'] as const).flatMap((format) => {
    const artifact = input.subtitles[format];
    return artifact ? [{ format, artifact: artifactManifestSchema.parse(artifact) }] : [];
  });
  const thumbnail = input.thumbnail ? artifactManifestSchema.parse(input.thumbnail) : null;

  // Exact approved assets: every delivered artifact belongs to this job and resolved settings.
  for (const artifact of [video, ...subtitles.map((item) => item.artifact), thumbnail])
    if (
      artifact &&
      (artifact.jobId !== plan.jobId || artifact.provenance.settingsDigest !== settingsDigest)
    )
      fail('DELIVERY_ARTIFACT_SCOPE_MISMATCH');

  // Video must be the accepted media for this variant.
  const media = video.media;
  if (
    video.kind !== 'video' ||
    video.mimeType !== VIDEO_MIME[variant.container] ||
    !media ||
    media.width !== variant.width ||
    media.height !== variant.height ||
    !media.frameRate ||
    !sameRate(media.frameRate, variant.frameRate) ||
    !media.videoCodec ||
    !media.durationUs
  )
    fail('DELIVERY_VIDEO_VARIANT_MISMATCH');

  // Requested sidecar subtitles/thumbnail are complete, and nothing unrequested is delivered.
  const requestedFormats = new Set(
    settings.captions.mode === 'sidecar' || settings.captions.mode === 'both'
      ? settings.captions.formats
      : [],
  );
  if (
    subtitles.length !== requestedFormats.size ||
    subtitles.some(
      (item) =>
        !requestedFormats.has(item.format) ||
        item.artifact.kind !== 'subtitles' ||
        !SUBTITLE_MIME[item.format].includes(item.artifact.mimeType),
    )
  )
    fail('DELIVERY_SUBTITLE_SELECTION_MISMATCH');
  if (variant.thumbnail !== (thumbnail !== null)) fail('DELIVERY_THUMBNAIL_SELECTION_MISMATCH');
  if (thumbnail && thumbnail.kind !== 'image') fail('DELIVERY_THUMBNAIL_SELECTION_MISMATCH');

  // Deterministic checks must have passed for this exact final video.
  if (input.technical.videoArtifactId !== video.id) fail('DELIVERY_TECHNICAL_ARTIFACT_MISMATCH');
  const technicalChecks = new Map(input.technical.report.checks.map((check) => [check.id, check]));
  const requiredTechnical = TECHNICAL_QUALITY_CHECKS.filter((id) =>
    profile.requiredChecks.includes(id),
  );
  if (
    !input.technical.report.passed ||
    requiredTechnical.length === 0 ||
    requiredTechnical.some((id) => technicalChecks.get(id)?.outcome !== 'pass')
  )
    fail('DELIVERY_TECHNICAL_QUALITY_NOT_PASSED');

  // Fresh independent review of this revision, never a producer assertion.
  if (
    pack.jobId !== plan.jobId ||
    pack.planRevision !== plan.revision ||
    pack.variantId !== variant.id ||
    pack.finalVideoArtifactId !== video.id ||
    pack.profileId !== profile.id ||
    pack.profileRevision !== profile.revision
  )
    fail('DELIVERY_REVIEW_SCOPE_MISMATCH');
  if (input.reviews.length === 0) fail('DELIVERY_EDITORIAL_REVIEW_MISSING');
  const warnings: DeliveryQualityManifest['warnings'] = [];
  const seenReviews = new Set<string>();
  for (const submission of input.reviews) {
    const { task, review } = submission;
    if (
      seenReviews.has(review.id) ||
      task.reviewPackId !== pack.id ||
      task.reviewerId === task.producerActorId
    )
      fail('DELIVERY_EDITORIAL_REVIEW_INVALID');
    seenReviews.add(review.id);
    if (
      !assessReviewPackCoverage({ pack, profile, reviewerModalities: task.reviewerModalities })
        .ready
    )
      fail('DELIVERY_EDITORIAL_REVIEW_INVALID');
    validateEditorialReviewSubmission(submission);
    if (
      review.outcome !== 'pass' ||
      submission.findings.some((finding) => finding.severity === 'error')
    )
      fail('DELIVERY_EDITORIAL_REVIEW_NOT_PASSED');
    for (const finding of submission.findings)
      if (finding.severity !== 'error')
        warnings.push({
          findingId: finding.id,
          code: finding.code,
          severity: finding.severity,
          message: finding.message,
        });
  }

  const files: PlannedFile[] = [
    { role: 'video', path: `video.${variant.container}`, artifact: video },
    ...subtitles.map((item) => ({
      role: item.format,
      path: `subtitles.${item.format}`,
      artifact: item.artifact,
    })),
    ...(thumbnail
      ? [
          {
            role: 'thumbnail' as const,
            path: `thumbnail.${imageExtension(thumbnail.mimeType)}`,
            artifact: thumbnail,
          },
        ]
      : []),
    { role: 'quality-report', path: DELIVERY_QUALITY_PATH, artifact: null },
    { role: 'attribution', path: DELIVERY_ATTRIBUTION_PATH, artifact: null },
  ];

  const quality = deliveryQualityManifestSchema.parse({
    schemaVersion: 1,
    id: `${packageId}_quality`,
    createdAt,
    jobId: plan.jobId,
    planId: plan.id,
    planRevision: plan.revision,
    variantId: variant.id,
    settingsDigest,
    profileId: profile.id,
    profileRevision: profile.revision,
    outcome: 'ready',
    format: {
      container: variant.container,
      codec: variant.codec,
      videoCodec: media!.videoCodec,
      width: media!.width,
      height: media!.height,
      frameRate: media!.frameRate,
      durationUs: media!.durationUs,
      audioCodec: media!.audioCodec,
      sampleRate: media!.sampleRate,
      channels: media!.channels,
    },
    technical: {
      videoArtifactId: video.id,
      videoDigest: video.digest,
      checks: requiredTechnical.map((id) => ({ id, outcome: 'pass' })),
    },
    editorial: {
      reviewPackId: pack.id,
      checks: EDITORIAL_REVIEW_CHECKS,
      reviews: input.reviews.map(({ review }) => ({
        reviewResultId: review.id,
        reviewerId: review.reviewerId,
        outcome: 'pass',
      })),
      coveredSceneIds: pack.scenes.map((scene) => scene.sceneId),
    },
    warnings,
    limitations: [
      ...new Set([
        ...pack.limitations,
        ...input.reviews.flatMap((item) => item.review.limitations),
      ]),
    ],
  });
  const attribution = [...input.attribution];
  return {
    files,
    quality,
    attributionText: attribution.length ? `${attribution.join('\n')}\n` : NO_ATTRIBUTION,
  };
}

async function bestEffort(action: () => Promise<void>) {
  try {
    await action();
  } catch {
    // The original failure is the actionable one; the unsealed area is never exposed.
  }
}

/**
 * Build one immutable local delivery package. Every byte is staged and verified before one
 * atomic seal; any failure discards the staging area and leaves prior deliveries untouched.
 * This function never moves `output/current.json`.
 */
export async function createDeliveryPackage(
  store: DeliveryPackageStore,
  input: DeliveryPackageInput,
): Promise<DeliveryPackageReceipt> {
  const planned = planDeliveryPackage(input);
  const plan = planRevisionSchema.parse(input.plan);
  const target = {
    variantId: idSchema.parse(input.variantId),
    packageId: idSchema.parse(input.packageId),
  };
  const writer = await store.begin(target);
  let manifest: DeliveryManifest;
  let manifestDigest: string;
  try {
    const entries: DeliveryManifest['files'] = [];
    for (const file of planned.files) {
      let measured: MeasuredPackageFile;
      let artifactId: string;
      if (file.artifact) {
        measured = await writer.copyArtifact(file.path, file.artifact);
        if (
          measured.digest !== file.artifact.digest ||
          measured.sizeBytes !== file.artifact.sizeBytes
        )
          fail('DELIVERY_PACKAGE_BYTES_MISMATCH');
        artifactId = file.artifact.id;
      } else if (file.role === 'quality-report') {
        measured = await writer.writeText(
          file.path,
          `${JSON.stringify(planned.quality, null, 2)}\n`,
        );
        artifactId = planned.quality.id;
      } else {
        measured = await writer.writeText(file.path, planned.attributionText);
        artifactId = `${target.packageId}_attribution`;
      }
      entries.push({
        role: file.role,
        artifactId,
        path: file.path,
        digest: measured.digest,
        sizeBytes: measured.sizeBytes,
      });
    }
    manifest = deliveryManifestSchema.parse({
      schemaVersion: 1,
      id: target.packageId,
      createdAt: input.createdAt,
      jobId: plan.jobId,
      planId: plan.id,
      planRevision: plan.revision,
      variantId: target.variantId,
      settingsDigest: input.settingsDigest,
      reviewResultIds: planned.quality.editorial.reviews.map((review) => review.reviewResultId),
      files: entries,
      providerVersions: input.providerVersions,
      templateDigests: input.templateDigests,
      attribution: [...input.attribution],
    });
    manifestDigest = (
      await writer.writeText(DELIVERY_MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`)
    ).digest;
    await writer.seal();
  } catch (error) {
    await bestEffort(() => writer.abort());
    throw error;
  }
  return {
    target,
    directory: deliveryPackageDirectory(target),
    manifest,
    manifestDigest,
    externalPublishing: 'not-performed',
  };
}

/** Re-read a sealed package from storage and prove it is complete, current-scope, and ready. */
export async function verifyDeliveryPackage(
  store: DeliveryPackageStore,
  target: DeliveryPackageTarget,
  expected: { jobId: string; planId: string; planRevision: number },
): Promise<DeliveryManifest> {
  const inspected = await store.inspect(target);
  if (!inspected) fail('DELIVERY_PACKAGE_MISSING');
  const measured = new Map(inspected.files.map((file) => [file.path, file]));
  if (measured.size !== inspected.files.length || !measured.has(DELIVERY_MANIFEST_PATH))
    fail('DELIVERY_PACKAGE_INCOMPLETE');
  let manifest: DeliveryManifest;
  let quality: DeliveryQualityManifest;
  try {
    manifest = deliveryManifestSchema.parse(
      JSON.parse(await store.readText(target, DELIVERY_MANIFEST_PATH)),
    );
    const qualityEntry = manifest.files.find((file) => file.role === 'quality-report');
    if (!qualityEntry) fail('DELIVERY_PACKAGE_INCOMPLETE');
    quality = deliveryQualityManifestSchema.parse(
      JSON.parse(await store.readText(target, qualityEntry.path)),
    );
  } catch {
    return fail('DELIVERY_PACKAGE_INCOMPLETE');
  }
  if (
    manifest.id !== target.packageId ||
    manifest.variantId !== target.variantId ||
    manifest.jobId !== expected.jobId ||
    manifest.planId !== expected.planId ||
    manifest.planRevision !== expected.planRevision ||
    quality.variantId !== manifest.variantId ||
    quality.jobId !== manifest.jobId ||
    quality.planRevision !== manifest.planRevision ||
    quality.settingsDigest !== manifest.settingsDigest ||
    manifest.reviewResultIds.some(
      (id) => !quality.editorial.reviews.some((review) => review.reviewResultId === id),
    )
  )
    fail('DELIVERY_PACKAGE_SCOPE_MISMATCH');
  if (
    inspected.files.length !== manifest.files.length + 1 ||
    manifest.files.some((file) => {
      const actual = measured.get(file.path);
      return !actual || actual.digest !== file.digest || actual.sizeBytes !== file.sizeBytes;
    })
  )
    fail('DELIVERY_PACKAGE_INCOMPLETE');
  return manifest;
}
