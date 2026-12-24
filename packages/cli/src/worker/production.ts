import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { extname, join, relative, resolve, sep } from 'node:path';
import {
  analyzeFinalMedia,
  createMediaFinalizer,
  createVariantExporter,
  probeMediaFile,
  renderSoundEffects,
  writeCompositionProject,
} from '@tutorialx/adapters';
import {
  type CaptionCue,
  type CaptionTrack,
  type CompositionNode,
  canonicalJson,
  captionTrackSchema,
  compositionGraphSchema,
  type JsonObject,
  type PlanRevision,
  type Timeline,
  timelineSchema,
} from '@tutorialx/contracts';
import {
  compileMotionScene,
  cueSeconds,
  evaluateTechnicalQuality,
  motionClock,
  motionSceneOf,
} from '@tutorialx/core';
import { captureStage } from './capture.js';
import { captureNodes, layoutFor, transitionNode } from './overlays.js';
import { runProcess } from './process.js';
import { deliverStage, qualityProfileFor, reviewStage } from './review.js';
import { renderByScene, rendersByScene } from './scene-render.js';
import { speechStage } from './speech.js';
import {
  type CaptureResult,
  type FinalizeResult,
  fileDigest,
  type IngestResult,
  json,
  type ProducedFile,
  type RenderResult,
  rel,
  type SceneTiming,
  type StageDefinition,
  type StageEnvironment,
  StageFailure,
  sha256,
  sourceFile,
  type TimelineResult,
} from './stage-kit.js';

export {
  fileDigest,
  type ProducedFile,
  type StageDefinition,
  type StageEnvironment,
  StageFailure,
  type ToolPaths,
} from './stage-kit.js';

const SCENE_STEP_US = 100_000;
const NARRATION_TAIL_US = 150_000;

interface NarrationManifest {
  segments: {
    sceneId: string;
    path: string;
    words?: { text: string; startUs: number; endUs: number }[];
  }[];
}
/** Narration manifest: {"segments":[{"sceneId","path","words":[{"text","startUs","endUs"}]?}]}. */
const narrationManifestSchema = {
  parse(value: unknown): NarrationManifest {
    const fail = (): never => {
      throw new StageFailure(
        'NARRATION_MANIFEST_INVALID',
        'Narration manifest must be {"segments":[{"sceneId","path","words"?}]}.',
      );
    };
    const object = value as { segments?: unknown } | null;
    if (
      !object ||
      typeof object !== 'object' ||
      !Array.isArray(object.segments) ||
      !object.segments.length
    )
      return fail();
    for (const segment of object.segments as Record<string, unknown>[]) {
      if (typeof segment?.sceneId !== 'string' || typeof segment.path !== 'string') return fail();
      if (segment.words !== undefined) {
        if (!Array.isArray(segment.words)) return fail();
        for (const word of segment.words as Record<string, unknown>[])
          if (
            typeof word?.text !== 'string' ||
            !word.text ||
            !Number.isSafeInteger(word.startUs) ||
            !Number.isSafeInteger(word.endUs)
          )
            return fail();
      }
    }
    return object as NarrationManifest;
  },
};

function neededAssets(environment: StageEnvironment) {
  const visual = new Map<string, 'image' | 'video' | 'audio'>();
  const music = environment.settings.audio.music;
  if (music.enabled) visual.set(music.assetId, 'audio');
  for (const scene of environment.plan.scenes) {
    const kind = scene.visual.kind;
    if (kind === 'image' || kind === 'video') visual.set(scene.visual.assetId, kind);
    else if (kind === 'custom') {
      const motion = motionSceneOf(scene.visual);
      if (motion) {
        for (const assetId of motion.assetIds) visual.set(assetId, 'image');
        continue;
      }
      throw new StageFailure(
        'CUSTOM_VISUAL_UNSUPPORTED',
        `Scene ${scene.id} uses a custom visual provider.`,
        'policy',
      );
    }
  }
  return visual;
}

function narrationSource(environment: StageEnvironment): string | null {
  const voice = environment.settings.voice;
  if (voice.mode === 'none') return null;
  if (voice.mode === 'synthesize') {
    const produced = environment.upstream.speech as { manifest?: string } | undefined;
    if (!produced?.manifest)
      throw new StageFailure('VOICE_SYNTHESIS_MISSING', 'The speech stage produced no narration.');
    return join(environment.jobDirectory, produced.manifest);
  }
  return sourceFile(environment, voice.assetId);
}

