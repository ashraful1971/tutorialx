import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  type ArtifactManifest,
  artifactManifestSchema,
  canonicalJson,
  type Diagnostic,
  type JsonObject,
  microsecondsToFrame,
  type OperationContext,
  type ProviderDescriptor,
  type ProviderReadiness,
  type RendererProvider,
  type RenderRequest,
  renderResultSchema,
} from '@tutorialx/contracts';
import { type BrandedLayout, resolveBrandedLayout } from '@tutorialx/core';
import type { ProcessRunner } from './hyperframes.js';
import {
  REMOTION_PACK_VERSION,
  REMOTION_TEMPLATE_IDS,
  remotionTemplatePack,
} from './remotion-pack.js';

export const REMOTION_VERSION = '4.0.550';
export const REMOTION_PROVIDER_VERSION = '1.0.0';
export { REMOTION_TEMPLATE_IDS };

/**
 * Remotion is an optional runtime. `runtimeDirectory` must contain `node_modules` with
 * `remotion`, `@remotion/cli`, `react`, and `react-dom` (see docs/remotion-rendering.md).
 */
export interface RemotionOptions {
  workspaceId: string;
  settingsDigest: string;
  artifactRoot: string;
  runtimeDirectory: string;
  /** Explicit browser; Remotion's implicit browser download is never triggered. */
  browserExecutable: string;
  browserMode?: 'headless-shell' | 'chrome-for-testing';
  /** Defaults to `<runtimeDirectory>/node_modules/.bin/remotion`. */
  command?: { executable: string; prefixArgs?: readonly string[] };
  ffprobePath?: string;
  runner?: ProcessRunner;
  maxOutputBytes?: number;
  maxDiagnosticBytes?: number;
  now?(): string;
}

interface Config {
  quality: 'draft' | 'standard' | 'high';
  maxOutputBytes: number;
}

const CRF = { draft: 28, standard: 23, high: 18 } as const;

function parseConfig(value: JsonObject): Config | null {
  if (Object.keys(value).some((key) => !['quality', 'maxOutputBytes'].includes(key))) return null;
  const { quality, maxOutputBytes } = value;
  if (
    !['draft', 'standard', 'high'].includes(String(quality)) ||
    !Number.isSafeInteger(maxOutputBytes) ||
    Number(maxOutputBytes) < 1
  )
    return null;
  return { quality: quality as Config['quality'], maxOutputBytes: Number(maxOutputBytes) };
}

/** Common primitives only. `visual:custom` is intentionally absent, so negotiation rejects it. */
function descriptor(): ProviderDescriptor & { kind: 'renderer' } {
  return {
    id: 'remotion',
    kind: 'renderer',
    version: REMOTION_PROVIDER_VERSION,
    contractVersion: 1,
    configurationSchema: {
      type: 'object',
      properties: {
        quality: { enum: ['draft', 'standard', 'high'] },
        maxOutputBytes: { type: 'integer', minimum: 1 },
      },
      required: ['quality', 'maxOutputBytes'],
      additionalProperties: false,
    },
    capabilities: {
      features: [
        'preflight:compositions',
        'asset-staging',
        'atomic-output',
        'visual:text',
        'visual:image',
        'visual:video',
        'visual:browser',
        'visual:diagram',
        'transition:cut',
        'transition:fade',
        'transition:slide',
        'captions:embedded',
        'audio:music',
        'audio:effects',
      ],
      languages: [],
      formats: ['video/mp4', 'codec:h264', 'container:mp4'],
      modalities: ['video'],
    },
    runtime: {
      platforms: ['darwin', 'linux', 'win32'],
      dependencies: [
        { id: 'remotion', versionRange: `=${REMOTION_VERSION}`, optional: false },
        { id: 'chromium', versionRange: '>=120', optional: false },
        { id: 'ffprobe', versionRange: '>=6', optional: false },
      ],
      memoryMiB: 4096,
      gpu: false,
    },
    execution: {
      location: 'local',
      maxDurationMs: 900_000,
      cancellation: 'best-effort',
      sideEffect: 'idempotent',
      idempotency: 'supported',
      permissions: ['read-assets', 'write-work', 'subprocess', 'browser'],
    },
    pricing: 'free',
  };
}

