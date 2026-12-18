import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { CaptureStepError, probeMediaFile } from '@tutorialx/adapters';
import type { CaptureRequest, OperationContext, ScenePlan } from '@tutorialx/contracts';
import { runProcess } from './process.js';
import {
  type CaptureAction,
  type CaptureResult,
  type CaptureSceneResult,
  json,
  type ProducedFile,
  rel,
  type StageDefinition,
  type StageEnvironment,
  StageFailure,
} from './stage-kit.js';

/** Frame size browser scenes are recorded at; compositions fit or crop it per output variant. */
export const CAPTURE_VIEWPORT = { width: 1280, height: 720 } as const;

type BrowserScene = ScenePlan & { visual: Extract<ScenePlan['visual'], { kind: 'browser' }> };
const browserScenes = (plan: Pick<StageEnvironment['plan'], 'scenes'>): BrowserScene[] =>
  plan.scenes.filter((scene): scene is BrowserScene => scene.visual.kind === 'browser');

/**
 * Fixture recipes live in `.tutorialx/capture-recipes.json`:
 * `{ "<setupRecipeId>": { "resetUrl": "http://127.0.0.1:PORT/__fixture/reset", "tokenEnv": "NAME" } }`.
 * The token is read from the named environment variable and never written anywhere.
 */
export async function reconcileFixtureRecipe(
  projectDirectory: string,
  request: CaptureRequest,
  signal: AbortSignal,
): Promise<void> {
  if (request.setupRecipeId === null) return;
  let recipes: Record<string, { resetUrl?: string; tokenEnv?: string }>;
  try {
    recipes = JSON.parse(
      await readFile(resolve(projectDirectory, '.tutorialx', 'capture-recipes.json'), 'utf8'),
    );
  } catch {
    throw new Error(
      `CAPTURE_FIXTURE_RECIPE_MISSING: define "${request.setupRecipeId}" in .tutorialx/capture-recipes.json`,
    );
  }
  const recipe = recipes[request.setupRecipeId];
  if (!recipe?.resetUrl)
    throw new Error(`CAPTURE_FIXTURE_RECIPE_MISSING: no recipe named ${request.setupRecipeId}`);
  const url = new URL(recipe.resetUrl);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
    throw new Error('CAPTURE_FIXTURE_RECIPE_DENIED: fixture reset URLs must be loopback');
  const token = recipe.tokenEnv ? process.env[recipe.tokenEnv] : undefined;
  const response = await fetch(url, {
    method: 'POST',
    headers: token ? { authorization: `Bearer ${token}` } : {},
    signal,
  });
  if (!response.ok) throw new Error(`CAPTURE_FIXTURE_RESET_FAILED: HTTP ${response.status}`);
}