const ingest: StageDefinition = {
  id: 'ingest',
  async inputs(environment) {
    const files: Record<string, string> = {};
    for (const assetId of neededAssets(environment).keys())
      files[assetId] = await fileDigest(sourceFile(environment, assetId));
    const manifest = narrationSource(environment);
    if (manifest) {
      files.narration = await fileDigest(manifest);
      const parsed = narrationManifestSchema.parse(JSON.parse(await readFile(manifest, 'utf8')));
      for (const segment of parsed.segments)
        files[`narration_${segment.sceneId}`] = await fileDigest(
          resolve(manifest, '..', segment.path),
        );
    }
    return json({ scenes: environment.plan.scenes.map((scene) => scene.id), files });
  },
  async run(environment) {
    const result: IngestResult = { assets: {}, narration: {} };
    const files: ProducedFile[] = [];
    const directory = join(environment.jobDirectory, 'work', 'assets');
    await mkdir(directory, { recursive: true });
    for (const [assetId, kind] of neededAssets(environment)) {
      const origin = sourceFile(environment, assetId);
      const target = join(directory, `${assetId}${extname(origin).toLowerCase()}`);
      await copyFile(origin, target);
      const media = await probeMediaFile(target, {
        ffprobePath: environment.tools.ffprobe,
        signal: environment.signal,
      }).catch(() => {
        throw new StageFailure('ASSET_UNREADABLE', `Asset ${assetId} is not decodable media.`);
      });
      if (kind === 'video' && media.videoCodec === null)
        throw new StageFailure('ASSET_KIND_MISMATCH', `Asset ${assetId} has no video stream.`);
      if (kind === 'audio' && (media.audioCodec === null || !media.durationUs))
        throw new StageFailure('ASSET_KIND_MISMATCH', `Music ${assetId} has no audio stream.`);
      const artifactId = `asset_${assetId}_${environment.attemptId.slice(-12)}`;
      result.assets[assetId] = { artifactId, path: rel(environment, target), kind, media };
      const extension = extname(target).toLowerCase();
      files.push({
        id: artifactId,
        path: target,
        kind,
        mimeType:
          kind === 'audio'
            ? ({
                '.wav': 'audio/wav',
                '.mp3': 'audio/mpeg',
                '.m4a': 'audio/mp4',
                '.ogg': 'audio/ogg',
                '.flac': 'audio/flac',
              }[extension] ?? 'audio/mpeg')
            : kind === 'image'
              ? extension === '.jpg' || extension === '.jpeg'
                ? 'image/jpeg'
                : extension === '.webp'
                  ? 'image/webp'
                  : 'image/png'
              : 'video/mp4',
        media,
      });
    }
    const manifestPath = narrationSource(environment);
    if (manifestPath) {
      const manifest = narrationManifestSchema.parse(
        JSON.parse(await readFile(manifestPath, 'utf8')),
      );
      const narrationDirectory = join(environment.jobDirectory, 'work', 'narration');
      await mkdir(narrationDirectory, { recursive: true });
      for (const segment of manifest.segments) {
        if (!environment.plan.scenes.some((scene) => scene.id === segment.sceneId))
          throw new StageFailure(
            'NARRATION_SCENE_UNKNOWN',
            `Narration names unknown scene ${segment.sceneId}.`,
          );
        const origin = resolve(manifestPath, '..', segment.path);
        const inside = relative(resolve(manifestPath, '..'), origin);
        if (inside.startsWith('..') || inside.startsWith(sep))
          throw new StageFailure(
            'NARRATION_PATH_ESCAPES',
            'Narration paths must stay beside the manifest.',
          );
        const target = join(narrationDirectory, `${segment.sceneId}.wav`);
        await copyFile(origin, target);
        const media = await probeMediaFile(target, {
          ffprobePath: environment.tools.ffprobe,
          signal: environment.signal,
        }).catch(() => {
          throw new StageFailure(
            'NARRATION_UNREADABLE',
            `Narration for ${segment.sceneId} is not decodable audio.`,
          );
        });
        if (!media.durationUs || media.audioCodec === null)
          throw new StageFailure(
            'NARRATION_UNREADABLE',
            `Narration for ${segment.sceneId} has no audio.`,
          );
        for (const [index, word] of (segment.words ?? []).entries()) {
          if (
            word.endUs <= word.startUs ||
            word.endUs > media.durationUs + 50_000 ||
            (index > 0 && word.startUs < segment.words![index - 1]!.endUs)
          )
            throw new StageFailure(
              'NARRATION_TIMING_INVALID',
              `Word timings for ${segment.sceneId} are invalid.`,
            );
        }
        const artifactId = `narration_${segment.sceneId}_${environment.attemptId.slice(-12)}`;
        result.narration[segment.sceneId] = {
          artifactId,
          path: rel(environment, target),
          durationUs: media.durationUs,
          words: segment.words ?? null,
        };
        files.push({ id: artifactId, path: target, kind: 'audio', mimeType: 'audio/wav', media });
      }
    }
    return { files, result: json(result) };
  },
};

