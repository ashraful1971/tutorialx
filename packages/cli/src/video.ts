import { createHash } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { deriveCaptureScript, type MusicMood, renderMusicBed } from '@tutorialx/adapters';
import {
  canonicalJson,
  type JsonObject,
  type ProviderSelection,
  type WriterReport,
} from '@tutorialx/contracts';
import { detectLanguage, stemOf, type WriterInput } from '@tutorialx/core';
import { createActionService } from './actions.js';
import { autoAspect, generateMusicBed } from './autopilot.js';
import { jobDirectory } from './files.js';
import {
  chatterboxSelection,
  espeakSelection,
  googleSpeechSelection,
  kokoroSelection,
} from './providers.js';
import { repairPlanScenes } from './repair.js';
import { LOCAL_REVIEWER_ID, PLAN_REPAIRABLE_CODES, runLocalReviewer } from './reviewer.js';
import { writerToScenes } from './scenes.js';
import {
  isNamedVoice,
  NAMED_VOICES,
  type NamedVoiceId,
  namedVoicePath,
  voiceSampleAt,
} from './voices.js';
import { runWorker, type WorkerOptions } from './worker/engine.js';
import { type ResolvedWriter, resolveWriter, reviewScriptWithLlm, writeScript } from './writer.js';

export type VideoVoice = 'espeak-ng' | 'kokoro' | 'chatterbox' | 'google' | NamedVoiceId;

export interface VideoCreateOptions {
  workspace: string;
  topic: string;
  title?: string;
  audience?: string;
  /** Files or directories (images, text/markdown, other files) copied into the workspace. */
  materials: string[];
  /** Default: chatterbox when its model directory is configured (English only), else kokoro when its directory is configured, else espeak-ng. */
  voice?: VideoVoice;
  voiceId?: string;
  language?: string;
  kokoroModelDir?: string;
  /** Directory holding the ResembleAI/chatterbox files; also read from TUTORIALX_CHATTERBOX_MODEL_DIR. */
  chatterboxModelDir?: string;
  /** WAV of the voice Chatterbox should clone; also read from TUTORIALX_CHATTERBOX_VOICE_SAMPLE. */
  voiceSample?: string;
  /** USD allowed for hosted voices (Google). Default 1.00. */
  budgetUsd?: number;
  /** Agent-authored scenes (JSON array of scene plans) used instead of the deterministic draft. */
  planFile?: string;
  /** Scripted capture scenes, see docs/full-video.md. */
  captureScript?: string;
  /** Background music file (copied into the workspace, mixed under the narration). */
  music?: string;
  /** `auto` (default) picks portrait for short-form wording, else landscape. */
  aspect?: 'landscape' | 'portrait' | 'both' | 'auto';
  /** `local` runs the built-in mechanical reviewer; `external` stops when the review pack is ready. */
  reviewer?: 'local' | 'external';
  /** Plan writer: auto (default), offline, anthropic, claude-cli, or `command:<program> [args]`. */
  writer?: string;
  /** Inject a ready writer runner (tests, embedding). Wins over `writer`. */
  writerRunner?: ResolvedWriter;
  /** Run the optional LLM editorial review of the script (default: on when an LLM writer runs). */
  editorialReview?: boolean;
  /** Tone hint: friendly, professional, technical, energetic. Default: inferred from the audience. */
  tone?: string;
  /** Rough target length in seconds, used to pace the writer. */
  targetSeconds?: number;
  /** A page to explore read-only; its headings/links become capture scenes and evidence. */
  url?: string;
  /** Let the derived script click same-origin links and type into a search box (declares the page as a mutation target). */
  captureInteractions?: boolean;
  /** What the viewer should learn from `url`; steers which sections/links are captured. */
  goal?: string;
  /** Brand color (#rrggbb) and name for title cards. */
  brandColor?: string;
  brandName?: string;
  /** Mood for `music: 'auto'`; without it the plain ambient bed is used. */
  musicMood?: MusicMood;
  /** The full production crew (see docs/studio.md). Replaces the single writer. */
  studio?: StudioHooks;
  log?: (line: string) => void;
  worker?: Partial<WorkerOptions>;
}

