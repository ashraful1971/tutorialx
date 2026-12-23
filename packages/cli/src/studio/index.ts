import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  createAnthropicModelClient,
  createClaudeCliModelClient,
  findChromium,
  type ModelClient,
} from '@tutorialx/adapters';
import {
  type FinalReview,
  type JsonObject,
  type PublishingKit,
  publishingKitSchema,
  type RevisionOrder,
  type WriterReport,
} from '@tutorialx/contracts';
import { speechSeconds, type WriterInput, wordCount } from '@tutorialx/core';
import { createActionService } from '../actions.js';
import {
  createVideo,
  type ProducedPlan,
  produceJob,
  type StudioHooks,
  type VideoCreateOptions,
  type VideoCreateResult,
} from '../video.js';
import { Crew } from './crew.js';
import { reviewFinalCut } from './final-review.js';
import { readLedger, writeOverview } from './overview.js';
import {
  designScenes,
  directVisuals,
  imageAssets,
  type OwnerRequest,
  type Production,
  planScenes,
  produceBrief,
  research,
  type StudioVariant,
  writeScreenplay,
} from './preproduction.js';
import { applyRevision, planRevision } from './revision.js';

/*
 * The studio: one request in, one finished video out. State lives in `<workspace>/studio`, so a run
 * that stops for any reason continues where it was, and the owner can change a finished video.
 */

type SavedRequest = Omit<
  VideoCreateOptions,
  'studio' | 'log' | 'worker' | 'writerRunner' | 'writer' | 'planFile' | 'workspace'
> & { houseStyle?: string };

interface StudioState {
  schemaVersion: 1;
  request: SavedRequest;
  production: Production | null;
  assetPaths: Record<string, string>;
  jobId: string | null;
  music: Production['brief']['musicMood'] | 'none' | null;
  finalReviews: FinalReview[];
  /** Automatic revisions already spent on the current version. */
  cutRevisions: number;
  feedback: { at: string; notes: string; understood: string }[];
  kit: PublishingKit | null;
}

export interface MakeVideoOptions extends SavedRequest {
  workspace: string;
  /** Stop with a storyboard before anything is recorded or rendered. */
  checkpoint?: boolean;
  /** `auto` (API key, else the signed-in claude CLI), `anthropic`, or `claude-cli`. */
  crew?: string;
  /** Injected model (tests, embedding). Wins over `crew`. */
  model?: ModelClient;
  /** Stop when the model use of this run is known to have reached this. */
  crewBudgetUsd?: number;
  log?: (line: string) => void;
  worker?: VideoCreateOptions['worker'];
}

export interface MakeVideoResult extends VideoCreateResult {
  /** The page to read first. */
  overview: string;
  /** Finished files gathered in one folder; empty until the video is finished. */
  deliverables: string[];
  spentUsd: number;
  understood?: string;
}

/** Automatic rounds after the final review; the owner's own revisions are not limited. */
const MAX_CUT_REVISIONS = 1;

export function resolveCrewModel(choice = 'auto'): ModelClient {
  if (choice === 'anthropic' || choice === 'auto') {
    const client = createAnthropicModelClient();
    if (client) return client;
    if (choice === 'anthropic')
      throw new Error('--crew anthropic needs the ANTHROPIC_API_KEY environment variable.');
  }
  if (choice === 'claude-cli' || choice === 'auto') {
    const command = process.env.TUTORIALX_CLAUDE_COMMAND ?? 'claude';
    if (spawnSync(command, ['--version'], { stdio: 'ignore' }).status === 0)
      return createClaudeCliModelClient({ command });
    throw new Error(
      'The production crew needs a model: sign in to the claude command, or set ANTHROPIC_API_KEY.',
    );
  }
  throw new Error('--crew must be auto, anthropic, or claude-cli.');
}

