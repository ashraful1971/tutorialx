import { createHash } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { canonicalJson, type JsonObject, type ProviderSelection } from '@tutorialx/contracts';
import { createActionService } from './actions.js';
import { jobDirectory } from './files.js';
import { espeakSelection, googleSpeechSelection, kokoroSelection } from './providers.js';
import { LOCAL_REVIEWER_ID, runLocalReviewer } from './reviewer.js';
import { runWorker, type WorkerOptions } from './worker/engine.js';

export type VideoVoice = 'espeak-ng' | 'kokoro' | 'google';

export interface VideoCreateOptions {
  workspace: string;
  topic: string;
  title?: string;
  audience?: string;
  /** Files or directories (images, text/markdown, other files) copied into the workspace. */
  materials: string[];
  voice: VideoVoice;
  voiceId?: string;
  language?: string;
  kokoroModelDir?: string;
  /** USD allowed for hosted voices (Google). Default 1.00. */
  budgetUsd?: number;
  /** Agent-authored scenes (JSON array of scene plans) used instead of the deterministic draft. */
  planFile?: string;
  /** Scripted capture scenes, see docs/full-video.md. */
  captureScript?: string;
  /** Background music file (copied into the workspace, mixed under the narration). */
  music?: string;
  aspect?: 'landscape' | 'portrait' | 'both';
  /** `local` runs the built-in mechanical reviewer; `external` stops when the review pack is ready. */
  reviewer?: 'local' | 'external';
  log?: (line: string) => void;
  worker?: Partial<WorkerOptions>;
}

export interface VideoCreateResult {
  status: 'finished' | 'review-needed' | 'failed' | 'waiting';
  jobId: string;
  workspace: string;
  jobDirectory: string;
  packages: { variantId: string; directory: string; video: string; files: string[] }[];
  message: string;
  reviewBriefs: string[];
}

const IMAGE = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const TEXT = new Set(['.txt', '.md', '.markdown']);
const sha = (value: unknown) =>
  createHash('sha256')
    .update(canonicalJson(value as JsonObject))
    .digest('hex');
const idKey = (name: string) => createHash('sha256').update(`video-create:${name}`).digest('hex');
const stem = (path: string) =>
  basename(path, extname(path))
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '_')
    .replace(/^[^a-z]+/, '')
    .replace(/_+$/, '');
const humanize = (path: string) =>
  basename(path, extname(path)).replaceAll(/[_-]+/g, ' ').replaceAll(/\s+/g, ' ').trim();
const clip = (text: string, length: number) =>
  text.length <= length ? text : `${text.slice(0, length - 1).trimEnd()}…`;
const sentence = (text: string) => {
  const trimmed = text.replaceAll(/\s+/g, ' ').trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
};

interface Material {
  kind: 'image' | 'text' | 'file' | 'audio';
  /** Original absolute path. */
  path: string;
  /** Name inside the workspace `materials/` folder. */
  name: string;
}

async function collect(paths: string[]): Promise<Material[]> {
  const found: Material[] = [];
  const used = new Set<string>();
  const visit = async (path: string, depth: number) => {
    const info = await stat(path);
    if (info.isDirectory()) {
      if (depth > 3) return;
      for (const entry of (await readdir(path)).sort()) {
        if (entry.startsWith('.')) continue;
        await visit(join(path, entry), depth + 1);
      }
      return;
    }
    const extension = extname(path).toLowerCase();
    let name = basename(path).replaceAll(/[^A-Za-z0-9._-]+/g, '_');
    while (used.has(name)) name = `_${name}`;
    used.add(name);
    const kind = IMAGE.has(extension)
      ? 'image'
      : TEXT.has(extension)
        ? 'text'
        : ['.mp3', '.wav', '.m4a', '.ogg', '.flac'].includes(extension)
          ? 'audio'
          : 'file';
    found.push({ kind, path, name });
  };
  for (const path of paths) await visit(resolve(path), 0);
  return found;
}