function captionCues(
  environment: StageEnvironment,
  scenes: SceneTiming[],
  ingestResult: IngestResult,
): CaptionCue[] {
  const cues: CaptionCue[] = [];
  for (const scene of scenes) {
    const narration = ingestResult.narration[scene.sceneId];
    if (!narration) continue;
    if (!narration.words)
      throw new StageFailure(
        'CAPTIONS_ALIGNMENT_REQUIRED',
        `Captions need word timings for scene ${scene.sceneId}. Add "words" to the narration manifest or disable captions.`,
        'policy',
      );
    let group: typeof narration.words = [];
    const flush = () => {
      if (!group.length) return;
      const start = scene.startUs + group[0]!.startUs;
      const end = Math.max(start + 1, scene.startUs + group.at(-1)!.endUs);
      cues.push({
        id: `cue_${cues.length + 1}`,
        sceneId: scene.sceneId,
        text: group.map((word) => word.text).join(' '),
        range: { startUs: start, endUs: end },
        words: group.map((word) => ({
          text: word.text,
          range: {
            startUs: scene.startUs + word.startUs,
            endUs: scene.startUs + word.endUs,
          },
        })),
      });
      group = [];
    };
    for (const word of narration.words) {
      group.push(word);
      if (group.length >= 7 || /[.!?]$/.test(word.text)) flush();
    }
    flush();
  }
  void environment;
  return cues;
}

function sceneNodes(
  environment: StageEnvironment,
  scene: PlanRevision['scenes'][number],
  timing: SceneTiming,
  ingestResult: IngestResult,
  variant: { id: string; width: number; height: number },
): CompositionNode[] {
  const base = {
    sceneId: scene.id,
    layer: 0,
    range: { startUs: timing.startUs, endUs: timing.endUs },
  };
  const visual = scene.visual;
  if (visual.kind === 'text')
    return [
      {
        ...base,
        id: `node_${scene.id}`,
        kind: 'title',
        text: visual.headline || scene.title,
        subtitle: visual.body || null,
        align: 'center',
      },
    ];
  if (visual.kind === 'image' || visual.kind === 'video') {
    const asset = ingestResult.assets[visual.assetId]!;
    return [
      visual.kind === 'image'
        ? {
            ...base,
            id: `node_${scene.id}`,
            kind: 'image',
            artifactId: asset.artifactId,
            fit: visual.fit,
            crop: null,
          }
        : {
            ...base,
            id: `node_${scene.id}`,
            kind: 'video',
            artifactId: asset.artifactId,
            fit: visual.fit,
            crop: null,
            sourceStartUs: visual.startUs,
            playbackRate: 1,
          },
    ];
  }
  if (visual.kind === 'diagram')
    return [
      {
        ...base,
        id: `node_${scene.id}`,
        kind: 'diagram',
        nodes: visual.nodes,
        edges: visual.edges,
      },
    ];
  if (visual.kind === 'browser') {
    const capture = (environment.upstream.capture as unknown as CaptureResult | undefined)?.scenes[
      scene.id
    ];
    if (!capture)
      throw new StageFailure('CAPTURE_MISSING', `Scene ${scene.id} has no recorded capture.`);
    return captureNodes({
      scene,
      timing,
      capture,
      layout: layoutFor(variant, capture, visual.focus),
    });
  }
  const motion = motionSceneOf(visual);
  if (motion) {
    const layout = motion.layouts[variant.id];
    if (!layout)
      throw new StageFailure(
        'MOTION_LAYOUT_MISSING',
        `Scene ${scene.id} has no design for ${variant.id}.`,
      );
    const id = `node_${scene.id}`;
    const compiled = compileMotionScene(layout, { rootId: id, assetIds: motion.assetIds });
    if (!compiled.ok)
      throw new StageFailure(
        'MOTION_MARKUP_REJECTED',
        `Scene ${scene.id}: ${compiled.issues.slice(0, 4).join(' ')}`,
        'policy',
      );
    const clock = motionClock(motion.cues, {
      durationSeconds: (timing.endUs - timing.startUs) / 1_000_000,
      words: ingestResult.narration[scene.id]?.words ?? [],
    });
    return [
      {
        ...base,
        id,
        kind: 'markup',
        html: layout.html,
        css: layout.css,
        assets: Object.fromEntries(
          motion.assetIds.map((assetId) => [assetId, ingestResult.assets[assetId]!.artifactId]),
        ),
        variables: {
          ...motion.variables,
          ...Object.fromEntries(
            Object.entries(clock).map(([name, value]) => [
              `--${name.replaceAll('_', '-').toLowerCase()}`,
              `${value.toFixed(3)}s`,
            ]),
          ),
        },
      },
    ];
  }
  throw new StageFailure(
    'VISUAL_UNSUPPORTED',
    `Scene ${scene.id} visual is unsupported.`,
    'policy',
  );
}