/** Everything production will need, checked before the first model call is paid for. */
export function checkStudioTools(): void {
  const missing: string[] = [];
  for (const tool of ['ffmpeg', 'ffprobe'])
    if (spawnSync(tool, ['-version'], { stdio: 'ignore' }).status !== 0)
      missing.push(`${tool} is not installed.`);
  const browser = findChromium();
  // Read by the previews, screen recording and the renderer alike.
  if (browser && !browser.configured) process.env.TUTORIALX_CHROMIUM = browser.path;
  if (!browser)
    missing.push(
      'No Chromium was found: run "npx playwright install chromium" or set TUTORIALX_CHROMIUM.',
    );
  if (missing.length) throw new Error(`Not ready to produce: ${missing.join(' ')}`);
}

const studioDirectory = (workspace: string) => join(resolve(workspace), 'studio');
const statePath = (workspace: string) => join(studioDirectory(workspace), 'state.json');

export async function readStudioState(workspace: string): Promise<StudioState | null> {
  const text = await readFile(statePath(workspace), 'utf8').catch(() => null);
  return text === null ? null : (JSON.parse(text) as StudioState);
}

async function saveState(workspace: string, state: StudioState): Promise<void> {
  await mkdir(studioDirectory(workspace), { recursive: true });
  const temporary = `${statePath(workspace)}.tmp`;
  await writeFile(temporary, JSON.stringify(state, null, 1));
  await rename(temporary, statePath(workspace));
}

interface Runtime extends Pick<MakeVideoOptions, 'crew' | 'model' | 'crewBudgetUsd' | 'worker'> {
  workspace: string;
  log: (line: string) => void;
}

interface Session {
  runtime: Runtime;
  state: StudioState;
  crew: Crew;
}

async function open(runtime: Runtime, state: StudioState): Promise<Session> {
  checkStudioTools();
  const directory = studioDirectory(runtime.workspace);
  await mkdir(directory, { recursive: true });
  const crew = new Crew(
    runtime.model ?? resolveCrewModel(runtime.crew),
    directory,
    runtime.log,
    runtime.crewBudgetUsd ?? null,
  );
  return { runtime, state, crew };
}

const variantsFor = (state: StudioState): StudioVariant[] => {
  const aspect =
    state.request.aspect === 'both' ? 'both' : (state.production?.brief.aspect ?? 'landscape');
  const all: StudioVariant[] = [
    { id: 'landscape', width: 1920, height: 1080 },
    { id: 'portrait', width: 1080, height: 1920 },
  ];
  return aspect === 'both' ? all : all.filter((variant) => variant.id === aspect);
};

const ownerRequest = (state: StudioState, language: string): OwnerRequest => {
  const { topic, title, audience, tone, aspect, targetSeconds, brandColor, brandName, houseStyle } =
    state.request;
  return {
    topic,
    language,
    ...(title ? { title } : {}),
    ...(audience ? { audience } : {}),
    ...(tone ? { tone } : {}),
    ...(aspect && aspect !== 'auto' ? { aspect } : {}),
    ...(targetSeconds ? { targetSeconds } : {}),
    ...(brandColor ? { brandColor } : {}),
    ...(brandName ? { brandName } : {}),
    ...(houseStyle ? { houseStyle } : {}),
  };
};

async function preproduce(session: Session, input: WriterInput): Promise<Production> {
  const { crew, state } = session;
  const notes: string[] = [];
  const request = ownerRequest(state, input.language);
  const brief = await produceBrief(crew, request, input);
  const found = await research(crew, brief, notes);
  const writerInput: WriterInput = {
    ...input,
    title: brief.title,
    audience: brief.audience,
    tone: brief.tone,
    targetSeconds: brief.targetSeconds,
    evidence: [
      ...input.evidence,
      ...(found?.facts ?? []).map((fact, index) => ({
        id: `evidence_fact_${index + 1}`,
        claim: fact.claim,
        extract: `"${fact.quote}" (${fact.publisher}, ${fact.url}). ${fact.claim}`,
      })),
    ],
  };
  const script = await writeScreenplay(crew, brief, writerInput);
  const base = { ...state, production: { brief } as Production };
  const variants = variantsFor(base);
  const treatment = await directVisuals(
    crew,
    request,
    brief,
    script,
    imageAssets(writerInput),
    variants,
  );
  const designs = await designScenes(
    {
      crew,
      brief,
      script,
      treatment,
      variants,
      assetPaths: state.assetPaths,
      language: input.language,
    },
    script.scenes.map((scene) => ({ sceneId: scene.id, note: null })),
    {},
    notes,
  );
  return {
    version: 1,
    brief,
    research: found,
    writerInput,
    script,
    treatment,
    designs,
    notes,
  };
}