function failure(code: string, message: string): ProviderReadiness {
  return {
    ready: false,
    diagnostics: [{ code, message, classification: 'permanent', retryable: false }],
  };
}

function contained(root: string, candidate: string) {
  const path = resolve(root, candidate);
  const rel = relative(resolve(root), path);
  if (rel === '..' || rel.startsWith(`..${sep}`)) throw new Error('REMOTION_PATH_ESCAPE');
  return path;
}

async function fileDigest(path: string) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex');
}

async function treeDigest(root: string, current = root): Promise<string> {
  const digest = createHash('sha256');
  for (const name of (await readdir(current)).sort()) {
    const path = join(current, name);
    const info = await lstat(path);
    if (info.isSymbolicLink()) throw new Error('REMOTION_STAGE_SYMLINK');
    digest.update(relative(root, path).split(sep).join('/')).update('\0');
    digest.update(info.isDirectory() ? await treeDigest(root, path) : await fileDigest(path));
    digest.update('\0');
  }
  return digest.digest('hex');
}

function defaultRunner(): ProcessRunner {
  return {
    run(executable, args, options) {
      return new Promise((resolveResult, reject) => {
        const child = spawn(executable, [...args], {
          cwd: options.cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          signal: options.signal,
          env: { ...process.env, NO_COLOR: '1' },
        });
        let stdout = '';
        let stderr = '';
        let size = 0;
        const append = (target: 'stdout' | 'stderr', chunk: Buffer) => {
          size += chunk.byteLength;
          if (size > options.maxOutputBytes) {
            child.kill('SIGKILL');
            reject(new Error('REMOTION_DIAGNOSTIC_LIMIT_EXCEEDED'));
            return;
          }
          if (target === 'stdout') stdout += chunk.toString('utf8');
          else stderr += chunk.toString('utf8');
        };
        child.stdout.on('data', (chunk: Buffer) => append('stdout', chunk));
        child.stderr.on('data', (chunk: Buffer) => append('stderr', chunk));
        child.once('error', reject);
        child.once('close', (code) => resolveResult({ exitCode: code ?? -1, stdout, stderr }));
      });
    },
  };
}

function deadline(context: OperationContext) {
  context.signal.throwIfAborted();
  if (Date.parse(context.deadlineAt) <= Date.now()) throw new Error('REMOTION_DEADLINE_EXCEEDED');
}

function operationSignal(context: OperationContext) {
  deadline(context);
  const remaining = Date.parse(context.deadlineAt) - Date.now();
  return AbortSignal.any([
    context.signal,
    AbortSignal.timeout(Math.min(2_147_483_647, Math.max(1, remaining))),
  ]);
}

const EXTENSIONS: Readonly<Record<string, string>> = {
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/flac': '.flac',
  'audio/ogg': '.ogg',
  'audio/aac': '.aac',
  'audio/mp4': '.m4a',
};

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RemotionProps {
  family: string;
  templateId: string;
  width: number;
  height: number;
  fps: number;
  durationInFrames: number;
  brand: { name: string; primaryColor: string; fontFamily: string };
  layout: BrandedLayout;
  scenes: JsonObject[];
  audio: JsonObject[];
  captions: JsonObject | null;
}

/** Files that must be staged (asset id to public-relative path). */
export interface RemotionPlan {
  props: RemotionProps;
  files: ReadonlyMap<string, { asset: ArtifactManifest; target: string }>;
}

function containFit(
  source: { width: number; height: number } | null,
  region: Rect,
  fit: 'contain' | 'cover',
): Rect {
  if (!source || fit === 'cover') return region;
  const scale = Math.min(region.width / source.width, region.height / source.height);
  const width = Math.round(source.width * scale);
  const height = Math.round(source.height * scale);
  return {
    x: region.x + Math.round((region.width - width) / 2),
    y: region.y + Math.round((region.height - height) / 2),
    width,
    height,
  };
}