const timelineStage: StageDefinition = {
  id: 'timeline',
  async inputs(environment) {
    return json({
      plan: sha256(canonicalJson(json(environment.plan))),
      ingest: sha256(canonicalJson(environment.upstream.ingest ?? {})),
      capture: sha256(canonicalJson(environment.upstream.capture ?? {})),
      audio: json(environment.settings.audio),
    });
  },
  async run(environment) {
    const ingestResult = environment.upstream.ingest as unknown as IngestResult;
    const captureResult = (environment.upstream.capture ?? {
      scenes: {},
    }) as unknown as CaptureResult;
    const settings = environment.settings;
    const scenes: SceneTiming[] = [];
    let cursor = 0;
    for (const scene of environment.plan.scenes) {
      const narration = ingestResult.narration[scene.id];
      const visual = scene.visual;
      let duration = scene.estimatedDurationUs;
      if (narration) duration = narration.durationUs + NARRATION_TAIL_US;
      else if (visual.kind === 'video') duration = visual.durationUs;
      if (visual.kind === 'browser') {
        const recorded = captureResult.scenes[scene.id];
        if (!recorded)
          throw new StageFailure('CAPTURE_MISSING', `Scene ${scene.id} has no recorded capture.`);
        duration = Math.max(
          narration ? duration : 0,
          recorded.durationUs + (narration ? 0 : 500_000),
        );
      }
      duration = Math.max(SCENE_STEP_US, Math.ceil(duration / SCENE_STEP_US) * SCENE_STEP_US);
      scenes.push({ sceneId: scene.id, startUs: cursor, endUs: cursor + duration });
      cursor += duration;
    }
    const durationUs = cursor;
    let captionTrack: CaptionTrack | null = null;
    const voiceIds = Object.values(ingestResult.narration).map((entry) => entry.artifactId);
    if (settings.captions.mode !== 'none') {
      if (!voiceIds.length)
        throw new StageFailure(
          'CAPTIONS_NEED_NARRATION',
          'Captions require narration audio.',
          'policy',
        );
      captionTrack = captionTrackSchema.parse({
        schemaVersion: 1,
        id: `captions_r${environment.plan.revision}`,
        createdAt: environment.now(),
        jobId: environment.jobId,
        planRevision: environment.plan.revision,
        audioArtifactIds: voiceIds,
        language: settings.captions.language,
        durationUs,
        cues: captionCues(environment, scenes, ingestResult),
      });
    }
    const variants: TimelineResult['variants'] = {};
    for (const variant of settings.variants) {
      const clips: Timeline['clips'] = [];
      const intervals: Timeline['intentionalIntervals'] = [];
      const nodes: CompositionNode[] = [];
      const assetIds = new Set<string>();
      for (const [index, scene] of environment.plan.scenes.entries()) {
        const timing = scenes[index]!;
        const range = { startUs: timing.startUs, endUs: timing.endUs };
        const visual = scene.visual;
        const recorded = visual.kind === 'browser' ? captureResult.scenes[scene.id] : undefined;
        const artifactId =
          visual.kind === 'image' || visual.kind === 'video'
            ? ingestResult.assets[visual.assetId]!.artifactId
            : recorded
              ? recorded.assetId
              : `generated_${scene.id}`;
        if (visual.kind === 'image' || visual.kind === 'video' || recorded)
          assetIds.add(artifactId);
        for (const assetId of motionSceneOf(visual)?.assetIds ?? [])
          assetIds.add(ingestResult.assets[assetId]!.artifactId);
        clips.push({
          id: `clip_visual_${scene.id}`,
          sceneId: scene.id,
          artifactId,
          track: 'visual',
          range,
          sourceStartUs: visual.kind === 'video' ? visual.startUs : 0,
          playbackRate: 1,
          gainDb: 0,
        });
        if (recorded) {
          // A screen recording legitimately rests between actions (page load, reading the result),
          // and its stills are not reliably aligned with action timestamps. The capture stage already
          // verified every expected assertion, so frozen-frame detection is waived for the scene;
          // blank-frame and silence checks still apply.
          intervals.push({
            sceneId: scene.id,
            kind: 'hold',
            range,
            reason: 'Screen recording rests between verified actions.',
          });
        } else if (visual.kind !== 'video')
          intervals.push({
            sceneId: scene.id,
            kind: 'hold',
            range,
            reason: 'Static scene shown while narration plays.',
          });
        if (settings.audio.music.enabled) {
          const music = ingestResult.assets[settings.audio.music.assetId];
          if (music)
            clips.push({
              id: `clip_music_${scene.id}`,
              sceneId: scene.id,
              artifactId: music.artifactId,
              track: 'music',
              range,
              sourceStartUs: timing.startUs % Math.max(1, music.media.durationUs ?? 1),
              playbackRate: 1,
              gainDb: settings.audio.music.gainDb,
            });
        }
        const narration = ingestResult.narration[scene.id];
        if (narration) {
          clips.push({
            id: `clip_voice_${scene.id}`,
            sceneId: scene.id,
            artifactId: narration.artifactId,
            track: 'voice',
            range: { startUs: timing.startUs, endUs: timing.startUs + narration.durationUs },
            sourceStartUs: 0,
            playbackRate: 1,
            gainDb: 0,
          });
        } else if (settings.voice.mode !== 'none')
          intervals.push({
            sceneId: scene.id,
            kind: 'silence',
            range,
            reason: 'Scene has no narration segment.',
          });
        nodes.push(...sceneNodes(environment, scene, timing, ingestResult, variant));
        const incoming =
          index > 0
            ? transitionNode({ previous: environment.plan.scenes[index - 1]!, scene, timing })
            : null;
        if (incoming) nodes.push(incoming);
      }
      const timeline = timelineSchema.parse({
        schemaVersion: 1,
        id: `timeline_${variant.id}_r${environment.plan.revision}`,
        createdAt: environment.now(),
        jobId: environment.jobId,
        planId: environment.plan.id,
        planRevision: environment.plan.revision,
        settingsDigest: environment.settingsDigest,
        variantId: variant.id,
        frameRate: variant.frameRate,
        durationUs,
        clips,
        captionTrackId: captionTrack?.id ?? null,
        intentionalIntervals: intervals,
      });
      const graph = compositionGraphSchema.parse({
        schemaVersion: 1,
        id: `composition_${variant.id}_r${environment.plan.revision}`,
        createdAt: environment.now(),
        jobId: environment.jobId,
        planId: environment.plan.id,
        planRevision: environment.plan.revision,
        settingsDigest: environment.settingsDigest,
        template: {
          id: 'builtin_static',
          version: '1.0.0',
          digest: sha256('tutorialx-composition-html-2'),
        },
        variant: {
          id: variant.id,
          width: variant.width,
          height: variant.height,
          frameRate: variant.frameRate,
        },
        durationUs,
        assetIds: [...assetIds],
        captionTrackId: null,
        nodes,
      });
      variants[variant.id] = { timeline, graph };
    }
    const result: TimelineResult = { scenes, durationUs, captionTrack, variants };
    const files: ProducedFile[] = [];
    const directory = join(environment.jobDirectory, 'work', 'timeline');
    await mkdir(directory, { recursive: true });
    for (const [variantId, value] of Object.entries(variants)) {
      for (const [name, body] of [
        [`timeline_${variantId}`, value.timeline],
        [`composition_${variantId}`, value.graph],
      ] as const) {
        const path = join(directory, `${name}.${environment.attemptId}.json`);
        await writeFile(path, JSON.stringify(body, null, 2));
        files.push({
          id: `${name}_${environment.attemptId}`,
          path,
          kind: 'json',
          mimeType: 'application/json',
          media: null,
        });
      }
    }
    if (captionTrack) {
      const path = join(directory, `captions.${environment.attemptId}.json`);
      await writeFile(path, JSON.stringify(captionTrack, null, 2));
      files.push({
        id: `captions_${environment.attemptId}`,
        path,
        kind: 'json',
        mimeType: 'application/json',
        media: null,
      });
    }
    return { files, result: json(result) };
  },
};