const reportFor = (production: Production, crew: Crew): WriterReport => {
  const { script, brief } = production;
  return {
    schemaVersion: 1,
    writer: 'llm',
    runner: crew.model.label,
    attempts: 1,
    fallbackReason: null,
    tone: brief.tone.slice(0, 100),
    thumbnailText: script.thumbnailText,
    sceneCount: script.scenes.length,
    spokenWords: script.scenes.reduce((sum, scene) => sum + wordCount(scene.narration), 0),
    estimatedSeconds: Math.round(
      script.scenes.reduce((sum, scene) => sum + speechSeconds(scene.narration, 2.6), 0),
    ),
    checks: [
      'every scene cites evidence; spoken and shown numbers appear in the cited evidence',
      ...(production.research ? ['researched facts checked against their sources'] : []),
      'independent script edit',
      'browser layout checks of every designed scene',
      'independent art review of every designed scene',
    ],
    limitations: [
      'Written and designed by language models. The checks catch invented numbers, unsupported sources and layout faults, not every weak claim or taste problem.',
      ...production.notes.slice(0, 15).map((note) => note.slice(0, 590)),
    ],
  };
};

const evidenceIds = (production: Production) =>
  new Set(production.writerInput.evidence.map((item) => item.id));

function hooksFor(session: Session, checkpoint: boolean): StudioHooks {
  const { state, crew, runtime } = session;
  return {
    async prepare({ writerInput, assetPaths }) {
      if (!state.production) {
        state.assetPaths = assetPaths;
        state.production = await preproduce(session, writerInput);
        await saveState(runtime.workspace, state);
      }
      await overview(session, null);
      if (checkpoint) return null;
      const production = state.production;
      return {
        writerInput: production.writerInput,
        title: production.brief.title,
        audience: production.brief.audience,
        aspect: state.request.aspect === 'both' ? 'both' : production.brief.aspect,
        accent: production.treatment.palette.accent,
        music: state.music ?? production.brief.musicMood,
        pronunciations: production.script.pronunciations,
        captureNarration: production.script.captureNarration,
        scenes: (variantIds, valid) => planScenes(production, variantIds, valid),
        report: reportFor(production, crew),
      };
    },
    async started(jobId) {
      state.jobId = jobId;
      await saveState(runtime.workspace, state);
    },
    reviewCut: (context) => reviewCut(session, context.jobDirectory),
  };
}

const STILL_OPEN = 'Still open after the final review';