/**
 * Pure translation of the approved plan/timeline/assets/captions into the pack's props.
 * Throws a `REMOTION_*` code for anything outside the common primitive subset.
 */
export function planRemotionRender(request: RenderRequest): RemotionPlan {
  const { plan, timeline } = request;
  const settings = plan.effective.settings;
  if (!REMOTION_TEMPLATE_IDS.includes(request.templateId as never))
    throw new Error('REMOTION_TEMPLATE_MISSING');
  for (const scene of plan.scenes)
    if (scene.visual.kind === 'custom') throw new Error('REMOTION_CUSTOM_SCENE_UNSUPPORTED');
  const variant = settings.variants.find((entry) => entry.id === timeline.variantId);
  if (!variant) throw new Error('REMOTION_VARIANT_MISSING');
  const fps = timeline.frameRate.numerator / timeline.frameRate.denominator;
  const frame = (us: number) => microsecondsToFrame(us, timeline.frameRate);
  const byId = new Map(request.assets.map((asset) => [asset.id, asset]));
  const files = new Map<string, { asset: ArtifactManifest; target: string }>();
  const stage = (artifactId: string) => {
    const asset = byId.get(artifactId);
    if (!asset || asset.storage.kind !== 'local') throw new Error('REMOTION_ASSET_MISSING');
    const existing = files.get(artifactId);
    if (existing) return existing.target;
    const target = `assets/${asset.id}${EXTENSIONS[asset.mimeType] ?? ''}`;
    files.set(artifactId, { asset, target });
    return target;
  };
  const brand = {
    name: settings.brand.name,
    primaryColor: settings.brand.primaryColor,
    fontFamily: settings.brand.fontFamily,
  };
  const captionsOn = ['embedded', 'both'].includes(settings.captions.mode) && request.captions;
  const baseInput = {
    templateId: request.templateId,
    variant: { id: variant.id, width: variant.width, height: variant.height },
    brand: {
      name: brand.name.trim() || 'TutorialX',
      primaryColor: brand.primaryColor,
      logoArtifactId: settings.brand.logoAssetId,
    },
    caption: captionsOn
      ? {
          position: settings.captions.style.position,
          fontSize: settings.captions.style.fontSize,
          maxLines: settings.captions.style.maxLines,
        }
      : null,
  };
  const layout = resolveBrandedLayout({ ...baseInput, source: null, focus: null });
  const scenes: JsonObject[] = [];
  for (const scene of plan.scenes) {
    const clips = timeline.clips.filter((clip) => clip.sceneId === scene.id);
    const visualClip = clips.find((clip) => clip.track === 'visual');
    const bounds = clips.length ? clips : null;
    if (!bounds) throw new Error('REMOTION_SCENE_TIMING_MISSING');
    const startUs = Math.min(...bounds.map((clip) => clip.range.startUs));
    const endUs = Math.max(...bounds.map((clip) => clip.range.endUs));
    const startFrame = frame(startUs);
    const endFrame = Math.max(startFrame + 1, frame(endUs));
    const visual = scene.visual;
    const entry: JsonObject = {
      id: scene.id,
      title: scene.title,
      transition: scene.transition,
      startFrame,
      endFrame,
      visual: JSON.parse(JSON.stringify(visual)) as JsonObject,
      clip: null,
    };
    if (visual.kind === 'image' || visual.kind === 'video' || visual.kind === 'browser') {
      if (!visualClip) throw new Error('REMOTION_SCENE_ASSET_MISSING');
      const asset = byId.get(visualClip.artifactId);
      const file = stage(visualClip.artifactId);
      const type = asset?.kind === 'image' ? 'image' : 'video';
      const fit = visual.kind === 'browser' ? 'contain' : visual.fit;
      const source =
        asset?.media?.width && asset.media.height
          ? { width: asset.media.width, height: asset.media.height }
          : null;
      const focus = visual.kind === 'browser' ? visual.focus : null;
      const focused = resolveBrandedLayout({ ...baseInput, source, focus });
      entry.clip = {
        file,
        type,
        fit,
        sourceStartFrame: frame(visualClip.sourceStartUs),
        playbackRate: visualClip.playbackRate,
      };
      entry.mediaRect = containFit(source, layout.contentRegion, fit) as unknown as JsonObject;
      entry.focusTransform = focused.focusTransform as unknown as JsonObject;
      entry.masks = (visual.kind === 'browser' && fit === 'contain'
        ? visual.maskRegions
        : []) as unknown as JsonObject[];
    }
    scenes.push(entry);
  }
  const audio: JsonObject[] = timeline.clips
    .filter((clip) => clip.track !== 'visual')
    .map((clip) => ({
      id: clip.id,
      role: clip.track,
      file: stage(clip.artifactId),
      startFrame: frame(clip.range.startUs),
      endFrame: Math.max(frame(clip.range.startUs) + 1, frame(clip.range.endUs)),
      sourceStartFrame: frame(clip.sourceStartUs),
      volume: Math.round(10 ** (clip.gainDb / 20) * 10_000) / 10_000,
      playbackRate: clip.playbackRate,
    }));
  const captions = captionsOn
    ? {
        style: settings.captions.style as unknown as JsonObject,
        cues: request.captions!.cues.map((cue) => ({
          startFrame: frame(cue.range.startUs),
          endFrame: Math.max(frame(cue.range.startUs) + 1, frame(cue.range.endUs)),
          text: cue.text,
        })),
      }
    : null;
  return {
    props: {
      family: layout.family,
      templateId: request.templateId,
      width: variant.width,
      height: variant.height,
      fps,
      durationInFrames: Math.max(1, frame(timeline.durationUs)),
      brand,
      layout,
      scenes,
      audio,
      captions,
    },
    files,
  };
}