/** What `createVideo` needs from the crew, before and after the footage exists. */
export interface StudioHooks {
  /** Evidence and material in, accepted production out; null stops before anything is produced. */
  prepare(context: {
    writerInput: WriterInput;
    assetPaths: Record<string, string>;
  }): Promise<StudioPlan | null>;
  /** Called once the job has an approved plan, so that a later run can resume or revise it. */
  started(jobId: string): Promise<void>;
  /** Judge the reviewed cut. Returns revised scenes, or null to deliver. */
  reviewCut(context: { jobDirectory: string; jobId: string }): Promise<{
    scenes: JsonObject[];
    note: string;
  } | null>;
}

export interface StudioPlan {
  writerInput: WriterInput;
  title: string;
  audience: string;
  aspect: 'landscape' | 'portrait' | 'both';
  /** The look's main colour, for captions and other marks outside the designed scenes. */
  accent: string;
  music: MusicMood | 'none';
  pronunciations: Record<string, string>;
  captureNarration: Record<string, string>;
  scenes(variantIds: string[], evidenceIds: ReadonlySet<string>): JsonObject[];
  report: WriterReport;
}

export interface VideoCreateResult {
  status: 'finished' | 'review-needed' | 'failed' | 'waiting';
  jobId: string;
  workspace: string;
  jobDirectory: string;
  packages: { variantId: string; directory: string; video: string; files: string[] }[];
  message: string;
  reviewBriefs: string[];
  /** Which writer produced the plan and how it was checked. */
  writer: WriterReport | null;
  /** Autonomous choices made for the user (voice, language, aspect, capture, music, repairs). */
  decisions: string[];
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
const clip = (text: string, length: number) =>
  text.length <= length ? text : `${text.slice(0, length - 1).trimEnd()}…`;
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

function captureScenes(
  script: CaptureScript,
  evidenceId: string,
  narration: Record<string, string> = {},
) {
  return script.scenes.map((scene) => ({
    position: scene.position ?? 'after-title',
    plan: {
      id: scene.id,
      title: scene.title ?? scene.id,
      narration: scene.narration || narration[scene.id] || '',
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

async function voiceSelection(
  options: VideoCreateOptions,
  voice: VideoVoice,
  language: string,
  kokoroModelDir: string | undefined,
  chatterboxModelDir: string | undefined,
): Promise<{
  provider: ProviderSelection;
  voiceId: string;
}> {
  if (voice === 'google')
    return {
      provider: googleSpeechSelection({ languages: [language] }),
      voiceId: options.voiceId ?? `${language}-Neural2-C`,
    };
  if (voice === 'chatterbox' || isNamedVoice(voice)) {
    if (!chatterboxModelDir)
      throw new Error(
        `The ${voice} voice needs --chatterbox-model-dir or TUTORIALX_CHATTERBOX_MODEL_DIR (see docs/local-speech.md).`,
      );
    if (language !== 'en-US')
      throw new Error(`The ${voice} voice is English only; the language is ${language}.`);
    if (isNamedVoice(voice)) {
      const { name, ...delivery } = NAMED_VOICES[voice];
      const path = namedVoicePath(voice);
      return {
        provider: chatterboxSelection({
          modelDir: resolve(chatterboxModelDir),
          ...delivery,
          voiceSample: await voiceSampleAt(
            path,
            `The ${name} voice needs its private recording at ${path}. It is not in the repository; copy it there or set TUTORIALX_VOICES_DIR (see docs/local-speech.md).`,
          ),
        }),
        voiceId: options.voiceId ?? 'cloned',
      };
    }
    const sample = options.voiceSample ?? process.env.TUTORIALX_CHATTERBOX_VOICE_SAMPLE;
    if (!sample)
      return {
        provider: chatterboxSelection({ modelDir: resolve(chatterboxModelDir) }),
        voiceId: options.voiceId ?? 'default',
      };
    return {
      provider: chatterboxSelection({
        modelDir: resolve(chatterboxModelDir),
        voiceSample: await voiceSampleAt(resolve(sample)),
      }),
      voiceId: options.voiceId ?? 'cloned',
    };
  }
  if (voice === 'kokoro') {
    if (!kokoroModelDir)
      throw new Error('The kokoro voice needs --kokoro-model-dir (see docs/local-speech.md).');
    return {
      provider: kokoroSelection({
        modelDir: resolve(kokoroModelDir),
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
  const decisions: string[] = [];
  let script: CaptureScript | null = options.captureScript
    ? (JSON.parse(await readFile(resolve(options.captureScript), 'utf8')) as CaptureScript)
    : null;
  let pages: { url: string; title: string; text: string }[] = [];
  if (!script && options.url) {
    log(`Exploring ${options.url} read-only to derive a capture script`);
    const derived = await deriveCaptureScript({
      url: options.url,
      ...(options.goal ? { goal: options.goal } : {}),
      ...(options.captureInteractions ? { interactions: true } : {}),
    });
    script = derived.script as unknown as CaptureScript;
    pages = derived.pages;
    decisions.push(...derived.notes);
  }
  const evidenceSources = used.filter((material) =>
    ['image', 'text', 'file'].includes(material.kind),
  );
  const textOf = new Map<string, string>();
  for (const material of evidenceSources)
    if (material.kind === 'text') textOf.set(material.name, await readFile(material.path, 'utf8'));

  const kokoroModelDir = options.kokoroModelDir ?? process.env.TUTORIALX_KOKORO_MODEL_DIR;
  const chatterboxModelDir =
    options.chatterboxModelDir ?? process.env.TUTORIALX_CHATTERBOX_MODEL_DIR;
  const language =
    options.language ??
    detectLanguage(`${options.topic} ${[...textOf.values()].join(' ').slice(0, 2000)}`);
  // Default order: Chatterbox (most expressive, English only), Kokoro, then the espeak-ng fallback.
  const voiceChoice: VideoVoice =
    options.voice ??
    (chatterboxModelDir && language === 'en-US'
      ? 'chatterbox'
      : kokoroModelDir
        ? 'kokoro'
        : 'espeak-ng');
  if (options.voiceSample && voiceChoice !== 'chatterbox')
    throw new Error(
      `--voice-sample needs the chatterbox voice (an English video and --chatterbox-model-dir); this video would use ${voiceChoice}.`,
    );
  // Resolved before any writing starts, so a missing model or recording fails at once.
  const { provider, voiceId } = await voiceSelection(
    options,
    voiceChoice,
    language,
    kokoroModelDir,
    chatterboxModelDir,
  );
  if (!options.voice) decisions.push(`Voice: ${voiceChoice} (default; pass --voice to change).`);
  if (!options.language)
    decisions.push(`Language: ${language} (detected from the topic/materials).`);
  // The research pack the writer may cite: brief, supplied materials, explored pages.
  let writerInput: WriterInput = {
    title: options.title ?? options.topic,
    topic: options.topic,
    audience: options.audience ?? 'General viewers',
    language,
    tone: options.tone ?? null,
    targetSeconds: options.targetSeconds ?? null,
    evidence: [
      {
        id: 'evidence_brief',
        claim: clip(options.topic, 300),
        extract: `${options.title ?? options.topic}: ${options.topic}`,
      },
    ],
    materials: [],
    capture: (script?.scenes ?? []).map((scene) => ({
      id: scene.id,
      title: scene.title ?? scene.id,
      narration: scene.narration ?? '',
      steps: scene.steps.map((step) => String(step.description ?? step.action ?? 'step')),
    })),
  };
  for (const material of evidenceSources) {
    const id = `evidence_${stem(material.name)}`.slice(0, 120);
    const text = textOf.get(material.name);
    const caption = sidecars.get(material.name) || undefined;
    writerInput.evidence.push({
      id,
      claim: `Supplied material ${material.name}.`,
      extract: clip(
        text ?? `Supplied ${material.kind}: ${material.name}${caption ? `. ${caption}` : ''}`,
        4000,
      ),
    });
    writerInput.materials.push({
      name: material.name,
      kind: material.kind as 'image' | 'text' | 'file',
      evidenceId: id,
      ...(text !== undefined ? { text } : {}),
      ...(caption ? { caption } : {}),
    });
  }
  for (const [index, page] of pages.entries())
    writerInput.evidence.push({
      id: `evidence_page_${index + 1}`,
      claim: clip(`Content of ${page.url}`, 300),
      extract: clip(`${page.title}. ${page.text}`, 4000),
    });

  let prepared: StudioPlan | null = null;
  if (options.studio) {
    prepared = await options.studio.prepare({
      writerInput,
      assetPaths: Object.fromEntries(
        evidenceSources
          .filter((material) => material.kind === 'image')
          .map((material) => [stemOf(material.name), material.path]),
      ),
    });
    if (!prepared)
      return {
        status: 'waiting',
        jobId: '',
        workspace,
        jobDirectory: '',
        packages: [],
        message: 'The plan is ready for your approval.',
        reviewBriefs: [],
        writer: null,
        decisions,
      };
    writerInput = prepared.writerInput;
  }
  const title = prepared?.title ?? options.title ?? options.topic;
  const audience = prepared?.audience ?? options.audience ?? 'General viewers';
  const aspect =
    prepared?.aspect ??
    (!options.aspect || options.aspect === 'auto' ? autoAspect(options.topic) : options.aspect);
  if (!prepared && (!options.aspect || options.aspect === 'auto'))
    decisions.push(`Aspect: ${aspect} (from the topic wording).`);
  const variants = (aspect === 'both' ? ['landscape', 'portrait'] : [aspect]).map((name) =>
    // Designed scenes are drawn for full HD.
    prepared
      ? {
          ...VARIANTS[name]!,
          width: name === 'portrait' ? 1080 : 1920,
          height: name === 'portrait' ? 1920 : 1080,
        }
      : VARIANTS[name]!,
  );
  const mood = prepared?.music ?? options.musicMood ?? null;
  const autoMusic = options.music === 'auto' && mood !== 'none';
  let musicFile: string | null = null;
  if (autoMusic && mood) {
    await mkdir(join(workspace, 'generated'), { recursive: true });
    musicFile = join(workspace, 'generated', `music_${mood}.wav`);
    await writeFile(musicFile, renderMusicBed(mood));
    decisions.push(`Music: composed a ${mood} bed for this video.`);
  } else if (autoMusic) {
    musicFile = await generateMusicBed(join(workspace, 'generated'));
    decisions.push('Music: synthesized a quiet ambient bed (--music auto).');
  } else if (options.music && options.music !== 'auto') musicFile = resolve(options.music);
  else if (mood !== 'none') musicFile = audio[0]?.path ?? null;

  let drafts: Draft[];
  let writerRun: Awaited<ReturnType<typeof writeScript>> | null = null;
  let writerReport: WriterReport | null = null;
  let captureNarration: Record<string, string> = {};
  let pronunciations: Record<string, string> = {};
  if (prepared) {
    writerReport = prepared.report;
    pronunciations = prepared.pronunciations;
    captureNarration = prepared.captureNarration;
    drafts = prepared.scenes(
      variants.map((variant) => String(variant.id)),
      new Set(writerInput.evidence.map((item) => item.id)),
    ) as unknown as Draft[];
  } else if (options.planFile) {
    const parsed = JSON.parse(await readFile(resolve(options.planFile), 'utf8')) as unknown;
    const list = Array.isArray(parsed) ? parsed : (parsed as { scenes?: unknown }).scenes;
    if (!Array.isArray(list)) throw new Error('--plan must be a JSON array of scene plans.');
    drafts = list as Draft[];
    writerReport = {
      schemaVersion: 1,
      writer: 'supplied-plan',
      runner: null,
      attempts: 0,
      fallbackReason: null,
      tone: 'supplied',
      thumbnailText: clip(options.title ?? options.topic, 60),
      sceneCount: drafts.length,
      spokenWords: drafts.reduce(
        (sum, scene) =>
          sum +
          String(scene.narration ?? '')
            .split(/\s+/)
            .filter(Boolean).length,
        0,
      ),
      estimatedSeconds: 0,
      checks: [],
      limitations: [
        'Scenes were authored outside TutorialX and passed with --plan; no writer ran.',
      ],
    };
  } else {
    const writer =
      options.writerRunner ??
      resolveWriter(options.writer, join(workspace, '.tutorialx-writer-state'));
    writerRun = await writeScript(writerInput, {
      writer,
      outputDirectory: workspace,
      log,
    });
    const reviewLlm =
      writer && writerRun.report.writer === 'llm' && (options.editorialReview ?? true);
    if (reviewLlm) {
      const reviewed = await reviewScriptWithLlm(writerInput, writerRun, {
        writer,
        outputDirectory: workspace,
        log,
      });
      writerRun = reviewed.run;
      if (reviewed.review) {
        decisions.push(
          `Editorial review (fresh-context LLM reviewer): ${reviewed.review.verdict}; ${reviewed.applied.length} rewrite(s) applied, ${reviewed.review.issues.length} issue(s) noted.`,
        );
        writerRun.report.checks.push('independent LLM editorial review of the script');
      }
    }
    writerReport = writerRun.report;
    pronunciations = writerRun.output.pronunciations;
    captureNarration = writerRun.output.captureNarration;
    drafts = writerToScenes(
      writerRun.output,
      writerInput,
      variants.map((variant) => String(variant.id)),
    ) as unknown as Draft[];
    decisions.push(
      `Writer: ${writerReport.writer}${writerReport.runner ? ` (${writerReport.runner})` : ''}, tone ${writerReport.tone}, about ${writerReport.estimatedSeconds}s of narration.`,
    );
    if (writerReport.fallbackReason) decisions.push(writerReport.fallbackReason);
  }
  const captured = script
    ? captureScenes(script, pages.length ? 'evidence_page_1' : 'evidence_brief', captureNarration)
    : [];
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

  const hosted = voiceChoice === 'google';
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
      idempotencyKey: key
        ? idKey(`${workspace}:${params.jobId ? `${String(params.jobId)}:` : ''}${key}`)
        : null,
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

  const mediaDirectory = join(workspace, 'materials');
  await mkdir(mediaDirectory, { recursive: true });

  const musicName = musicFile
    ? `music_${basename(musicFile).replaceAll(/[^A-Za-z0-9._-]+/g, '_')}`
    : null;
  const overrides: JsonObject = {
    variants,
    voice: { mode: 'synthesize', voiceId, pace: 1, tone: '', pronunciations },
    captions: {
      // Designed landscape frames stay clean and carry a subtitle track; phones get captions on screen.
      mode: prepared && aspect === 'landscape' ? 'sidecar' : 'both',
      formats: ['srt', 'vtt'],
      language,
    },
    providers: { voice: provider as unknown as JsonObject },
    policy,
    ...(options.brandColor || options.brandName || prepared
      ? {
          brand: {
            ...(options.brandName ? { name: options.brandName } : {}),
            ...(prepared || options.brandColor
              ? { primaryColor: prepared?.accent ?? options.brandColor! }
              : {}),
          },
        }
      : {}),
    ...(musicName
      ? {
          audio: {
            music: { enabled: true, assetId: stem(musicName), gainDb: -18 },
            effects: true,
            ducking: true,
          },
        }
      : prepared
        ? { audio: { music: { enabled: false }, effects: true, ducking: false } }
        : {}),
  };
  const topic = options.topic;
  const created = await act(
    'job.create',
    {
      title: title.slice(0, 200),
      topic,
      audience,
      overrides,
    },
    null,
    // A crew resumes a job by its recorded id, so each creation is a new job.
    `create:${sha({ topic, overrides, narrationCharacters })}${prepared ? `:${Date.now()}` : ''}`,
  );
  const jobId = String(created.jobId);
  let revision = Number(created.revision);
  await writeFile(
    join(workspace, '.tutorialx', 'writer-report.json'),
    JSON.stringify({ jobId, decisions, writer: writerReport }, null, 2),
  ).catch(() => undefined);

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
      writerInput.evidence.find((item) => item.id === id)?.extract ??
      `Supplied ${material.kind}: ${material.name}`;
    makeEvidence(id, source, `Supplied material ${material.name}.`, excerpt);
    evidenceFor.set(material.name, id);
  }
  for (const [index, page] of pages.entries()) {
    const source = await register(`page:${index + 1}`, {
      kind: 'text',
      text: `${page.title}\n${page.url}\n\n${page.text}`.slice(0, 20_000),
    });
    makeEvidence(
      `evidence_page_${index + 1}`,
      source,
      `Content of ${page.url}`,
      `${page.title}. ${page.text}`,
    );
  }
  // Researched facts that passed the fact check, each registered with its source.
  for (const item of writerInput.evidence.filter((entry) =>
    entry.id.startsWith('evidence_fact_'),
  )) {
    if (evidences.some((entry) => entry.id === item.id)) continue;
    const source = await register(`research:${item.id}`, {
      kind: 'text',
      text: item.extract.slice(0, 20_000),
    });
    makeEvidence(item.id, source, item.claim, item.extract);
  }
  // The plan's digest covers the evidence in this order.
  evidences.sort((a, b) => String(a.id).localeCompare(String(b.id)));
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
      `Plan writer: ${writerReport!.writer}${writerReport!.runner ? ` (${writerReport!.runner})` : ''}${writerReport!.fallbackReason ? `; ${writerReport!.fallbackReason}`.slice(0, 700) : ''}.`,
      ...writerReport!.limitations.map((line) => line.slice(0, 1900)),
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
  await options.studio?.started(jobId);
  return produceJob({
    workspace,
    jobId,
    service,
    act,
    variantIds: variants.map((variant) => String(variant.id)),
    reviewerMode,
    log,
    plan: plan as unknown as ProducedPlan,
    decisions,
    writer: writerReport,
    ...(options.worker ? { worker: options.worker } : {}),
    ...(options.studio ? { studio: options.studio } : {}),
  });
}

type Act = (
  action: string,
  params: JsonObject,
  revision?: number | null,
  key?: string | null,
) => Promise<JsonObject>;

export interface ProducedPlan extends JsonObject {
  revision: number;
  scenes: JsonObject[];
  limitations: string[];
}

export interface ProduceJobOptions {
  workspace: string;
  jobId: string;
  service: ReturnType<typeof createActionService>;
  act: Act;
  variantIds: string[];
  reviewerMode: 'local' | 'external';
  log: (line: string) => void;
  /** The latest approved plan. */
  plan: ProducedPlan;
  /** Start from changed scenes instead of the approved ones. */
  change?: { scenes: JsonObject[]; note: string };
  decisions: string[];
  writer: WriterReport | null;
  worker?: Partial<WorkerOptions>;
  studio?: Pick<StudioHooks, 'reviewCut'>;
}

/** Produce, review, repair and deliver a job whose plan is approved. */
export async function produceJob(options: ProduceJobOptions): Promise<VideoCreateResult> {
  const { workspace, jobId, service, act, reviewerMode, log, plan, decisions } = options;
  let currentScenes = plan.scenes;
  let planRevision = plan.revision;
  let repairRounds = 0;
  const reviseWith = async (next: JsonObject[], note: string) => {
    planRevision += 1;
    const latest = Number(((await act('job.inspect', { jobId })).status as JsonObject).revision);
    const revised = {
      ...plan,
      id: `plan_repair_${planRevision}`,
      createdAt: new Date().toISOString(),
      revision: planRevision,
      basedOnJobRevision: latest,
      scenes: next,
      limitations: [...plan.limitations, note.slice(0, 1900)],
    };
    let current = latest;
    current = Number(
      (
        await act(
          'job.submit',
          { jobId, kind: 'plan', plan: revised as unknown as JsonObject },
          current,
          `plan:${planRevision}`,
        )
      ).revision,
    );
    await act(
      'plan.approve',
      { jobId, planRevision, decision: 'approve' },
      current,
      `approve:${planRevision}`,
    );
    currentScenes = next;
  };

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
      for (const variantId of options.variantIds) {
        for (const id of pointer.manifestIds) {
          const folder = join(directory, 'output', variantId, id);
          const files = await readdir(folder).catch(() => null);
          if (files)
            packages.push({
              variantId,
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
      writer: options.writer,
      decisions,
    };
  };

  if (options.change) await reviseWith(options.change.scenes, options.change.note);
  await request('job.run');
  for (let round = 0; round < 10; round++) {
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
    const outcomes = await runLocalReviewer({ projectDirectory: workspace, jobId });
    const fixable = outcomes
      .filter((outcome) => outcome.outcome === 'fail')
      .flatMap((outcome) => outcome.findings)
      .filter((finding) => (PLAN_REPAIRABLE_CODES as readonly string[]).includes(finding.code));
    if (fixable.length > 0 && repairRounds < 2) {
      const fix = repairPlanScenes(currentScenes, fixable);
      if (fix.changes.length > 0) {
        repairRounds += 1;
        const note = `Repair round ${repairRounds} (plan revision ${planRevision + 1}): ${fix.changes.join(' ')}`;
        log(note);
        decisions.push(note);
        await reviseWith(fix.scenes, note);
        await request('job.run');
        continue;
      }
    }
    if (outcomes.every((item) => item.outcome === 'pass') && options.studio) {
      const verdict = await options.studio.reviewCut({ jobDirectory: directory, jobId });
      if (verdict) {
        log(verdict.note);
        decisions.push(verdict.note);
        await reviseWith(verdict.scenes, verdict.note);
        await request('job.run');
        continue;
      }
    }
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
