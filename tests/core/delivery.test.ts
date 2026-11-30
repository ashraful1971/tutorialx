import { createHash } from 'node:crypto';
import type {
  ArtifactManifest,
  CurrentDeliveryPointer,
  PlanRevision,
  QualityFinding,
  ReviewResult,
  Timeline,
} from '@tutorialx/contracts';
import { currentDeliveryPointerSchema, deliveryManifestSchema } from '@tutorialx/contracts';
import {
  buildFreshReviewerTask,
  buildReviewPack,
  commitCurrentDelivery,
  createDeliveryPackage,
  createNarrationQualityProfile,
  type DeliveryCommitGuard,
  type DeliveryCommitStore,
  type DeliveryPackageInput,
  type DeliveryPackageStore,
  deliveryPackageDirectory,
  EDITORIAL_REVIEW_CHECKS,
  planDeliveryPackage,
  TECHNICAL_QUALITY_CHECKS,
  type TechnicalQualityReport,
  verifyDeliveryPackage,
} from '@tutorialx/core';
import { expect, it } from 'vitest';
import { digest, samplePlan, timestamp } from '../fixtures/contracts.js';

const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const settingsDigest = 'b'.repeat(64);

class MemoryDelivery implements DeliveryPackageStore {
  readonly sealed = new Map<string, Map<string, Uint8Array>>();
  readonly operations: string[] = [];
  failWriteOf: string | null = null;
  corruptCopyOf: string | null = null;
  constructor(readonly sources: ReadonlyMap<string, Uint8Array>) {}
  key = (target: { variantId: string; packageId: string }) => deliveryPackageDirectory(target);
  async begin(target: { variantId: string; packageId: string }) {
    if (this.sealed.has(this.key(target))) throw new Error('DELIVERY_PACKAGE_EXISTS');
    const staged = new Map<string, Uint8Array>();
    const put = (path: string, bytes: Uint8Array) => {
      if (this.failWriteOf === path) throw new Error('disk full');
      staged.set(path, bytes);
      this.operations.push(`write:${path}`);
      return { digest: sha(bytes), sizeBytes: bytes.byteLength };
    };
    return {
      copyArtifact: async (path: string, artifact: ArtifactManifest) => {
        const bytes = this.sources.get(artifact.id) ?? new Uint8Array();
        return put(path, this.corruptCopyOf === artifact.id ? bytes.slice(1) : bytes);
      },
      writeText: async (path: string, content: string) =>
        put(path, new TextEncoder().encode(content)),
      seal: async () => {
        if (this.sealed.has(this.key(target))) throw new Error('DELIVERY_PACKAGE_EXISTS');
        this.sealed.set(this.key(target), staged);
        this.operations.push('seal');
      },
      abort: async () => {
        staged.clear();
        this.operations.push('abort');
      },
    };
  }
  async inspect(target: { variantId: string; packageId: string }) {
    const files = this.sealed.get(this.key(target));
    if (!files) return null;
    return {
      files: [...files].map(([path, bytes]) => ({
        path,
        digest: sha(bytes),
        sizeBytes: bytes.byteLength,
      })),
    };
  }
  async readText(target: { variantId: string; packageId: string }, path: string) {
    const bytes = this.sealed.get(this.key(target))?.get(path);
    if (!bytes) throw new Error('missing');
    return new TextDecoder().decode(bytes);
  }
}

class MemoryPointer implements DeliveryCommitStore {
  current: unknown | null = null;
  locked = false;
  failCommit = false;
  async lock(): Promise<DeliveryCommitGuard> {
    if (this.locked) throw new Error('DELIVERY_POINTER_LOCKED');
    this.locked = true;
    return {
      read: async () => this.current,
      commit: async (pointer: CurrentDeliveryPointer) => {
        if (this.failCommit) throw new Error('rename failed');
        this.current = structuredClone(pointer);
      },
      invalidate: async () => undefined,
      release: async () => {
        this.locked = false;
      },
    };
  }
}

function artifact(
  id: string,
  kind: ArtifactManifest['kind'],
  mimeType: string,
  bytes: Uint8Array,
  media: ArtifactManifest['media'] = null,
): ArtifactManifest {
  return {
    schemaVersion: 1,
    id,
    createdAt: timestamp,
    workspaceId: 'workspace_demo',
    jobId: 'job_example',
    kind,
    mimeType,
    storage: { kind: 'local', path: `work/${id}` },
    digest: sha(bytes),
    sizeBytes: bytes.byteLength,
    media,
    provenance: {
      stageId: 'render',
      attemptId: 'attempt_1',
      inputDigests: [],
      provider: null,
      settingsDigest,
      templateDigest: null,
    },
  };
}