const renderStage: StageDefinition = {
  id: 'render',
  async inputs(environment) {
    return json({
      timeline: sha256(canonicalJson(environment.upstream.timeline ?? {})),
      ingest: sha256(canonicalJson(environment.upstream.ingest ?? {})),
      capture: sha256(canonicalJson(environment.upstream.capture ?? {})),
      renderer: 'hyperframes@0.9.70',
      composition: 'tutorialx-composition-html-2',
      renderConfig: json(environment.settings.providers.renderer.config),
    });
  },
  async run(environment) {
    const ingestResult = environment.upstream.ingest as unknown as IngestResult;
    const timelineResult = environment.upstream.timeline as unknown as TimelineResult;
    const captureResult = (environment.upstream.capture ?? {
      scenes: {},
    }) as unknown as CaptureResult;
    const result: RenderResult = { videos: {} };
    const files: ProducedFile[] = [];
    for (const variant of environment.settings.variants) {
      const { graph } = timelineResult.variants[variant.id]!;
      const directory = join(
        environment.jobDirectory,
        'work',
        'render',
        `${variant.id}-${environment.attemptId}`,
      );
      await rm(directory, { recursive: true, force: true });
      await mkdir(join(directory, 'assets'), { recursive: true });
      const assetPaths: Record<string, string> = {};
      for (const asset of Object.values(ingestResult.assets)) {
        if (!graph.assetIds.includes(asset.artifactId)) continue;
        const target = `assets/${asset.artifactId}${extname(asset.path)}`;
        await copyFile(join(environment.jobDirectory, asset.path), join(directory, target));
        assetPaths[asset.artifactId] = target;
      }
      for (const [sceneId, recorded] of Object.entries(captureResult.scenes)) {
        if (!graph.assetIds.includes(recorded.assetId)) continue;
        const timing = timelineResult.scenes.find((candidate) => candidate.sceneId === sceneId)!;
        const wanted = (timing.endUs - timing.startUs) / 1_000_000;
        const padding = Math.max(0, wanted - recorded.durationUs / 1_000_000) + 0.2;
        const target = `assets/${recorded.assetId}.mp4`;
        // Hold the last frame so a recording shorter than its narration never goes blank.
        const padded = await runProcess(
          environment.tools.ffmpeg,
          [
            '-hide_banner',
            '-nostdin',
            '-y',
            '-i',
            join(environment.jobDirectory, recorded.path),
            '-an',
            '-vf',
            `tpad=stop_mode=clone:stop_duration=${padding.toFixed(3)},fps=30`,
            '-t',
            wanted.toFixed(3),
            '-c:v',
            'libx264',
            '-preset',
            'veryfast',
            '-crf',
            '18',
            '-pix_fmt',
            'yuv420p',
            join(directory, target),
          ],
          { signal: environment.signal },
        );
        if (padded.exitCode !== 0)
          throw new StageFailure(
            'CAPTURE_STAGING_FAILED',
            `Could not stage the recording of ${sceneId}: ${padded.stderr.slice(-500)}`,
          );
        assetPaths[recorded.assetId] = target;
      }
      const theme = {
        brandName: environment.settings.brand.name,
        primaryColor: environment.settings.brand.primaryColor,
        fontFamily: 'Inter',
      };
      await writeCompositionProject(directory, { graph, assetPaths, theme });
      const cli = environment.tools.hyperframes;
      const check = await runProcess(
        cli.executable,
        [...cli.prefixArgs, 'check', directory, '--json'],
        {
          signal: environment.signal,
          cwd: directory,
        },
      );
      if (check.exitCode !== 0)
        throw new StageFailure(
          'HYPERFRAMES_CHECK_FAILED',
          `HyperFrames check failed: ${(check.stdout || check.stderr).slice(0, 1500)}`,
        );
      const output = join(directory, 'rendered.mp4');
      const fps = Math.max(
        1,
        Math.round(variant.frameRate.numerator / variant.frameRate.denominator),
      );
      const quality =
        (environment.settings.providers.renderer.config as { quality?: string }).quality ??
        'standard';
      if (rendersByScene(graph))
        await renderByScene({
          graph,
          scenes: timelineResult.scenes,
          assetPaths,
          theme,
          directory,
          cache: join(environment.jobDirectory, 'work', 'scene-renders'),
          output,
          fps,
          quality,
          hyperframes: cli,
          ffmpeg: environment.tools.ffmpeg,
          ffprobe: environment.tools.ffprobe,
          signal: environment.signal,
        });
      else {
        const rendered = await runProcess(
          cli.executable,
          [
            ...cli.prefixArgs,
            'render',
            directory,
            '--output',
            output,
            '--fps',
            String(fps),
            '--quality',
            quality,
          ],
          { signal: environment.signal, cwd: directory },
        );
        if (rendered.exitCode !== 0)
          throw new StageFailure(
            'HYPERFRAMES_RENDER_FAILED',
            `HyperFrames render failed: ${(rendered.stderr || rendered.stdout).slice(-1500)}`,
            'transient',
          );
      }
      const media = await probeMediaFile(output, {
        ffprobePath: environment.tools.ffprobe,
        signal: environment.signal,
      });
      if (media.videoCodec === null || !media.durationUs)
        throw new StageFailure('RENDER_OUTPUT_INVALID', 'Renderer did not produce a video stream.');
      const artifactId = `render_${variant.id}_${environment.attemptId}`;
      result.videos[variant.id] = { path: rel(environment, output), durationUs: media.durationUs };
      files.push({ id: artifactId, path: output, kind: 'video', mimeType: 'video/mp4', media });
    }
    return { files, result: json(result) };
  },
};

