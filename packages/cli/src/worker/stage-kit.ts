import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, extname, relative, resolve, sep } from 'node:path';
import type { PlaywrightCaptureOptions } from '@tutorialx/adapters';
import type {
  AlignmentProvider,
  ArtifactManifest,
  CaptionTrack,
  CaptureProvider,
  CompositionGraph,
  JobRepository,
  JsonObject,
  MediaMetadata,
  PlanRevision,
  ProviderSelection,
  QualityFinding,
  ResourceCoordinator,
  ReviewResult,
  SourceManifest,
  StageAttempt,
  Timeline,
  VideoSettings,
  VoiceProvider,
} from '@tutorialx/contracts';

/** Raised for deterministic, operator-actionable failures; the engine classifies them. */
export class StageFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly classification: 'transient' | 'permanent' | 'policy' = 'permanent',
  ) {
    super(message);
  }
}

export interface ToolPaths {
  ffmpeg: string;
  ffprobe: string;
  hyperframes: { executable: string; prefixArgs: readonly string[] };
}

/** Provider construction seam: defaults build the real adapters, tests inject fakes. */
export interface WorkerProviders {
  voice(
    selection: ProviderSelection,
    context: { workspaceId: string; settingsDigest: string },
  ): VoiceProvider | null;
  alignment(
    selection: ProviderSelection | null,
    context: { jobDirectory: string; language: string },
  ): Promise<AlignmentProvider | null> | AlignmentProvider | null;
  capture(options: PlaywrightCaptureOptions): CaptureProvider;
}

/** A review accepted through `job.submit`; the worker never authors its own review. */
export interface SubmittedReview {
  actorId: string;
  review: ReviewResult;
  findings: QualityFinding[];
}

export interface JobServices {
  artifacts(): Promise<ArtifactManifest[]>;
  attempts(): Promise<readonly StageAttempt[]>;
  reviews(): Promise<SubmittedReview[]>;
  jobRevision(): Promise<number>;
  repository: Pick<JobRepository, 'read' | 'plans'>;
  resources: Pick<ResourceCoordinator, 'acquireResource' | 'releaseResource'>;
  /** Identity under which the worker produced the media; reviewers must differ from it. */
  producerActorId: string;
}

export interface StageEnvironment {
  workspaceId: string;
  providers: WorkerProviders;
  services: JobServices;
  /** Repair rounds already spent on this job. */
  repairsUsed: number;
  jobId: string;
  jobDirectory: string;
  projectDirectory: string;
  plan: PlanRevision;
  settings: VideoSettings;
  settingsDigest: string;
  sources: readonly SourceManifest[];
  signal: AbortSignal;
  attemptId: string;
  tools: ToolPaths;
  now(): string;
  /** Results of upstream stages in this drive, by stage id. */
  upstream: Readonly<Record<string, JsonObject>>;
  /** Whether this request authorizes delivery publication. */
  publish: boolean;
}

export interface ProducedFile {
  id: string;
  path: string;
  kind: 'video' | 'audio' | 'image' | 'text' | 'json' | 'html' | 'subtitles' | 'archive';
  mimeType: string;
  media: MediaMetadata | null;
}

export interface StageProduct {
  files: ProducedFile[];
  result: JsonObject;
}

/** Signals that the job must wait for an input the worker cannot supply itself (for example a review). */
export class StageWait extends Error {
  constructor(
    readonly reason: 'input' | 'approval',
    message: string,
    readonly details: JsonObject = {},
  ) {
    super(message);
  }
}

/** Raised by the delivery stage when a failed review maps to an authorized, bounded repair round. */
export class RepairRequested extends Error {
  constructor(
    readonly plan: JsonObject,
    readonly rerunStageIds: readonly string[],
  ) {
    super('A repair round is required.');
  }
}

export interface StageDefinition {
  id: string;
  /** Stages that do not apply to a job (no browser scenes, no synthesis) are skipped entirely. */
  applies?(environment: Pick<StageEnvironment, 'plan' | 'settings'>): boolean;
  /** Material inputs; unchanged inputs let a completed stage be reused without repeating it. */
  inputs(environment: StageEnvironment): Promise<JsonObject>;
  run(environment: StageEnvironment): Promise<StageProduct>;
}