interface Draft {
  id: string;
  title: string;
  narration: string;
  visual: JsonObject;
  /** Material name the scene is about; null for brief-level scenes. */
  material: string | null;
  transition?: 'cut' | 'fade' | 'slide';
  seconds?: number;
}

/** Deterministic draft. It is intentionally plain: pass --plan for editorial narration. */
async function draftScenes(
  options: VideoCreateOptions,
  materials: Material[],
  sidecars: Map<string, string>,
): Promise<Draft[]> {
  const title = options.title ?? options.topic;
  const scenes: Draft[] = [
    {
      id: 'scene_title',
      title,
      narration: sentence(`${title}. ${options.topic === title ? '' : options.topic}`).replace(
        /\.\s*\.$/,
        '.',
      ),
      visual: { kind: 'text', headline: clip(title, 120), body: clip(options.topic, 400) },
      material: null,
      transition: 'fade',
    },
  ];
  const taken = new Set(scenes.map((scene) => scene.id));
  const unique = (base: string) => {
    let candidate = `scene_${base || 'item'}`.slice(0, 100);
    let index = 2;
    while (taken.has(candidate)) candidate = `scene_${base}_${index++}`;
    taken.add(candidate);
    return candidate;
  };
  for (const material of materials) {
    if (material.kind === 'image') {
      const narration = sidecars.get(material.name) ?? `Here is ${humanize(material.name)}.`;
      scenes.push({
        id: unique(stem(material.name)),
        title: clip(humanize(material.name) || 'Image', 120),
        narration: sentence(narration),
        visual: { kind: 'image', assetId: stem(material.name), fit: 'contain' },
        material: material.name,
        transition: 'fade',
      });
    } else if (material.kind === 'text') {
      const text = await readFile(material.path, 'utf8');
      const paragraphs = text
        .split(/\n\s*\n/)
        .map((part) => part.trim())
        .filter(Boolean);
      let heading = humanize(material.name);
      for (const paragraph of paragraphs.slice(0, 12)) {
        const headingMatch = /^#{1,3}\s+(.+)$/.exec(paragraph);
        if (headingMatch && !paragraph.includes('\n')) {
          heading = headingMatch[1]!.trim();
          continue;
        }
        const plain = paragraph
          .replaceAll(/^#{1,6}\s+/gm, '')
          .replaceAll(/[*_`>]/g, '')
          .replaceAll(/\s+/g, ' ')
          .trim();
        if (!plain) continue;
        scenes.push({
          id: unique(stem(`${material.name}_${scenes.length}`)),
          title: clip(heading || 'Notes', 120),
          narration: clip(plain, 900),
          visual: { kind: 'text', headline: clip(heading || 'Notes', 120), body: clip(plain, 600) },
          material: material.name,
          transition: 'fade',
        });
      }
    }
  }
  scenes.push({
    id: unique('outro'),
    title: 'Summary',
    narration: sentence(`That covers ${title}. Thanks for watching`),
    visual: { kind: 'text', headline: 'Thanks for watching', body: clip(title, 200) },
    material: null,
    transition: 'fade',
  });
  return scenes;
}

interface CaptureScript {
  scenes: {
    id: string;
    title?: string;
    narration?: string;
    position?: 'after-title' | 'end';
    target: string;
    setupRecipeId?: string | null;
    focus?: JsonObject | null;
    maskRegions?: JsonObject[];
    transition?: 'cut' | 'fade' | 'slide';
    steps: JsonObject[];
  }[];
  mutationTargets?: string[];
  recipes?: Record<string, { resetUrl: string; tokenEnv?: string }>;
}

const originOf = (url: string) => new URL(url).origin;

function captureScenes(script: CaptureScript, evidenceId: string) {
  return script.scenes.map((scene) => ({
    position: scene.position ?? 'after-title',
    plan: {
      id: scene.id,
      title: scene.title ?? scene.id,
      narration: scene.narration ?? '',
      intent: scene.title ?? scene.id,
      evidenceIds: [evidenceId],
      visual: {
        kind: 'browser',
        target: scene.target,
        setupRecipeId: scene.setupRecipeId ?? null,
        focus: scene.focus ?? null,
        maskRegions: scene.maskRegions ?? [],
        steps: scene.steps.map((step, index) => ({
          id: `step_${index + 1}`,
          description: String(step.action ?? 'step'),
          evidenceIds: [evidenceId],
          dwellUs: 600_000,
          ...step,
        })),
      },
      estimatedDurationUs: 8_000_000,
      transition: scene.transition ?? 'fade',
      variantFraming: {},
    } as JsonObject,
  }));
}

const VARIANTS: Record<string, JsonObject> = {
  landscape: {
    id: 'landscape',
    aspectRatio: '16:9',
    width: 1280,
    height: 720,
    frameRate: { numerator: 30, denominator: 1 },
    codec: 'h264',
    container: 'mp4',
    thumbnail: true,
  },
  portrait: {
    id: 'portrait',
    aspectRatio: '9:16',
    width: 720,
    height: 1280,
    frameRate: { numerator: 30, denominator: 1 },
    codec: 'h264',
    container: 'mp4',
    thumbnail: true,
  },
};

function voiceSelection(options: VideoCreateOptions): {
  provider: ProviderSelection;
  voiceId: string;
} {
  const language = options.language ?? 'en-US';
  if (options.voice === 'google')
    return {
      provider: googleSpeechSelection({ languages: [language] }),
      voiceId: options.voiceId ?? `${language}-Neural2-C`,
    };
  if (options.voice === 'kokoro') {
    if (!options.kokoroModelDir)
      throw new Error('The kokoro voice needs --kokoro-model-dir (see docs/local-speech.md).');
    return {
      provider: kokoroSelection({
        modelDir: resolve(options.kokoroModelDir),
        languages: [language],
      }),
      voiceId: options.voiceId ?? 'af_heart',
    };
  }
  const provider = espeakSelection({ language });
  const voices = (provider.config as { voices: { id: string }[] }).voices;
  return { provider, voiceId: options.voiceId ?? voices[0]!.id };
}

/**
 * The friendly entry point: materials + topic in, delivery package out. Everything goes through the
 * same action service, worker, review, and delivery code as the individual commands.
 */
export async function createVideo(options: VideoCreateOptions): Promise<VideoCreateResult> {
  const log = options.log ?? (() => undefined);
  const workspace = resolve(options.workspace);
  const reviewerMode = options.reviewer ?? 'local';
  await mkdir(workspace, { recursive: true });

  // 1. Gather inputs before touching the workspace so the policy ceiling can match what is needed.
  const materials = await collect(options.materials);
  const sidecars = new Map<string, string>();
  const audio = materials.filter((material) => material.kind === 'audio');
  const used = materials.filter((material) => {
    if (material.kind !== 'text') return true;
    const image = materials.find(
      (candidate) => candidate.kind === 'image' && stem(candidate.name) === stem(material.name),
    );
    if (image) {
      sidecars.set(image.name, '');
      return false;
    }
    return true;
  });
  for (const image of materials.filter((material) => material.kind === 'image')) {
    const sidecar = materials.find(
      (candidate) => candidate.kind === 'text' && stem(candidate.name) === stem(image.name),
    );
    if (sidecar) sidecars.set(image.name, (await readFile(sidecar.path, 'utf8')).trim());
  }
  const script: CaptureScript | null = options.captureScript
    ? (JSON.parse(await readFile(resolve(options.captureScript), 'utf8')) as CaptureScript)
    : null;
  const musicFile = options.music ? resolve(options.music) : (audio[0]?.path ?? null);
  const evidenceSources = used.filter((material) =>
    ['image', 'text', 'file'].includes(material.kind),
  );

  let drafts: Draft[];
  if (options.planFile) {
    const parsed = JSON.parse(await readFile(resolve(options.planFile), 'utf8')) as unknown;
    const list = Array.isArray(parsed) ? parsed : (parsed as { scenes?: unknown }).scenes;
    if (!Array.isArray(list)) throw new Error('--plan must be a JSON array of scene plans.');
    drafts = list as Draft[];
  } else {
    drafts = await draftScenes(options, evidenceSources, sidecars);
  }
  const captured = script ? captureScenes(script, 'evidence_brief') : [];
  const narrationCharacters =
    drafts.reduce((sum, scene) => sum + String(scene.narration ?? '').length, 0) +
    captured.reduce((sum, item) => sum + String(item.plan.narration).length, 0);

  const origins = new Set<string>();
  const mutationTargets = new Set<string>(script?.mutationTargets ?? []);
  for (const item of captured) {
    const visual = item.plan.visual as { target: string; steps: { url?: string }[] };
    origins.add(originOf(visual.target));
    for (const step of visual.steps) if (step.url) origins.add(originOf(step.url));
  }
  for (const target of mutationTargets) origins.add(originOf(target));

  const { provider, voiceId } = voiceSelection(options);
  const hosted = options.voice === 'google';
  const priceMicros = hosted
    ? (provider.config as { usdMicrosPerMillionCharacters: number }).usdMicrosPerMillionCharacters
    : 0;
  const estimateMicros = Math.ceil((narrationCharacters * priceMicros) / 1_000_000);
  const budgetMicros = hosted
    ? Math.max(Math.round((options.budgetUsd ?? 1) * 1_000_000), estimateMicros)
    : 0;
  const policy: JsonObject = {
    mode: 'review',
    maxAttempts: 2,
    maxRepairs: 2,
    ...(hosted ? { localOnly: false, budgetUsdMicros: budgetMicros } : {}),
    ...(origins.size > 0
      ? { allowedOrigins: [...origins], mutationTargets: [...mutationTargets] }
      : {}),
  };

  // 2. Workspace, job.
  let counter = 0;
  const service = createActionService({
    projectDirectory: workspace,
    authority: {
      actorId: 'tutorialx_video_create',
      actions: ['*'],
      roles: ['researcher', 'writer-director', 'reviewer', 'repair'],
      principalRole: 'operator',
    },
  });
  const act = async (
    action: string,
    params: JsonObject,
    revision: number | null = null,
    key: string | null = null,
  ): Promise<JsonObject> => {
    const response = await service.execute({
      apiVersion: 1,
      requestId: `request_${createHash('sha256').update(`${action}${counter++}${Math.random()}`).digest('hex').slice(0, 24)}`,
      action,
      params,
      expectedRevision: revision,
      idempotencyKey: key ? idKey(`${workspace}:${key}`) : null,
    });
    if (response.status === 'error')
      throw new Error(
        `${action} failed: ${response.error.code} ${response.error.message} ${JSON.stringify(response.error.details).slice(0, 600)}`,
      );
    return ((response as { data?: JsonObject }).data ?? {}) as JsonObject;
  };

  const initialized = await stat(join(workspace, '.tutorialx', 'metadata.sqlite')).then(
    () => true,
    () => false,
  );
  if (!initialized) {
    log('Initializing workspace');
    await act('workspace.init', {
      policyCeiling: {
        ...(hosted ? { localOnly: false, budgetUsdMicros: budgetMicros } : {}),
        ...(origins.size > 0
          ? { allowedOrigins: [...origins], mutationTargets: [...mutationTargets] }
          : {}),
        maxRepairs: 2,
      },
    });
  } else
    log(
      'Using the existing workspace. Its policy ceiling was fixed at creation; hosted voices or browser capture fail with POLICY_DENIED if it does not allow them.',
    );

  if (script?.recipes) {
    const file = join(workspace, '.tutorialx', 'capture-recipes.json');
    const existing = await readFile(file, 'utf8').then(
      (text) => JSON.parse(text) as Record<string, unknown>,
      () => ({}),
    );
    await writeFile(file, JSON.stringify({ ...existing, ...script.recipes }, null, 2));
  }

  const aspect = options.aspect ?? 'landscape';
  const variants = (aspect === 'both' ? ['landscape', 'portrait'] : [aspect]).map(
    (name) => VARIANTS[name]!,
  );
  const mediaDirectory = join(workspace, 'materials');
  await mkdir(mediaDirectory, { recursive: true });

  const musicName = musicFile
    ? `music_${basename(musicFile).replaceAll(/[^A-Za-z0-9._-]+/g, '_')}`
    : null;
  const overrides: JsonObject = {
    variants,
    voice: { mode: 'synthesize', voiceId, pace: 1, tone: '', pronunciations: {} },
    captions: { mode: 'both', formats: ['srt', 'vtt'], language: options.language ?? 'en-US' },
    providers: { voice: provider as unknown as JsonObject },
    policy,
    ...(musicName
      ? {
          audio: {
            music: { enabled: true, assetId: stem(musicName), gainDb: -18 },
            effects: true,
            ducking: true,
          },
        }
      : {}),
  };
  const topic = options.topic;
  const created = await act(
    'job.create',
    {
      title: options.title ?? topic,
      topic,
      audience: options.audience ?? 'General viewers',
      overrides,
    },
    null,
    `create:${sha({ topic, overrides, narrationCharacters })}`,
  );
  const jobId = String(created.jobId);
  let revision = Number(created.revision);

  // 3. Sources and research.
  const attribution = {
    origin: 'tutorialx video create',
    license: null,
    requiredText: null,
    usage: 'permitted',
  };
  const register = async (name: string, input: JsonObject) => {
    const data = await act(
      'source.create',
      { jobId, source: { input, attribution } },
      revision,
      name,
    );
    revision = Number(data.revision);
    return data.source as JsonObject;
  };
  const brief = await register('brief', {
    kind: 'text',
    text: `${options.title ?? topic}\n\n${topic}`.slice(0, 20_000),
  });
  const evidences: JsonObject[] = [];
  const evidenceFor = new Map<string, string>();
  const makeEvidence = (id: string, source: JsonObject, claim: string, extract: string) => {
    evidences.push({
      schemaVersion: 1,
      id,
      createdAt: new Date().toISOString(),
      jobId,
      sourceId: String(source.id),
      sourceHash: String(source.contentHash),
      locator: { kind: 'whole' },
      claim: clip(claim, 900),
      extract: clip(extract, 4000),
      status: 'supplied',
      artifactIds: [],
      limitations: [],
    });
  };
  makeEvidence('evidence_brief', brief, topic, `${options.title ?? topic}: ${topic}`);
  for (const material of materials) {
    if (material.kind === 'text' && !used.includes(material)) continue;
    const target = join(mediaDirectory, material.name);
    await copyFile(material.path, target);
    const relative = join('materials', material.name);
    const isMusic = musicFile && material.path === musicFile;
    const source = await register(
      `material:${material.name}`,
      material.kind === 'image' || material.kind === 'audio'
        ? { kind: 'media', path: relative, copy: false }
        : { kind: 'file', path: relative, copy: false },
    );
    if (isMusic) continue;
    const id = `evidence_${stem(material.name)}`.slice(0, 120);
    const excerpt =
      material.kind === 'text'
        ? await readFile(material.path, 'utf8')
        : `Supplied ${material.kind}: ${material.name}`;
    makeEvidence(id, source, `Supplied material ${material.name}.`, excerpt);
    evidenceFor.set(material.name, id);
  }
  if (musicFile && !materials.some((material) => material.path === musicFile)) {
    const target = join(mediaDirectory, musicName!);
    await copyFile(musicFile, target);
    await register('music', { kind: 'media', path: join('materials', musicName!), copy: false });
  } else if (musicFile) {
    // Registered above under its materials name; rename the asset reference to match.
    const registered = materials.find((material) => material.path === musicFile)!;
    (overrides.audio as { music: { assetId: string } }).music.assetId = stem(registered.name);
  }

  const report = {
    schemaVersion: 1,
    id: 'report_brief',
    createdAt: new Date().toISOString(),
    jobId,
    basedOnRevision: revision,
    sourceIds: [...new Set(evidences.map((item) => String(item.sourceId)))],
    evidenceIds: evidences.map((item) => String(item.id)),
    summary: clip(`Supplied brief and ${evidences.length - 1} supplied material(s).`, 900),
    blockers: [],
  };
  revision = Number(
    (
      await act(
        'job.submit',
        { jobId, kind: 'research', report, evidence: evidences },
        revision,
        'research',
      )
    ).revision,
  );
  const context = (await act('job.context', { jobId, role: 'writer-director' })) as {
    effective?: JsonObject;
  };

  // 4. Plan, approval.
  const scenes: JsonObject[] = drafts.map((draft) => {
    if ('intent' in draft && 'estimatedDurationUs' in draft) return draft as unknown as JsonObject;
    const evidenceId = (draft.material && evidenceFor.get(draft.material)) || 'evidence_brief';
    return {
      id: draft.id,
      title: draft.title,
      narration: draft.narration,
      intent: draft.title,
      evidenceIds: [evidenceId],
      visual: draft.visual,
      estimatedDurationUs: (draft.seconds ?? 5) * 1_000_000,
      transition: draft.transition ?? 'fade',
      variantFraming: {},
    };
  });
  for (const item of captured.filter((entry) => entry.position === 'after-title'))
    scenes.splice(Math.min(1, scenes.length), 0, item.plan);
  for (const item of captured.filter((entry) => entry.position === 'end')) scenes.push(item.plan);
  const plan = {
    schemaVersion: 1,
    id: 'plan_draft',
    createdAt: new Date().toISOString(),
    jobId,
    revision: 1,
    basedOnJobRevision: revision,
    researchReportId: report.id,
    evidenceDigest: sha({ evidence: evidences }),
    effective: context.effective,
    scenes,
    costEstimate: {
      expectedUsdMicros: estimateMicros,
      upperBoundUsdMicros: hosted ? estimateMicros : 0,
      uncertainty: hosted ? ['Hosted speech is billed per character at the configured price.'] : [],
    },
    limitations: [
      options.planFile
        ? 'Scenes were authored outside TutorialX and passed with --plan.'
        : 'Scenes are a deterministic draft: narration comes from supplied text, sidecar files, or file names.',
    ],
  };
  revision = Number(
    (
      await act(
        'job.submit',
        { jobId, kind: 'plan', plan: plan as unknown as JsonObject },
        revision,
        'plan',
      )
    ).revision,
  );
  revision = Number(
    (
      await act(
        'plan.approve',
        { jobId, planRevision: 1, decision: 'approve' },
        revision,
        'approve',
      )
    ).revision,
  );
  log(`Plan approved: ${scenes.length} scene(s), ${narrationCharacters} narration characters.`);

  // 5. Produce, review, deliver.
  const workerOptions: WorkerOptions = {
    projectDirectory: workspace,
    log,
    ...options.worker,
  };
  const status = async () => (await act('job.inspect', { jobId })).status as JsonObject;
  const request = async (action: 'job.run' | 'job.export') => {
    await act(action, { jobId }, Number((await status()).revision), `${action}:${Date.now()}`);
  };
  const result = async (
    kind: VideoCreateResult['status'],
    message: string,
    reviewBriefs: string[] = [],
  ): Promise<VideoCreateResult> => {
    const { workspace: config } = await service.worker.open();
    const directory = await jobDirectory(workspace, config, jobId);
    const packages: VideoCreateResult['packages'] = [];
    if (kind === 'finished') {
      const pointer = JSON.parse(
        await readFile(join(directory, 'output', 'current.json'), 'utf8'),
      ) as {
        manifestIds: string[];
      };
      for (const variant of variants) {
        for (const id of pointer.manifestIds) {
          const folder = join(directory, 'output', String(variant.id), id);
          const files = await readdir(folder).catch(() => null);
          if (files)
            packages.push({
              variantId: String(variant.id),
              directory: folder,
              video: join(folder, 'video.mp4'),
              files,
            });
        }
      }
    }
    return {
      status: kind,
      jobId,
      workspace,
      jobDirectory: directory,
      packages,
      message,
      reviewBriefs,
    };
  };

  await request('job.run');
  for (let round = 0; round < 4; round++) {
    const ran = await runWorker(workerOptions, 'once');
    const outcome = ran.handled[0]?.outcome;
    const state = await status();
    log(
      `worker ${outcome ?? 'idle'}; lifecycle ${String(state.lifecycle)}/${String(state.waitReason)}`,
    );
    if (state.lifecycle === 'finished') return result('finished', 'Delivery package is ready.');
    if (outcome === 'failed' || state.lifecycle === 'failed')
      return result(
        'failed',
        `The worker failed. Inspect with: tutorialx job inspect ${jobId} --workspace ${workspace}`,
      );
    const { workspace: config } = await service.worker.open();
    const directory = await jobDirectory(workspace, config, jobId);
    const briefs = await readdir(join(directory, 'work', 'review', 'current')).catch(
      () => [] as string[],
    );
    const briefFiles = briefs.map((variant) =>
      join(directory, 'work', 'review', 'current', variant, 'brief.json'),
    );
    if (reviewerMode === 'external')
      return result(
        'review-needed',
        'Review pack is ready. Submit a fresh reviewer result with job.submit kind=review as a different actor, then run: tutorialx video finish --workspace <dir> --job <id>.',
        briefFiles,
      );
    log(`Running the built-in mechanical reviewer (${LOCAL_REVIEWER_ID})`);
    await runLocalReviewer({ projectDirectory: workspace, jobId });
    await request('job.export');
  }
  return result('waiting', 'The job is waiting for input; inspect it with tutorialx job inspect.');
}

/** Resumes after an external review: request export and let the worker deliver. */
export async function finishVideo(options: {
  workspace: string;
  jobId: string;
  log?: (line: string) => void;
}) {
  const workspace = resolve(options.workspace);
  const service = createActionService({
    projectDirectory: workspace,
    authority: {
      actorId: 'tutorialx_video_create',
      actions: ['*'],
      roles: ['researcher', 'writer-director', 'reviewer', 'repair'],
      principalRole: 'operator',
    },
  });
  const inspected = await service.execute({
    apiVersion: 1,
    requestId: `request_${createHash('sha256').update(String(Math.random())).digest('hex').slice(0, 24)}`,
    action: 'job.inspect',
    params: { jobId: options.jobId },
    expectedRevision: null,
    idempotencyKey: null,
  });
  if (inspected.status === 'error') throw new Error(inspected.error.message);
  const revision = Number(
    (inspected as unknown as { data: { status: { revision: number } } }).data.status.revision,
  );
  const exported = await service.execute({
    apiVersion: 1,
    requestId: `request_${createHash('sha256').update(String(Math.random())).digest('hex').slice(0, 24)}`,
    action: 'job.export',
    params: { jobId: options.jobId },
    expectedRevision: revision,
    idempotencyKey: idKey(`finish:${Date.now()}`),
  });
  if (exported.status === 'error') throw new Error(exported.error.message);
  return runWorker(
    { projectDirectory: workspace, ...(options.log ? { log: options.log } : {}) },
    'once',
  );
}