export const captureStage: StageDefinition = {
  id: 'capture',
  applies: ({ plan }) => browserScenes(plan).length > 0,
  async inputs(environment) {
    return json({
      scenes: browserScenes(environment.plan).map((scene) => ({
        id: scene.id,
        visual: scene.visual,
      })),
      origins: environment.settings.policy.allowedOrigins,
      mutations: environment.settings.policy.mutationTargets,
      viewport: CAPTURE_VIEWPORT,
    });
  },
  async run(environment) {
    const scenes = browserScenes(environment.plan);
    const policy = environment.settings.policy;
    const sessions = join(environment.projectDirectory, '.tutorialx', 'sessions');
    await mkdir(sessions, { recursive: true, mode: 0o700 });
    const provider = environment.providers.capture({
      workspaceId: environment.workspaceId,
      settingsDigest: environment.settingsDigest,
      privateSessionDirectory: sessions,
      allowedOrigins: policy.allowedOrigins,
      allowedMutationTargets: policy.mutationTargets,
      ffprobePath: environment.tools.ffprobe,
      resourceCoordinator: environment.services.resources,
      reconcileFixture: (request) =>
        reconcileFixtureRecipe(environment.projectDirectory, request, environment.signal),
    });
    const result: CaptureResult = { scenes: {} };
    const files: ProducedFile[] = [];
    const suffix = environment.attemptId.slice(-12);
    for (const [index, scene] of scenes.entries()) {
      const visual = scene.visual;
      const request: CaptureRequest = {
        sceneId: scene.id,
        target: visual.target,
        viewport: CAPTURE_VIEWPORT,
        steps: visual.steps,
        sessionRef: null,
        setupRecipeId: visual.setupRecipeId,
        maskRegions: visual.maskRegions,
      };
      // One output directory and attempt identity per scene keeps recordings and evidence distinct.
      const pseudoAttempt = `${environment.attemptId}_s${index + 1}`;
      const context: OperationContext = {
        operationId: `capture_${scene.id}_${suffix}`.slice(0, 128),
        jobId: environment.jobId,
        attemptId: pseudoAttempt,
        outputDirectory: join(environment.jobDirectory, 'work', 'capture', pseudoAttempt),
        deadlineAt: new Date(Date.now() + 20 * 60_000).toISOString(),
        reservationId: null,
        signal: environment.signal,
      };
      const readiness = await provider.preflight(request, context);
      if (!readiness.ready)
        throw new StageFailure(
          readiness.diagnostics[0]?.code ?? 'CAPTURE_PREFLIGHT_FAILED',
          `Capture of ${scene.id} cannot start: ${readiness.diagnostics.map((item) => `${item.code}: ${item.message}`).join(' ')}`.slice(
            0,
            1500,
          ),
          readiness.diagnostics.every((item) => item.retryable) ? 'transient' : 'policy',
        );
      let captured: Awaited<ReturnType<typeof provider.capture>>;
      try {
        captured = await provider.capture(request, context);
      } catch (error) {
        if (environment.signal.aborted) throw error;
        if (error instanceof CaptureStepError)
          throw new StageFailure(
            error.code,
            `Capture step ${error.stepId} of ${scene.id} failed (${error.code}); the approved page did not show the expected state.`,
          );
        const message = error instanceof Error ? error.message : String(error);
        throw new StageFailure(
          /^[A-Z][A-Z0-9_]+/.exec(message)?.[0] ?? 'CAPTURE_FAILED',
          `Capture of ${scene.id} failed: ${message.slice(0, 600)}`,
          /BUSY|TIMEOUT/i.test(message) ? 'transient' : 'permanent',
        );
      }
      if (captured.actions.some((action) => !action.verified))
        throw new StageFailure(
          'CAPTURE_UNVERIFIED',
          `Capture of ${scene.id} has unverified steps.`,
        );
      const raw = join(
        environment.jobDirectory,
        captured.recording.storage.kind === 'local' ? captured.recording.storage.path : '',
      );
      // Chrome records variable-frame-rate VP8; renderers want constant-rate H.264.
      const normalized = join(context.outputDirectory, 'capture.mp4');
      const converted = await runProcess(
        environment.tools.ffmpeg,
        [
          '-hide_banner',
          '-nostdin',
          '-y',
          '-i',
          raw,
          '-an',
          '-vf',
          'fps=30,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '18',
          '-movflags',
          '+faststart',
          normalized,
        ],
        { signal: environment.signal },
      );
      if (converted.exitCode !== 0)
        throw new StageFailure(
          'CAPTURE_TRANSCODE_FAILED',
          `Could not normalize the recording of ${scene.id}: ${converted.stderr.slice(-500)}`,
        );
      const media = await probeMediaFile(normalized, {
        ffprobePath: environment.tools.ffprobe,
        signal: environment.signal,
      });
      const rawMedia = captured.recording.media!;
      const stepText = new Map(visual.steps.map((step) => [step.id, step.description]));
      const evidenceIds = captured.evidence.map((item) => item.id);
      const actions: CaptureAction[] = captured.actions.map((action) => ({
        stepId: action.stepId,
        description: stepText.get(action.stepId) ?? action.stepId,
        interaction: action.presentation?.interaction ?? 'observe',
        startUs: action.range.startUs,
        endUs: action.range.endUs,
        focus: action.focus,
        cursor: action.presentation?.cursor ?? null,
        click: action.presentation?.click ?? false,
        evidenceArtifactId: action.presentation?.checkpointArtifactId ?? null,
      }));
      const videoId = `capture_video_${scene.id}_${suffix}`.slice(0, 128);
      const scenery: CaptureSceneResult = {
        assetId: videoId,
        recordingArtifactId: videoId,
        path: rel(environment, normalized),
        durationUs: media.durationUs ?? rawMedia.durationUs ?? 0,
        width: media.width ?? CAPTURE_VIEWPORT.width,
        height: media.height ?? CAPTURE_VIEWPORT.height,
        actions,
        evidenceArtifactIds: evidenceIds,
        masks: [...visual.maskRegions],
      };
      result.scenes[scene.id] = scenery;
      files.push({ id: videoId, path: normalized, kind: 'video', mimeType: 'video/mp4', media });
      files.push({
        id: captured.recording.id,
        path: raw,
        kind: 'video',
        mimeType: 'video/webm',
        media: rawMedia,
      });
      for (const item of captured.evidence)
        if (item.storage.kind === 'local')
          files.push({
            id: item.id,
            path: join(environment.jobDirectory, item.storage.path),
            kind: 'image',
            mimeType: 'image/png',
            media: item.media,
          });
    }
    return { files, result: json(result) };
  },
};