async function reviewCut(session: Session, jobDirectory: string) {
  const { crew, state, runtime } = session;
  const production = state.production!;
  const earlier = state.cutRevisions > 0 ? (state.finalReviews.at(-1) ?? null) : null;
  const review = await reviewFinalCut(crew, production, jobDirectory, earlier);
  state.finalReviews.push(review);
  // This verdict replaces what an earlier one left open.
  production.notes = production.notes.filter((note) => !note.startsWith(STILL_OPEN));
  await crew.handOff('5-final-review', review);
  const blocking = review.notes.filter((note) => note.severity === 'must-fix');
  runtime.log(
    `Final reviewer: ${review.verdict} (hook ${review.scores.hook}, clarity ${review.scores.clarity}, visuals ${review.scores.visuals}, pacing ${review.scores.pacing}, brief ${review.scores.brief} of 5)`,
  );
  if (blocking.length === 0 || state.cutRevisions >= MAX_CUT_REVISIONS) {
    for (const note of blocking)
      production.notes.push(`${STILL_OPEN}, ${note.sceneId}: ${note.problem}`);
    await saveState(runtime.workspace, state);
    return null;
  }
  // Picture-only notes are already an order; spoken changes need the supervisor's wording.
  const order: RevisionOrder = blocking.some((note) => note.area === 'narration')
    ? await planRevision(
        crew,
        production,
        blocking
          .map((note) => `${note.sceneId} (${note.area}): ${note.problem} Fix: ${note.fix}`)
          .join('\n'),
        'final reviewer',
      )
    : {
        understood: 'Fix the pictures the final reviewer turned down.',
        scenes: [...new Set(blocking.map((note) => note.sceneId))].map((sceneId) => ({
          sceneId,
          narration: null,
          visualNote: blocking
            .filter((note) => note.sceneId === sceneId)
            .map((note) => `${note.problem} ${note.fix}`)
            .join(' ')
            .slice(0, 900),
          remove: false,
        })),
        add: [],
        lookNote: null,
        music: null,
        cannotDo: [],
      };
  const applied = await applyRevision(
    crew,
    ownerRequest(state, production.writerInput.language),
    production,
    order,
    variantsFor(state),
    state.assetPaths,
  );
  const scenes = mergeScenes(await currentPlanScenes(session), applied.production, state);
  state.production = applied.production;
  state.cutRevisions += 1;
  await saveState(runtime.workspace, state);
  return {
    scenes,
    note: `Final review sent ${applied.changed.length} scene(s) back: ${applied.changed.join(', ')}.`,
  };
}

/** Put the new designs in place while recorded screen scenes stay where they were. */
export function mergeScenes(
  current: readonly JsonObject[],
  production: Production,
  state: Pick<StudioState, 'request' | 'production'>,
): JsonObject[] {
  const variantIds = variantsFor(state as StudioState).map((variant) => variant.id);
  const next = planScenes(production, variantIds, evidenceIds(production));
  for (const [index, scene] of current.entries()) {
    if ((scene.visual as { kind: string }).kind !== 'browser') continue;
    const before = current
      .slice(0, index)
      .reverse()
      .find((item) => next.some((candidate) => candidate.id === item.id));
    const at = before ? next.findIndex((candidate) => candidate.id === before.id) + 1 : 0;
    next.splice(at, 0, scene);
  }
  return next;
}

async function latestPlan(workspace: string, jobId: string): Promise<ProducedPlan> {
  const service = serviceFor(workspace);
  const { persistence } = await service.worker.open();
  try {
    const plan = (await persistence.repository.plans(jobId)).at(-1);
    if (!plan) throw new Error('The job has no plan.');
    return plan as unknown as ProducedPlan;
  } finally {
    await persistence.repository.close();
  }
}

const currentPlanScenes = async (session: Session) =>
  (await latestPlan(session.runtime.workspace, session.state.jobId!)).scenes;

const serviceFor = (workspace: string) =>
  createActionService({
    projectDirectory: workspace,
    authority: {
      actorId: 'tutorialx_video_create',
      actions: ['*'],
      roles: ['researcher', 'writer-director', 'reviewer', 'repair'],
      principalRole: 'operator',
    },
  });

/** Continue or change a job that already has an approved plan. */
async function continueJob(
  session: Session,
  change?: { scenes: JsonObject[]; note: string },
): Promise<VideoCreateResult> {
  const { runtime, state, crew } = session;
  const service = serviceFor(runtime.workspace);
  let counter = 0;
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  const stamp = Date.now();
  return produceJob({
    workspace: runtime.workspace,
    jobId: state.jobId!,
    service,
    act: async (action, params, revision = null, key = null) => {
      const response = await service.execute({
        apiVersion: 1,
        requestId: `request_${digest(`${action}:${stamp}:${counter++}`).slice(0, 24)}`,
        action,
        params,
        expectedRevision: revision,
        idempotencyKey: key ? digest(`studio:${state.jobId}:${stamp}:${key}`) : null,
      });
      if (response.status === 'error')
        throw new Error(
          `${action} failed: ${response.error.code} ${response.error.message} ${JSON.stringify(response.error.details).slice(0, 600)}`,
        );
      return ((response as { data?: JsonObject }).data ?? {}) as JsonObject;
    },
    variantIds: variantsFor(state).map((variant) => variant.id),
    reviewerMode: 'local',
    log: runtime.log,
    plan: await latestPlan(runtime.workspace, state.jobId!),
    ...(change ? { change } : {}),
    decisions: [],
    writer: reportFor(state.production!, crew),
    ...(runtime.worker ? { worker: runtime.worker } : {}),
    studio: { reviewCut: (context) => reviewCut(session, context.jobDirectory) },
  });
}

