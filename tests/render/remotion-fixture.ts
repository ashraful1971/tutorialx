import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  ArtifactManifest,
  CaptionTrack,
  PlanRevision,
  RenderRequest,
  Timeline,
} from '@tutorialx/contracts';
import { digest, samplePlan, timestamp } from '../fixtures/contracts.js';

export interface FixtureAssets {
  png: Buffer;
  video: Buffer;
  audio: Buffer;
}

export function sha(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

function manifest(
  id: string,
  kind: ArtifactManifest['kind'],
  mimeType: string,
  path: string,
  bytes: Buffer,
  media: ArtifactManifest['media'],
): ArtifactManifest {
  return {
    schemaVersion: 1,
    id,
    createdAt: timestamp,
    workspaceId: 'workspace_example',
    jobId: 'job_example',
    kind,
    mimeType,
    storage: { kind: 'local', path },
    digest: sha(bytes),
    sizeBytes: bytes.length,
    media,
    provenance: {
      stageId: 'assets',
      attemptId: 'attempt_assets',
      inputDigests: [],
      provider: null,
      settingsDigest: digest,
      templateDigest: null,
    },
  };
}

/** One shared approved plan/timeline/assets/captions used by every renderer conformance test. */
export async function sharedRenderRequest(
  artifactRoot: string,
  files: FixtureAssets,
  size = { width: 640, height: 360 },
): Promise<RenderRequest> {
  await mkdir(artifactRoot, { recursive: true });
  await writeFile(join(artifactRoot, 'logo.png'), files.png);
  await writeFile(join(artifactRoot, 'demo.mp4'), files.video);
  await writeFile(join(artifactRoot, 'voice.wav'), files.audio);
  const plan: PlanRevision = samplePlan();
  plan.effective.settings.variants[0] = {
    ...plan.effective.settings.variants[0]!,
    ...size,
  };
  plan.effective.settings.captions.mode = 'embedded';
  plan.effective.settings.captions.formats = [];
  plan.effective.settings.captions.style.fontSize = 24;
  plan.scenes = [
    plan.scenes[0]!,
    {
      id: 'diagram',
      title: 'How it fits',
      narration: 'Two steps.',
      intent: 'Explain.',
      evidenceIds: [],
      visual: {
        kind: 'diagram',
        nodes: [
          { id: 'a', label: 'Plan' },
          { id: 'b', label: 'Render' },
        ],
        edges: [{ from: 'a', to: 'b', label: '' }],
      },
      estimatedDurationUs: 1_000_000,
      transition: 'slide',
      variantFraming: {},
    },
    {
      id: 'image',
      title: 'Logo',
      narration: 'A logo.',
      intent: 'Show.',
      evidenceIds: [],
      visual: { kind: 'image', assetId: 'logo', fit: 'contain' },
      estimatedDurationUs: 1_000_000,
      transition: 'cut',
      variantFraming: {},
    },
    {
      id: 'demo',
      title: 'Demo',
      narration: 'A capture.',
      intent: 'Show.',
      evidenceIds: [],
      visual: {
        kind: 'browser',
        target: 'https://example.com/',
        setupRecipeId: null,
        steps: [
          {
            id: 'step',
            action: 'observe',
            description: 'Look',
            evidenceIds: ['e'],
            expected: [{ kind: 'url', url: 'https://example.com/' }],
            dwellUs: 0,
          },
        ],
        focus: { x: 0.1, y: 0.3, width: 0.8, height: 0.4 },
        maskRegions: [{ x: 0, y: 0, width: 0.2, height: 0.2 }],
      },
      estimatedDurationUs: 1_000_000,
      transition: 'fade',
      variantFraming: {},
    },
  ];
  const clip = (
    id: string,
    sceneId: string,
    artifactId: string,
    track: 'visual' | 'voice',
    startUs: number,
    endUs: number,
  ) => ({
    id,
    sceneId,
    artifactId,
    track,
    range: { startUs, endUs },
    sourceStartUs: 0,
    playbackRate: 1,
    gainDb: 0,
  });
  const timeline: Timeline = {
    schemaVersion: 1,
    id: 'timeline_example',
    createdAt: timestamp,
    jobId: 'job_example',
    planId: 'plan_example',
    planRevision: 1,
    settingsDigest: digest,
    variantId: 'landscape',
    frameRate: { numerator: 30, denominator: 1 },
    durationUs: 2_000_000,
    clips: [
      clip('c_intro', 'intro', 'voice', 'voice', 0, 500_000),
      clip('c_diagram', 'diagram', 'voice', 'voice', 500_000, 1_000_000),
      clip('c_image', 'image', 'logo', 'visual', 1_000_000, 1_500_000),
      clip('c_demo', 'demo', 'demo', 'visual', 1_500_000, 2_000_000),
    ],
    captionTrackId: 'captions_example',
    intentionalIntervals: [],
  };
  const captions: CaptionTrack = {
    schemaVersion: 1,
    id: 'captions_example',
    createdAt: timestamp,
    jobId: 'job_example',
    planRevision: 1,
    audioArtifactIds: ['voice'],
    language: 'en-US',
    durationUs: 2_000_000,
    cues: [
      {
        id: 'cue_1',
        sceneId: 'intro',
        text: 'Welcome to the tutorial.',
        range: { startUs: 0, endUs: 1_000_000 },
        words: [],
      },
    ],
  };
  return {
    plan,
    timeline,
    captions,
    templateId: 'explainer_branded',
    assets: [
      manifest('logo', 'image', 'image/png', 'logo.png', files.png, {
        durationUs: null,
        width: 320,
        height: 180,
        frameRate: null,
        videoCodec: null,
        audioCodec: null,
        sampleRate: null,
        channels: null,
      }),
      manifest('demo', 'video', 'video/mp4', 'demo.mp4', files.video, {
        durationUs: 1_000_000,
        width: 320,
        height: 180,
        frameRate: { numerator: 30, denominator: 1 },
        videoCodec: 'h264',
        audioCodec: null,
        sampleRate: null,
        channels: null,
      }),
      manifest('voice', 'audio', 'audio/wav', 'voice.wav', files.audio, {
        durationUs: 2_000_000,
        width: null,
        height: null,
        frameRate: null,
        videoCodec: null,
        audioCodec: 'pcm_s16le',
        sampleRate: 48_000,
        channels: 1,
      }),
    ],
  };
}

export async function readBytes(path: string) {
  return readFile(path);
}