function parseProbe(value: string) {
  const probe = JSON.parse(value) as {
    streams?: Array<Record<string, unknown>>;
    format?: Record<string, unknown>;
  };
  const video = probe.streams?.find((stream) => stream.codec_type === 'video');
  const audio = probe.streams?.find((stream) => stream.codec_type === 'audio');
  const duration = Number(video?.duration ?? probe.format?.duration);
  const width = Number(video?.width);
  const height = Number(video?.height);
  const [numerator = 0, denominator = 0] = String(video?.avg_frame_rate ?? '')
    .split('/')
    .map(Number);
  const videoCodec = String(video?.codec_name ?? '');
  if (
    !(duration > 0) ||
    !(width > 0) ||
    !(height > 0) ||
    !(numerator > 0) ||
    !(denominator > 0) ||
    !videoCodec
  )
    throw new Error('REMOTION_OUTPUT_PROBE_FAILED');
  return {
    durationUs: Math.round(duration * 1_000_000),
    width,
    height,
    frameRate: { numerator, denominator },
    videoCodec,
    audioCodec: audio ? String(audio.codec_name ?? '') || null : null,
    sampleRate: audio && Number(audio.sample_rate) > 0 ? Number(audio.sample_rate) : null,
    channels: audio && Number(audio.channels) > 0 ? Number(audio.channels) : null,
  };
}