async function overview(session: Session, video: string | null): Promise<string> {
  const { crew, state, runtime } = session;
  return writeOverview({
    directory: crew.directory,
    production: state.production!,
    ledger: await readLedger(crew.directory),
    finalReviews: state.finalReviews,
    kit: state.kit,
    video,
    workspace: runtime.workspace,
  });
}

async function publishingKit(session: Session): Promise<PublishingKit> {
  const { crew, state } = session;
  const { brief, script } = state.production!;
  return crew.assign({
    role: 'publicist',
    about: 'title, description, hashtags',
    schema: publishingKitSchema,
    user: `VIDEO: ${JSON.stringify({ title: brief.title, format: brief.format, audience: brief.audience, coreMessage: brief.coreMessage })}\nLANGUAGE: ${state.production!.writerInput.language}\nSCRIPT:\n${script.scenes.map((scene) => scene.narration).join('\n')}`,
  });
}

/** Gather what the owner needs in one place and explain it on one page. */
async function deliver(session: Session, result: VideoCreateResult): Promise<MakeVideoResult> {
  const { runtime, state, crew } = session;
  const deliverables: string[] = [];
  let page: string | null = null;
  if (result.status === 'finished') {
    state.kit = await publishingKit(session);
    const final = join(runtime.workspace, 'final');
    await mkdir(final, { recursive: true });
    const suffix = (variantId: string) => (result.packages.length > 1 ? `-${variantId}` : '');
    for (const item of result.packages)
      for (const file of ['video.mp4', 'thumbnail.jpg', 'subtitles.srt', 'subtitles.vtt'])
        if (item.files.includes(file)) {
          const target = join(final, file.replace('.', `${suffix(item.variantId)}.`));
          await copyFile(join(item.directory, file), target);
          deliverables.push(target);
        }
    const text = join(final, 'publish.md');
    await writeFile(
      text,
      `# ${state.production!.brief.title}\n\nTitle options:\n${state.kit.titles.map((title) => `- ${title}`).join('\n')}\n\n${state.kit.description}\n\n${state.kit.hashtags.join(' ')}\n${state.production!.research?.facts.length ? `\nSources:\n${[...new Set(state.production!.research.facts.map((fact) => `- ${fact.publisher}: ${fact.url}`))].join('\n')}\n` : ''}`,
    );
    deliverables.push(text);
    await saveState(runtime.workspace, state);
    page = await overview(
      session,
      `../final/${`video${suffix(result.packages[0]?.variantId ?? '')}.mp4`}`,
    );
  }
  return {
    ...result,
    overview: page ?? join(crew.directory, 'overview.html'),
    deliverables,
    spentUsd: crew.spentUsd,
  };
}

const runtimeOf = (options: Omit<Runtime, 'log'> & { log?: Runtime['log'] }): Runtime => ({
  workspace: resolve(options.workspace),
  log: options.log ?? (() => undefined),
  ...(options.crew ? { crew: options.crew } : {}),
  ...(options.model ? { model: options.model } : {}),
  ...(options.crewBudgetUsd !== undefined ? { crewBudgetUsd: options.crewBudgetUsd } : {}),
  ...(options.worker ? { worker: options.worker } : {}),
});