export const sha256 = (value: string | Uint8Array) =>
  createHash('sha256').update(value).digest('hex');
export async function fileDigest(path: string): Promise<string> {
  return sha256(await readFile(path));
}
export const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as JsonObject;

export interface AssetResult {
  artifactId: string;
  path: string;
  kind: 'image' | 'video' | 'audio';
  media: MediaMetadata;
}
export interface NarrationResult {
  artifactId: string;
  path: string;
  durationUs: number;
  words: { text: string; startUs: number; endUs: number }[] | null;
}
export interface CaptureAction {
  stepId: string;
  description: string;
  interaction: string;
  startUs: number;
  endUs: number;
  focus: { x: number; y: number; width: number; height: number } | null;
  cursor: { x: number; y: number } | null;
  click: boolean;
  evidenceArtifactId: string | null;
}
export interface CaptureSceneResult {
  assetId: string;
  recordingArtifactId: string;
  path: string;
  durationUs: number;
  width: number;
  height: number;
  actions: CaptureAction[];
  evidenceArtifactIds: string[];
  masks: { x: number; y: number; width: number; height: number }[];
}
export interface CaptureResult {
  scenes: Record<string, CaptureSceneResult>;
}
export interface IngestResult {
  assets: Record<string, AssetResult>;
  narration: Record<string, NarrationResult>;
}
export interface SceneTiming {
  sceneId: string;
  startUs: number;
  endUs: number;
}
export interface TimelineResult {
  scenes: SceneTiming[];
  durationUs: number;
  captionTrack: CaptionTrack | null;
  variants: Record<string, { timeline: Timeline; graph: CompositionGraph }>;
}
export interface RenderResult {
  videos: Record<string, { path: string; durationUs: number }>;
}
export interface FinalizeResult {
  variants: Record<
    string,
    {
      video: string;
      files: Record<string, string>;
      /** Accepted artifact ids by role (video, thumbnail, srt, vtt). */
      artifactIds?: Record<string, string>;
      loudnessLufs: number | null;
    }
  >;
}

export function sourceFile(environment: StageEnvironment, assetId: string): string {
  // An asset id is a source id, or the unique file stem of a registered file/media source so plans can
  // use stable names (for example `intro_image` for intro_image.png) chosen before sources exist.
  const stem = (path: string) =>
    basename(path, extname(path))
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, '_')
      .replace(/^[^a-z]+/, '');
  const byId = environment.sources.find((candidate) => candidate.id === assetId);
  const byStem = environment.sources.filter(
    (candidate) =>
      (candidate.input.kind === 'file' || candidate.input.kind === 'media') &&
      stem(candidate.input.path) === assetId,
  );
  if (!byId && byStem.length > 1)
    throw new StageFailure(
      'ASSET_SOURCE_AMBIGUOUS',
      `Several registered sources are named ${assetId}.`,
    );
  const source = byId ?? byStem[0];
  if (!source)
    throw new StageFailure(
      'ASSET_SOURCE_MISSING',
      `Plan references asset ${assetId}, which is not a registered source of this job.`,
    );
  if (source.input.kind !== 'file' && source.input.kind !== 'media')
    throw new StageFailure(
      'ASSET_SOURCE_UNSUPPORTED',
      `Source ${assetId} is not a file or media source.`,
    );
  const path = resolve(environment.projectDirectory, source.input.path);
  const inside = relative(resolve(environment.projectDirectory), path);
  if (inside.startsWith('..') || inside.startsWith(sep))
    throw new StageFailure(
      'ASSET_SOURCE_OUTSIDE_PROJECT',
      `Source ${assetId} escapes the project.`,
    );
  return path;
}

export function rel(environment: StageEnvironment, absolute: string): string {
  return relative(environment.jobDirectory, absolute).split(sep).join('/');
}