/** Sound cues the design asked for, placed on the measured clock. */
function soundEvents(
  environment: StageEnvironment,
  timeline: TimelineResult,
  ingestResult: IngestResult,
) {
  return environment.plan.scenes.flatMap((scene, index) => {
    const motion = motionSceneOf(scene.visual);
    const timing = timeline.scenes[index]!;
    if (!motion) return [];
    const clock = motionClock(motion.cues, {
      durationSeconds: (timing.endUs - timing.startUs) / 1_000_000,
      words: ingestResult.narration[scene.id]?.words ?? [],
    });
    return motion.sounds.flatMap((sound) => {
      const at = cueSeconds(clock, sound.at);
      return at === null ? [] : [{ at: timing.startUs / 1_000_000 + at, kind: sound.kind }];
    });
  });
}

/** Phone-first designed videos get large, word-highlighted captions instead of a subtitle bar. */
const usesDynamicCaptions = (
  environment: StageEnvironment,
  variant: { width: number; height: number },
) =>
  variant.height > variant.width &&
  environment.plan.scenes.some((scene) => motionSceneOf(scene.visual) !== null);

const finalizeStage: StageDefinition = {
  id: 'finalize',
  async inputs(environment) {
    return json({
      render: sha256(canonicalJson(environment.upstream.render ?? {})),
      timeline: sha256(canonicalJson(environment.upstream.timeline ?? {})),
      captions: json(environment.settings.captions),
      audio: json(environment.settings.audio),
      ingest: sha256(canonicalJson(environment.upstream.ingest ?? {})),
    });
  },
  async run(environment) {
    const ingestResult = environment.upstream.ingest as unknown as IngestResult;
    const timelineResult = environment.upstream.timeline as unknown as TimelineResult;
    const renderResult = environment.upstream.render as unknown as RenderResult;
    const result: FinalizeResult = { variants: {} };
    const files: ProducedFile[] = [];
    const finalizer = createMediaFinalizer({ ffmpegPath: environment.tools.ffmpeg });
    const exporter = createVariantExporter({ ffmpegPath: environment.tools.ffmpeg });
    const directory = join(environment.jobDirectory, 'work', 'final', environment.attemptId);
    await mkdir(directory, { recursive: true });
    const clips = timelineResult.scenes.flatMap((timing) => {
      const narration = ingestResult.narration[timing.sceneId];
      return narration ? [{ timing, narration }] : [];
    });
    let audioPath: string | null = null;
    if (clips.length) {
      audioPath = join(directory, 'narration-mix.wav');
      const inputs = clips.flatMap(({ narration }) => [
        '-i',
        join(environment.jobDirectory, narration.path),
      ]);
      const filters = clips.map(
        ({ timing }, index) =>
          `[${index}:a]aresample=48000,aformat=channel_layouts=stereo,adelay=${Math.round(timing.startUs / 1000)}:all=1[a${index}]`,
      );
      const mix = `${clips.map((_, index) => `[a${index}]`).join('')}amix=inputs=${clips.length}:normalize=0:duration=longest[out]`;
      const run = await runProcess(
        environment.tools.ffmpeg,
        [
          '-hide_banner',
          '-nostdin',
          '-y',
          ...inputs,
          '-filter_complex',
          `${filters.join(';')};${mix}`,
          '-map',
          '[out]',
          '-t',
          (timelineResult.durationUs / 1_000_000).toFixed(6),
          '-c:a',
          'pcm_s16le',
          audioPath,
        ],
        { signal: environment.signal },
      );
      if (run.exitCode !== 0)
        throw new StageFailure(
          'AUDIO_MIX_FAILED',
          `Narration mixing failed: ${run.stderr.slice(-800)}`,
        );
    }
    const musicSetting = environment.settings.audio.music;
    const musicAsset = musicSetting.enabled ? ingestResult.assets[musicSetting.assetId] : undefined;
    if (musicSetting.enabled && musicAsset) {
      // Loop the bed to the video length, then duck it under narration when ducking is on.
      // The key is padded to that length too: the bed would otherwise stop with the last word.
      const seconds = (timelineResult.durationUs / 1_000_000).toFixed(6);
      const mixed = join(directory, 'final-mix.wav');
      const bed = `[${audioPath ? 1 : 0}:a]aresample=48000,aformat=channel_layouts=stereo,volume=${musicSetting.gainDb}dB,atrim=0:${seconds},asetpts=PTS-STARTPTS`;
      const graph = !audioPath
        ? `${bed}[out]`
        : environment.settings.audio.ducking
          ? `[0:a]aresample=48000,aformat=channel_layouts=stereo,asplit=2[voice][spoken];[spoken]apad,atrim=0:${seconds}[key];${bed}[bed];[bed][key]sidechaincompress=threshold=0.03:ratio=10:attack=20:release=500[ducked];[voice][ducked]amix=inputs=2:normalize=0:duration=longest[out]`
          : `[0:a]aresample=48000,aformat=channel_layouts=stereo[voice];${bed}[bed];[voice][bed]amix=inputs=2:normalize=0:duration=longest[out]`;
      const mixRun = await runProcess(
        environment.tools.ffmpeg,
        [
          '-hide_banner',
          '-nostdin',
          '-y',
          ...(audioPath ? ['-i', audioPath] : []),
          '-stream_loop',
          '-1',
          '-i',
          join(environment.jobDirectory, musicAsset.path),
          '-filter_complex',
          graph,
          '-map',
          '[out]',
          '-t',
          seconds,
          '-c:a',
          'pcm_s16le',
          mixed,
        ],
        { signal: environment.signal },
      );
      if (mixRun.exitCode !== 0)
        throw new StageFailure(
          'AUDIO_MIX_FAILED',
          `Music mixing failed: ${mixRun.stderr.slice(-800)}`,
        );
      audioPath = mixed;
    }
    if (audioPath && environment.settings.audio.effects) {
      const events = soundEvents(environment, timelineResult, ingestResult);
      if (events.length) {
        const effects = join(directory, 'effects.wav');
        await writeFile(effects, renderSoundEffects(events, timelineResult.durationUs / 1_000_000));
        const mixed = join(directory, 'effects-mix.wav');
        const mixRun = await runProcess(
          environment.tools.ffmpeg,
          [
            '-hide_banner',
            '-nostdin',
            '-y',
            '-i',
            audioPath,
            '-i',
            effects,
            '-filter_complex',
            '[0:a]aresample=48000,aformat=channel_layouts=stereo[a];[1:a]aresample=48000,aformat=channel_layouts=stereo[b];[a][b]amix=inputs=2:normalize=0:duration=first[out]',
            '-map',
            '[out]',
            '-c:a',
            'pcm_s16le',
            mixed,
          ],
          { signal: environment.signal },
        );
        if (mixRun.exitCode !== 0)
          throw new StageFailure(
            'AUDIO_MIX_FAILED',
            `Sound effect mixing failed: ${mixRun.stderr.slice(-800)}`,
          );
        audioPath = mixed;
      }
    }
    for (const variant of environment.settings.variants) {
      const variantDirectory = join(directory, variant.id);
      await mkdir(variantDirectory, { recursive: true });
      const renderedVideo = join(environment.jobDirectory, renderResult.videos[variant.id]!.path);
      let video = renderedVideo;
      let loudnessLufs: number | null = null;
      if (audioPath) {
        const muxed = join(variantDirectory, 'muxed.mp4');
        const measured = await finalizer.muxWithLoudness({
          videoPath: renderedVideo,
          audioPath,
          outputPath: muxed,
          durationUs: timelineResult.durationUs,
          targetLufs: -16,
          maxTruePeakDbtp: -1,
          signal: environment.signal,
        });
        video = measured.path;
        loudnessLufs = measured.measuredLufs;
      }
      const exported = await exporter.export(
        {
          videoPath: video,
          outputDirectory: join(variantDirectory, 'export'),
          baseName: `${environment.jobId}_${variant.id}`.slice(0, 190),
          timeline: timelineResult.variants[variant.id]!.timeline,
          captions: timelineResult.captionTrack,
          settings: environment.settings.captions,
          thumbnail: variant.thumbnail,
          frameHeight: variant.height,
          ...(usesDynamicCaptions(environment, variant)
            ? {
                dynamic: {
                  width: variant.width,
                  height: variant.height,
                  highlight: environment.settings.brand.primaryColor,
                },
              }
            : {}),
        },
        {
          operationId: `finalize_${variant.id}`,
          jobId: environment.jobId,
          attemptId: environment.attemptId,
          reservationId: null,
          outputDirectory: variantDirectory,
          deadlineAt: new Date(Date.now() + 2 * 3600_000).toISOString(),
          signal: environment.signal,
        },
      );
      const record: FinalizeResult['variants'][string] = {
        video: '',
        files: {},
        artifactIds: {},
        loudnessLufs,
      };
      for (const file of exported) {
        const relativePath = rel(environment, file.path);
        if (file.role === 'video') record.video = relativePath;
        else record.files[file.role] = relativePath;
        const media =
          file.role === 'video' || file.role === 'thumbnail'
            ? await probeMediaFile(file.path, {
                ffprobePath: environment.tools.ffprobe,
                signal: environment.signal,
              })
            : null;
        record.artifactIds![file.role] =
          `final_${variant.id}_${file.role}_${environment.attemptId}`;
        files.push({
          id: `final_${variant.id}_${file.role}_${environment.attemptId}`,
          path: file.path,
          kind: file.role === 'video' ? 'video' : file.role === 'thumbnail' ? 'image' : 'subtitles',
          mimeType:
            file.role === 'video'
              ? 'video/mp4'
              : file.role === 'thumbnail'
                ? 'image/jpeg'
                : file.role === 'vtt'
                  ? 'text/vtt'
                  : 'application/x-subrip',
          media,
        });
      }
      result.variants[variant.id] = record;
    }
    return { files, result: json(result) };
  },
};