async function produce(session: Session, checkpoint: boolean): Promise<MakeVideoResult> {
  const { state, runtime } = session;
  const result = state.jobId
    ? await continueJob(session)
    : await createVideo({
        music: 'auto',
        ...state.request,
        workspace: runtime.workspace,
        log: runtime.log,
        ...(runtime.worker ? { worker: runtime.worker } : {}),
        studio: hooksFor(session, checkpoint),
      });
  const robotic =
    'The narration uses the basic built-in voice, which sounds robotic. Set up Chatterbox for a natural one (docs/local-speech.md).';
  if (
    result.decisions.some((line) => line.startsWith('Voice: espeak-ng')) &&
    state.production &&
    !state.production.notes.includes(robotic)
  ) {
    runtime.log(robotic);
    state.production.notes.push(robotic);
    await saveState(runtime.workspace, state);
  }
  return deliver(session, result);
}

/** Make a video from a request, or continue one that was interrupted. */
export async function makeVideo(options: MakeVideoOptions): Promise<MakeVideoResult> {
  const { workspace, checkpoint, crew, model, crewBudgetUsd, log, worker, ...request } = options;
  const existing = await readStudioState(workspace);
  if (existing && existing.request.topic !== request.topic)
    throw new Error(
      'This workspace already holds a different video. Use another --workspace, or "video revise" to change this one.',
    );
  const state: StudioState = existing ?? {
    schemaVersion: 1,
    request,
    production: null,
    assetPaths: {},
    jobId: null,
    music: null,
    finalReviews: [],
    cutRevisions: 0,
    feedback: [],
    kit: null,
  };
  const session = await open(
    runtimeOf({
      workspace,
      ...(crew ? { crew } : {}),
      ...(model ? { model } : {}),
      ...(crewBudgetUsd !== undefined ? { crewBudgetUsd } : {}),
      ...(log ? { log } : {}),
      ...(worker ? { worker } : {}),
    }),
    state,
  );
  await saveState(session.runtime.workspace, state);
  return produce(session, checkpoint ?? false);
}

export type ChangeVideoOptions = Pick<
  MakeVideoOptions,
  'workspace' | 'crew' | 'model' | 'crewBudgetUsd' | 'log' | 'worker'
> & { feedback?: string };

async function existingSession(options: ChangeVideoOptions): Promise<Session> {
  const state = await readStudioState(options.workspace);
  if (!state?.production)
    throw new Error('No planned video here. Start with: tutorialx video make --topic "...".');
  return open(runtimeOf(options), state);
}

/** Apply the owner's notes to the hand-offs. Returns the plan change for an existing job. */
async function change(session: Session, notes: string) {
  const { crew, state, runtime } = session;
  const production = state.production!;
  const order = await planRevision(crew, production, notes, 'owner');
  runtime.log(order.understood);
  for (const item of order.cannotDo) runtime.log(`Not possible by revision: ${item}`);
  const applied = await applyRevision(
    crew,
    ownerRequest(state, production.writerInput.language),
    production,
    order,
    variantsFor(state),
    state.assetPaths,
  );
  const scenes = state.jobId
    ? mergeScenes(await currentPlanScenes(session), applied.production, state)
    : null;
  state.production = applied.production;
  state.cutRevisions = 0;
  state.feedback.push({ at: new Date().toISOString(), notes, understood: order.understood });
  if (order.music) {
    // The music bed belongs to the job's settings, so new music means a new job.
    state.music = order.music;
    state.jobId = null;
  }
  await saveState(runtime.workspace, state);
  return { order, scenes };
}

/** The owner accepts the storyboard, optionally with changes, and production starts. */
export async function approveVideo(options: ChangeVideoOptions): Promise<MakeVideoResult> {
  const session = await existingSession(options);
  if (options.feedback) await change(session, options.feedback);
  return produce(session, false);
}

/** The owner comments on the video in plain words; only what the comment touches is redone. */
export async function reviseVideo(
  options: ChangeVideoOptions & { feedback: string; checkpoint?: boolean },
): Promise<MakeVideoResult> {
  const session = await existingSession(options);
  const { order, scenes } = await change(session, options.feedback);
  const result =
    session.state.jobId && scenes
      ? await deliver(
          session,
          await continueJob(session, { scenes, note: `Owner: ${options.feedback}` }),
        )
      : await produce(session, options.checkpoint ?? false);
  return { ...result, understood: order.understood };
}