function fixture(options: { thumbnail?: boolean } = {}) {
  const base = samplePlan();
  const plan: PlanRevision = structuredClone(base);
  plan.effective.settings.variants[0]!.thumbnail = options.thumbnail ?? true;
  const bytes = new Map<string, Uint8Array>([
    ['final_video', new TextEncoder().encode('video-bytes')],
    ['final_srt', new TextEncoder().encode('1\n00:00:00,000 --> 00:00:01,000\nHi\n')],
    ['final_thumb', new TextEncoder().encode('png-bytes')],
  ]);
  const video = artifact('final_video', 'video', 'video/mp4', bytes.get('final_video')!, {
    durationUs: 5_000_000,
    width: 1920,
    height: 1080,
    frameRate: { numerator: 30, denominator: 1 },
    videoCodec: 'h264',
    audioCodec: 'aac',
    sampleRate: 48_000,
    channels: 2,
  });
  const srt = artifact('final_srt', 'subtitles', 'application/x-subrip', bytes.get('final_srt')!);
  const thumb = artifact('final_thumb', 'image', 'image/png', bytes.get('final_thumb')!, {
    durationUs: null,
    width: 1280,
    height: 720,
    frameRate: null,
    videoCodec: null,
    audioCodec: null,
    sampleRate: null,
    channels: null,
  });
  const timeline: Timeline = {
    schemaVersion: 1,
    id: 'timeline_delivery',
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
        id: 'visual_delivery',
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
  const reviewPack = buildReviewPack({
    id: 'pack_delivery',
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
    id: 'task_delivery',
    createdAt: timestamp,
    pack: reviewPack,
    profile,
    reviewerId: 'independent_reviewer',
    producerActorId: 'video_producer',
    reviewerModalities: ['text', 'image', 'audio', 'video'],
  });
  const review: ReviewResult = {
    schemaVersion: 1,
    id: 'review_delivery',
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
  const technical: TechnicalQualityReport = {
    passed: true,
    checks: TECHNICAL_QUALITY_CHECKS.map((id) => ({ id, outcome: 'pass' as const, findings: [] })),
    findings: [],
  };
  const input: DeliveryPackageInput = {
    packageId: 'delivery_landscape_1',
    createdAt: timestamp,
    plan,
    variantId: 'landscape',
    settingsDigest,
    profile,
    video,
    subtitles: { srt },
    thumbnail: options.thumbnail === false ? null : thumb,
    technical: { videoArtifactId: video.id, report: technical },
    reviewPack,
    reviews: [{ task, review, findings: [] }],
    attribution: ['Music: "Calm" by Example Artist, CC BY 4.0'],
    providerVersions: { hyperframes: '1' },
    templateDigests: [digest],
  };
  return { plan, bytes, input, profile, review, task };
}

function repository(plan: PlanRevision, revision = 3) {
  return {
    read: async () => ({
      brief: {} as never,
      status: {
        jobId: plan.jobId,
        revision,
        lifecycle: 'running' as const,
        waitReason: null,
        delivery: null,
        completedStages: 1,
        totalStages: 2,
      },
    }),
    plans: async () => [plan],
  };
}

const target = { variantId: 'landscape', packageId: 'delivery_landscape_1' };

it('writes an immutable per-variant package with video, selected subtitles/thumbnail, checksums, attribution, and quality manifests', async () => {
  const { bytes, input, plan } = fixture();
  const store = new MemoryDelivery(bytes);
  const receipt = await createDeliveryPackage(store, input);

  expect(receipt.directory).toBe('output/landscape/delivery_landscape_1');
  expect(receipt.externalPublishing).toBe('not-performed');
  expect(store.operations.at(-1)).toBe('seal');
  expect(store.operations.at(-2)).toBe('write:manifest.json');
  const manifest = deliveryManifestSchema.parse(
    JSON.parse(await store.readText(target, 'manifest.json')),
  );
  expect(manifest.files.map((file) => [file.role, file.path])).toEqual([
    ['video', 'video.mp4'],
    ['srt', 'subtitles.srt'],
    ['thumbnail', 'thumbnail.png'],
    ['quality-report', 'quality.json'],
    ['attribution', 'attribution.txt'],
  ]);
  expect(manifest.files[0]).toMatchObject({
    artifactId: 'final_video',
    digest: sha(bytes.get('final_video')!),
  });
  expect(manifest.attribution).toEqual(input.attribution);
  expect(manifest.planRevision).toBe(plan.revision);
  expect(manifest.reviewResultIds).toEqual(['review_delivery']);
  const quality = JSON.parse(await store.readText(target, 'quality.json'));
  expect(quality).toMatchObject({
    outcome: 'ready',
    format: { container: 'mp4', width: 1920, height: 1080, durationUs: 5_000_000 },
    editorial: { reviews: [{ reviewerId: 'independent_reviewer' }] },
  });
  expect(await store.readText(target, 'attribution.txt')).toContain('CC BY 4.0');
  await expect(
    verifyDeliveryPackage(store, target, { jobId: plan.jobId, planId: plan.id, planRevision: 1 }),
  ).resolves.toMatchObject({ id: 'delivery_landscape_1' });

  // Immutable: the same package identity can never be rewritten.
  await expect(createDeliveryPackage(store, input)).rejects.toThrow('DELIVERY_PACKAGE_EXISTS');
});

it('omits unrequested subtitles and thumbnails and rejects selection mismatches', () => {
  const { input } = fixture({ thumbnail: false });
  expect(planDeliveryPackage(input).files.map((file) => file.role)).toEqual([
    'video',
    'srt',
    'quality-report',
    'attribution',
  ]);
  const withThumb = fixture();
  expect(() => planDeliveryPackage({ ...withThumb.input, thumbnail: null })).toThrow(
    'DELIVERY_THUMBNAIL_SELECTION_MISMATCH',
  );
  expect(() => planDeliveryPackage({ ...withThumb.input, subtitles: {} })).toThrow(
    'DELIVERY_SUBTITLE_SELECTION_MISMATCH',
  );
  expect(() =>
    planDeliveryPackage({
      ...withThumb.input,
      subtitles: { ...withThumb.input.subtitles, vtt: withThumb.input.subtitles.srt! },
    }),
  ).toThrow('DELIVERY_SUBTITLE_SELECTION_MISMATCH');
});

it('refuses to package until technical and fresh independent editorial gates pass for this exact video', () => {
  const { input, review, task } = fixture();
  const failedCheck = {
    ...input.technical.report,
    passed: false,
    checks: input.technical.report.checks.map((check) =>
      check.id === 'duration' ? { ...check, outcome: 'fail' as const } : check,
    ),
  };
  expect(() =>
    planDeliveryPackage({ ...input, technical: { ...input.technical, report: failedCheck } }),
  ).toThrow('DELIVERY_TECHNICAL_QUALITY_NOT_PASSED');
  expect(() =>
    planDeliveryPackage({ ...input, technical: { ...input.technical, videoArtifactId: 'other' } }),
  ).toThrow('DELIVERY_TECHNICAL_ARTIFACT_MISMATCH');
  // Producer assertions alone (no review) cannot finalize.
  expect(() => planDeliveryPackage({ ...input, reviews: [] })).toThrow(
    'DELIVERY_EDITORIAL_REVIEW_MISSING',
  );
  expect(() =>
    planDeliveryPackage({
      ...input,
      reviews: [{ task: { ...task, producerActorId: task.reviewerId }, review, findings: [] }],
    }),
  ).toThrow('DELIVERY_EDITORIAL_REVIEW_INVALID');
  expect(() =>
    planDeliveryPackage({
      ...input,
      reviews: [{ task, review: { ...review, outcome: 'fail' }, findings: [] }],
    }),
  ).toThrow('DELIVERY_EDITORIAL_REVIEW_NOT_PASSED');
  const finding: QualityFinding = {
    schemaVersion: 1,
    id: 'finding_blocking',
    createdAt: timestamp,
    jobId: review.jobId,
    sceneId: 'intro',
    variantId: 'landscape',
    code: 'CAPTION_OVERLAP',
    severity: 'error',
    message: 'Caption covers the control.',
    range: { startUs: 1, endUs: 2 },
    evidenceArtifactIds: ['frame_intro'],
    repair: 'composition',
    materialChange: false,
  };
  expect(() =>
    planDeliveryPackage({
      ...input,
      reviews: [{ task, review: { ...review, findingIds: [finding.id] }, findings: [finding] }],
    }),
  ).toThrow('DELIVERY_EDITORIAL_REVIEW_NOT_PASSED');
  // Non-blocking observations are retained as quality evidence.
  const warning = { ...finding, id: 'finding_note', severity: 'warning' as const };
  expect(
    planDeliveryPackage({
      ...input,
      reviews: [{ task, review: { ...review, findingIds: [warning.id] }, findings: [warning] }],
    }).quality.warnings,
  ).toHaveLength(1);
});

it('rejects artifacts from another settings snapshot, mismatched variant media, or a stale review pack', () => {
  const { input } = fixture();
  expect(() =>
    planDeliveryPackage({
      ...input,
      video: { ...input.video, provenance: { ...input.video.provenance, settingsDigest: digest } },
    }),
  ).toThrow('DELIVERY_ARTIFACT_SCOPE_MISMATCH');
  expect(() =>
    planDeliveryPackage({
      ...input,
      video: { ...input.video, media: { ...input.video.media!, width: 1280 } },
    }),
  ).toThrow('DELIVERY_VIDEO_VARIANT_MISMATCH');
  expect(() =>
    planDeliveryPackage({
      ...input,
      reviewPack: { ...input.reviewPack, finalVideoArtifactId: 'older_video' },
    }),
  ).toThrow('DELIVERY_REVIEW_SCOPE_MISMATCH');
});

it('a failed or corrupt package write never becomes a delivery and leaves prior packages intact', async () => {
  const { bytes, input } = fixture();
  const store = new MemoryDelivery(bytes);
  await createDeliveryPackage(store, input);
  const before = structuredClone([...store.sealed.keys()]);

  const next = { ...input, packageId: 'delivery_landscape_2' };
  const nextTarget = { variantId: 'landscape', packageId: 'delivery_landscape_2' };
  store.failWriteOf = 'attribution.txt';
  await expect(createDeliveryPackage(store, next)).rejects.toThrow('disk full');
  expect(store.operations.at(-1)).toBe('abort');
  expect(await store.inspect(nextTarget)).toBeNull();

  store.failWriteOf = null;
  store.corruptCopyOf = 'final_video';
  await expect(createDeliveryPackage(store, next)).rejects.toThrow(
    'DELIVERY_PACKAGE_BYTES_MISMATCH',
  );
  expect(await store.inspect(nextTarget)).toBeNull();
  expect([...store.sealed.keys()]).toEqual(before);
});

it('commits the current pointer only for complete verified packages and keeps the last accepted delivery otherwise', async () => {
  const { bytes, input, plan } = fixture();
  const store = new MemoryDelivery(bytes);
  const pointers = new MemoryPointer();
  const common = {
    repository: repository(plan, 3),
    store,
    pointers,
    jobId: plan.jobId,
    jobRevision: 3,
    planRevision: plan.revision,
  };

  // Nothing is current before a complete package exists.
  await expect(commitCurrentDelivery({ ...common, packages: [target] })).rejects.toThrow(
    'DELIVERY_PACKAGE_MISSING',
  );
  expect(pointers.current).toBeNull();
  expect(pointers.locked).toBe(false);

  await createDeliveryPackage(store, input);
  const first = await commitCurrentDelivery({ ...common, packages: [target] });
  expect(first).toMatchObject({ advanced: true, externalPublishing: 'not-performed' });
  expect(currentDeliveryPointerSchema.parse(pointers.current)).toMatchObject({
    status: 'ready',
    jobRevision: 3,
    manifestIds: ['delivery_landscape_1'],
  });
  const accepted = structuredClone(pointers.current);

  // Idempotent re-commit.
  expect(await commitCurrentDelivery({ ...common, packages: [target] })).toMatchObject({
    advanced: false,
  });

  // A partial replacement (missing quality manifest) is never exposed.
  const next = { variantId: 'landscape', packageId: 'delivery_landscape_2' };
  await createDeliveryPackage(store, { ...input, packageId: next.packageId });
  store.sealed.get(deliveryPackageDirectory(next))!.delete('quality.json');
  const newer = { ...common, repository: repository(plan, 4), jobRevision: 4 };
  await expect(commitCurrentDelivery({ ...newer, packages: [next] })).rejects.toThrow(
    'DELIVERY_PACKAGE_INCOMPLETE',
  );
  expect(pointers.current).toEqual(accepted);

  // Corrupted bytes, tampered extras, and wrong-scope packages are rejected too.
  const third = { variantId: 'landscape', packageId: 'delivery_landscape_3' };
  await createDeliveryPackage(store, { ...input, packageId: third.packageId });
  store.sealed.get(deliveryPackageDirectory(third))!.set('video.mp4', new Uint8Array([1]));
  await expect(commitCurrentDelivery({ ...newer, packages: [third] })).rejects.toThrow(
    'DELIVERY_PACKAGE_INCOMPLETE',
  );
  const fourth = { variantId: 'landscape', packageId: 'delivery_landscape_4' };
  await createDeliveryPackage(store, { ...input, packageId: fourth.packageId });
  store.sealed.get(deliveryPackageDirectory(fourth))!.set('extra.bin', new Uint8Array([1]));
  await expect(commitCurrentDelivery({ ...newer, packages: [fourth] })).rejects.toThrow(
    'DELIVERY_PACKAGE_INCOMPLETE',
  );
  expect(pointers.current).toEqual(accepted);

  // A pointer-write failure also leaves the previous delivery current and releases the guard.
  const good = { variantId: 'landscape', packageId: 'delivery_landscape_5' };
  await createDeliveryPackage(store, { ...input, packageId: good.packageId });
  pointers.failCommit = true;
  await expect(commitCurrentDelivery({ ...newer, packages: [good] })).rejects.toThrow(
    'rename failed',
  );
  expect(pointers.current).toEqual(accepted);
  expect(pointers.locked).toBe(false);
  pointers.failCommit = false;

  // Stale, superseded, incomplete-variant, and cancelled commits are rejected.
  await expect(
    commitCurrentDelivery({
      ...common,
      repository: repository(plan, 2),
      jobRevision: 2,
      packages: [good],
    }),
  ).rejects.toThrow('DELIVERY_POINTER_STALE');
  await expect(commitCurrentDelivery({ ...newer, packages: [] })).rejects.toThrow(
    'DELIVERY_VARIANTS_INCOMPLETE',
  );
  await expect(
    commitCurrentDelivery({ ...newer, packages: [good, { ...good, variantId: 'reel' }] }),
  ).rejects.toThrow('DELIVERY_VARIANTS_INCOMPLETE');
  await expect(
    commitCurrentDelivery({
      ...newer,
      repository: { ...newer.repository, plans: async () => [plan, { ...plan, revision: 2 }] },
      packages: [good],
    }),
  ).rejects.toThrow('DELIVERY_PLAN_SUPERSEDED');
  await expect(
    commitCurrentDelivery({
      ...newer,
      repository: {
        ...newer.repository,
        read: async () => ({
          brief: {} as never,
          status: { ...(await newer.repository.read()).status, lifecycle: 'cancelled' as const },
        }),
      },
      packages: [good],
    }),
  ).rejects.toThrow('DELIVERY_JOB_NOT_COMMITTABLE');
  expect(pointers.current).toEqual(accepted);

  // A complete newer package advances atomically; an invalidated pointer can be replaced too.
  await commitCurrentDelivery({ ...newer, packages: [good] });
  expect(pointers.current).toMatchObject({ jobRevision: 4, manifestIds: ['delivery_landscape_5'] });
  pointers.current = {
    schemaVersion: 1,
    jobId: plan.jobId,
    jobRevision: 5,
    status: 'invalidated',
    previousRevision: 4,
  };
  await commitCurrentDelivery({
    ...common,
    repository: repository(plan, 5),
    jobRevision: 5,
    packages: [good],
  });
  expect(pointers.current).toMatchObject({ status: 'ready', jobRevision: 5 });
});

it('requires every approved variant before exposing a job delivery and never publishes externally', async () => {
  const { bytes, input, plan } = fixture();
  const reel = structuredClone(plan);
  reel.effective.settings.variants.push({
    ...reel.effective.settings.variants[0]!,
    id: 'reel',
    aspectRatio: '9:16',
    width: 1080,
    height: 1920,
    thumbnail: false,
  });
  const store = new MemoryDelivery(bytes);
  const pointers = new MemoryPointer();
  await createDeliveryPackage(store, input);
  const common = {
    repository: repository(reel, 3),
    store,
    pointers,
    jobId: reel.jobId,
    jobRevision: 3,
    planRevision: reel.revision,
  };
  await expect(commitCurrentDelivery({ ...common, packages: [target] })).rejects.toThrow(
    'DELIVERY_VARIANTS_INCOMPLETE',
  );
  expect(pointers.current).toBeNull();
  // The package store exposes only local staging/inspection operations.
  expect(
    Object.keys(store).concat(Object.getOwnPropertyNames(MemoryDelivery.prototype)),
  ).not.toEqual(expect.arrayContaining([expect.stringMatching(/publish|upload|notify|post/i)]));
});