const qualityStage: StageDefinition = {
  id: 'quality',
  async inputs(environment) {
    return json({ finalize: sha256(canonicalJson(environment.upstream.finalize ?? {})) });
  },
  async run(environment) {
    const timelineResult = environment.upstream.timeline as unknown as TimelineResult;
    const finalized = environment.upstream.finalize as unknown as FinalizeResult;
    const reports: Record<string, JsonObject> = {};
    const failures: string[] = [];
    const profile = qualityProfileFor(environment);
    for (const variant of environment.settings.variants) {
      const path = join(environment.jobDirectory, finalized.variants[variant.id]!.video);
      const observation = await analyzeFinalMedia(path, profile, {
        ffmpegPath: environment.tools.ffmpeg,
        ffprobePath: environment.tools.ffprobe,
        signal: environment.signal,
        timeoutMs: 15 * 60_000,
      });
      const report = evaluateTechnicalQuality({
        profile,
        timeline: timelineResult.variants[variant.id]!.timeline,
        captions: timelineResult.captionTrack,
        expectation: {
          width: variant.width,
          height: variant.height,
          frameRate: variant.frameRate,
          audioRequired: environment.settings.voice.mode !== 'none',
        },
        observation,
      });
      reports[variant.id] = json({
        passed: report.passed,
        checks: report.checks,
        findings: report.findings,
        observation,
      });
      for (const finding of report.findings)
        failures.push(`${variant.id}: ${finding.code} ${finding.message}`);
    }
    const directory = join(environment.jobDirectory, 'work', 'quality');
    await mkdir(directory, { recursive: true });
    const reportPath = join(directory, `quality.${environment.attemptId}.json`);
    await writeFile(reportPath, JSON.stringify(reports, null, 2));
    if (failures.length)
      throw new StageFailure(
        'QUALITY_GATE_FAILED',
        `Technical quality gate failed: ${failures.slice(0, 6).join('; ')}`,
      );
    return {
      files: [
        {
          id: `quality_${environment.attemptId}`,
          path: reportPath,
          kind: 'json',
          mimeType: 'application/json',
          media: null,
        },
      ],
      result: json({ passed: true, reports }),
    };
  },
};

export const PRODUCTION_STAGES: readonly StageDefinition[] = [
  captureStage,
  speechStage,
  ingest,
  timelineStage,
  renderStage,
  finalizeStage,
  qualityStage,
  reviewStage,
  deliverStage,
];