export function createRemotionRenderer(
  configValue: JsonObject,
  options: RemotionOptions,
): RendererProvider {
  const config = parseConfig(configValue);
  const runner = options.runner ?? defaultRunner();
  const cli = options.command ?? {
    executable: join(options.runtimeDirectory, 'node_modules', '.bin', 'remotion'),
    prefixArgs: [],
  };
  const run = (args: readonly string[], context: OperationContext | null, cwd?: string) =>
    runner.run(cli.executable, [...(cli.prefixArgs ?? []), ...args], {
      ...(cwd ? { cwd } : {}),
      signal: context ? operationSignal(context) : new AbortController().signal,
      maxOutputBytes: options.maxDiagnosticBytes ?? 4 * 1024 * 1024,
    });
  const browserArgs = [
    `--browser-executable=${options.browserExecutable}`,
    `--chrome-mode=${options.browserMode ?? 'headless-shell'}`,
  ];

  async function available(): Promise<ProviderReadiness> {
    if (!config)
      return failure('REMOTION_CONFIGURATION_INVALID', 'Remotion configuration is invalid.');
    const browser = await lstat(options.browserExecutable).catch(() => null);
    if (!browser?.isFile())
      return failure(
        'REMOTION_BROWSER_MISSING',
        'Configure an installed Chromium; Remotion is not allowed to download one implicitly.',
      );
    const result = await run(['--version'], null).catch(() => null);
    // `remotion --version` prints the CLI name/version and then its help, with a nonzero exit.
    const reported = result?.stdout.match(/^@remotion\/cli (\d+\.\d+\.\d+)/m)?.[1];
    if (!result || reported !== REMOTION_VERSION)
      return failure(
        'REMOTION_VERSION_MISMATCH',
        `Remotion ${REMOTION_VERSION} is required (npm install remotion@${REMOTION_VERSION} @remotion/cli@${REMOTION_VERSION}).`,
      );
    return { ready: true, diagnostics: [] };
  }

  async function stageProject(
    request: RenderRequest,
    context: OperationContext,
    purpose: 'preflight' | 'render',
  ) {
    deadline(context);
    const plan = planRemotionRender(request);
    const directory = join(context.outputDirectory, `.remotion-${context.attemptId}-${purpose}`);
    await rm(directory, { recursive: true, force: true });
    await mkdir(directory, { recursive: true, mode: 0o700 });
    for (const [path, content] of Object.entries(remotionTemplatePack()).sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      const destination = contained(directory, path);
      await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      await writeFile(destination, content, { flag: 'wx', mode: 0o600 });
    }
    const artifactRoot = await realpath(options.artifactRoot).catch(() => {
      throw new Error('REMOTION_ARTIFACT_ROOT_MISSING');
    });
    for (const [, { asset, target }] of [...plan.files].sort(([a], [b]) => a.localeCompare(b))) {
      if (asset.storage.kind !== 'local') throw new Error('REMOTION_ASSET_MISSING');
      const source = await realpath(contained(artifactRoot, asset.storage.path)).catch(() => {
        throw new Error('REMOTION_ASSET_MISSING');
      });
      contained(artifactRoot, source);
      const info = await lstat(source);
      if (!info.isFile()) throw new Error('REMOTION_ASSET_MISSING');
      if ((await fileDigest(source)) !== asset.digest)
        throw new Error('REMOTION_ASSET_DIGEST_MISMATCH');
      const destination = contained(join(directory, 'public'), target);
      await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      const output = await open(destination, 'wx', 0o600);
      try {
        for await (const chunk of createReadStream(source)) await output.write(chunk);
      } finally {
        await output.close();
      }
    }
    await writeFile(join(directory, 'props.json'), `${JSON.stringify(plan.props)}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
    const digest = await treeDigest(directory);
    // Link the optional runtime only after the staged tree is fingerprinted.
    await symlink(
      await realpath(join(options.runtimeDirectory, 'node_modules')).catch(() => {
        throw new Error('REMOTION_RUNTIME_MISSING');
      }),
      join(directory, 'node_modules'),
      'dir',
    );
    return { directory, digest };
  }

  return {
    descriptor: descriptor(),
    validateConfiguration(value) {
      return parseConfig(value)
        ? { ready: true, diagnostics: [] }
        : failure('REMOTION_CONFIGURATION_INVALID', 'Remotion configuration is invalid.');
    },
    readiness: available,
    async estimate() {
      return { expectedUsdMicros: 0, upperBoundUsdMicros: 0, validUntil: null, uncertainty: [] };
    },
    async preflight(request, context) {
      const readiness = await available();
      if (!readiness.ready) return readiness;
      try {
        const staged = await stageProject(request, context, 'preflight');
        const result = await run(
          [
            'compositions',
            'src/index.js',
            `--props=${join(staged.directory, 'props.json')}`,
            ...browserArgs,
          ],
          context,
          staged.directory,
        );
        // The composition list is emitted at info level, so this command keeps the default log level.
        if (result.exitCode !== 0 || !/\bmain\b/.test(result.stdout))
          return failure('REMOTION_CHECK_FAILED', 'Remotion could not resolve the composition.');
        return { ready: true, diagnostics: [] };
      } catch (error) {
        const reason = error instanceof Error ? error.message : '';
        return failure(
          /^(REMOTION|TEMPLATE)_[A-Z0-9_]+$/.test(reason) ? reason : 'REMOTION_PREFLIGHT_FAILED',
          'Remotion staging or preflight failed.',
        );
      }
    },
    async render(request, context) {
      if (!config) throw new Error('REMOTION_CONFIGURATION_INVALID');
      deadline(context);
      if (!(await available()).ready) throw new Error('REMOTION_VERSION_MISMATCH');
      const staged = await stageProject(request, context, 'render');
      const finalName = `${context.operationId}.mp4`;
      const finalPath = join(context.outputDirectory, finalName);
      const partial = join(context.outputDirectory, `.${context.operationId}.partial.mp4`);
      await unlink(partial).catch(() => undefined);
      const rendered = await run(
        [
          'render',
          'src/index.js',
          'main',
          partial,
          `--props=${join(staged.directory, 'props.json')}`,
          `--public-dir=${join(staged.directory, 'public')}`,
          '--codec=h264',
          `--crf=${CRF[config.quality]}`,
          '--log=error',
          ...browserArgs,
        ],
        context,
        staged.directory,
      );
      if (rendered.exitCode !== 0) {
        await unlink(partial).catch(() => undefined);
        throw new Error('REMOTION_RENDER_FAILED');
      }
      const info = await stat(partial).catch(() => null);
      const maximum = Math.min(
        config.maxOutputBytes,
        options.maxOutputBytes ?? config.maxOutputBytes,
      );
      if (!info?.isFile() || info.size < 1 || info.size > maximum) {
        await unlink(partial).catch(() => undefined);
        throw new Error('REMOTION_OUTPUT_LIMIT_EXCEEDED');
      }
      const probe = await runner.run(
        options.ffprobePath ?? 'ffprobe',
        ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', partial],
        {
          signal: operationSignal(context),
          maxOutputBytes: options.maxDiagnosticBytes ?? 4 * 1024 * 1024,
        },
      );
      let media: ReturnType<typeof parseProbe>;
      try {
        if (probe.exitCode !== 0) throw new Error('probe');
        media = parseProbe(probe.stdout);
      } catch {
        await unlink(partial).catch(() => undefined);
        throw new Error('REMOTION_OUTPUT_PROBE_FAILED');
      }
      const result = renderResultSchema.parse({
        video: artifactManifestSchema.parse({
          schemaVersion: 1,
          id: context.operationId,
          createdAt: options.now?.() ?? new Date().toISOString(),
          workspaceId: options.workspaceId,
          jobId: context.jobId,
          kind: 'video',
          mimeType: 'video/mp4',
          storage: { kind: 'local', path: finalName },
          digest: await fileDigest(partial),
          sizeBytes: info.size,
          media,
          provenance: {
            stageId: 'render',
            attemptId: context.attemptId,
            inputDigests: [
              ...request.assets.map((asset) => asset.digest),
              createHash('sha256').update(canonicalJson(request.timeline)).digest('hex'),
            ],
            provider: { id: 'remotion', version: REMOTION_PROVIDER_VERSION },
            settingsDigest: options.settingsDigest,
            templateDigest: staged.digest,
          },
        }),
        thumbnail: null,
        diagnostics: [] as Diagnostic[],
      });
      await link(partial, finalPath);
      await unlink(partial);
      return result;
    },
  };
}

export { REMOTION_PACK_VERSION };
