import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { contactSheet, FONT_LIBRARY, previewScenes, type ScenePreview } from '@tutorialx/adapters';
import {
  factCheckSchema,
  type JsonObject,
  type ProductionBrief,
  productionBriefSchema,
  type ResearchFindings,
  readHandOff,
  researchFindingsSchema,
  type SceneCues,
  sceneCuesSchema,
  scriptReviewSchema,
  type VisualTreatment,
  visualReviewSchema,
  visualTreatmentSchema,
  type WriterOutput,
  writerOutputSchema,
} from '@tutorialx/contracts';
import {
  compileMotionScene,
  cueInNarration,
  estimatedWords,
  MOTION_PROVIDER_ID,
  MOTION_TEMPLATE_ID,
  motionClock,
  speechSeconds,
  stemOf,
  validateWriterOutput,
  type WriterInput,
  writerPromptInput,
} from '@tutorialx/core';
import { type Crew, pooled } from './crew.js';

/*
 * Pre-production, in the order a team works:
 *   producer -> researcher -> fact checker -> scriptwriter <-> script editor -> visual director
 *   -> motion designers (in parallel) <-> layout checks <-> art critic
 * Each step starts only from accepted hand-offs, and every loop is bounded.
 */

export interface StudioVariant {
  id: string;
  width: number;
  height: number;
}

export interface SceneDesign {
  layouts: Record<string, { html: string; css: string }>;
  cues: SceneCues;
  /** The critic's last score, or null when the scene was not judged. */
  score: number | null;
}

export interface Production {
  version: number;
  brief: ProductionBrief;
  research: ResearchFindings | null;
  writerInput: WriterInput;
  script: WriterOutput;
  treatment: VisualTreatment;
  designs: Record<string, SceneDesign>;
  /** Anything the owner should know: dropped facts, scenes that stayed below the bar. */
  notes: string[];
}

export interface OwnerRequest {
  topic: string;
  title?: string;
  audience?: string;
  tone?: string;
  aspect?: 'landscape' | 'portrait' | 'both';
  targetSeconds?: number;
  language: string;
  brandColor?: string;
  brandName?: string;
  /** Standing house rules of this owner or channel. */
  houseStyle?: string;
}

export async function produceBrief(
  crew: Crew,
  request: OwnerRequest,
  input: WriterInput,
): Promise<ProductionBrief> {
  const fixed = Object.fromEntries(
    Object.entries({
      title: request.title,
      audience: request.audience,
      tone: request.tone,
      aspect: request.aspect === 'both' ? undefined : request.aspect,
      targetSeconds: request.targetSeconds,
    }).filter(([, value]) => value !== undefined),
  );
  const brief = await crew.assign({
    role: 'producer',
    about: 'production brief',
    schema: productionBriefSchema,
    user: [
      `OWNER'S REQUEST:\n${request.topic}`,
      `FIXED BY THE OWNER (copy exactly): ${JSON.stringify(fixed)}`,
      `LANGUAGE OF THE VIDEO: ${request.language}`,
      request.houseStyle ? `HOUSE STYLE (always applies):\n${request.houseStyle}` : '',
      `SUPPLIED MATERIAL (${input.materials.length} file(s), ${input.capture.length} screen recording(s)):\n${JSON.stringify(writerPromptInput(input).evidence).slice(0, 14_000)}`,
    ]
      .filter(Boolean)
      .join('\n\n'),
    check: (value) =>
      Object.entries(fixed)
        .filter(([key, wanted]) => value[key as keyof ProductionBrief] !== wanted)
        .map(([key, wanted]) => `${key} is fixed by the owner as ${JSON.stringify(wanted)}.`)
        .concat(
          value.needsResearch && value.researchQuestions.length === 0
            ? ['needsResearch is true but there are no researchQuestions.']
            : [],
        ),
  });
  await crew.handOff('1-brief', brief);
  return brief;
}

/** Sourced facts that survived an independent check. */
export async function research(
  crew: Crew,
  brief: ProductionBrief,
  notes: string[],
): Promise<ResearchFindings | null> {
  if (!brief.needsResearch) return null;
  const found = await crew.assign({
    role: 'researcher',
    about: `${brief.researchQuestions.length} question(s)`,
    schema: researchFindingsSchema,
    user: `VIDEO: ${brief.title}\nCORE MESSAGE: ${brief.coreMessage}\nAUDIENCE: ${brief.audience}\n\nQUESTIONS:\n${brief.researchQuestions.map((question, index) => `${index + 1}. ${question}`).join('\n')}`,
    check: (value) =>
      new Set(value.facts.map((fact) => fact.id)).size === value.facts.length
        ? []
        : ['Fact ids must be unique.'],
  });
  if (found.facts.length === 0) {
    notes.push('Research found no usable source; the script stays with the supplied material.');
    return found;
  }
  const verdicts = await crew.assign({
    role: 'fact-checker',
    about: `${found.facts.length} fact(s)`,
    schema: factCheckSchema,
    user: `FACTS:\n${JSON.stringify(found.facts)}`,
    check: (value) => {
      const judged = new Set(value.checks.map((item) => item.id));
      return [
        ...found.facts
          .filter((fact) => !judged.has(fact.id))
          .map((fact) => `Fact ${fact.id} has no verdict.`),
        ...value.checks
          .filter((item) => item.verdict === 'corrected' && !item.correctedClaim)
          .map((item) => `Fact ${item.id} is corrected but has no correctedClaim.`),
      ];
    },
  });
  const verdict = new Map(verdicts.checks.map((item) => [item.id, item]));
  const facts = found.facts.flatMap((fact) => {
    const checked = verdict.get(fact.id)!;
    if (checked.verdict === 'unsupported') {
      notes.push(`Dropped an unsupported fact: "${fact.claim.slice(0, 140)}" (${checked.reason})`);
      return [];
    }
    return [{ ...fact, claim: checked.correctedClaim ?? fact.claim }];
  });
  const result = { facts, gaps: found.gaps };
  await crew.handOff('2-research', { ...result, checks: verdicts.checks });
  return result;
}

const briefForCrew = (brief: ProductionBrief) => {
  const { assumptions: _a, researchQuestions: _q, needsResearch: _n, ...rest } = brief;
  return JSON.stringify(rest);
};

const constraintsFor = (brief: ProductionBrief) => ({
  maxSceneWords: brief.format === 'reel' ? 24 : 60,
  maxSentenceWords: 26,
  maxTotalWords: 3000,
});

export async function writeScreenplay(
  crew: Crew,
  brief: ProductionBrief,
  input: WriterInput,
): Promise<WriterOutput> {
  const limits = constraintsFor(brief);
  const words = Math.round(brief.targetSeconds * 2.5);
  const check = (output: WriterOutput) => {
    const verdict = validateWriterOutput(output, input, limits);
    const issues = verdict.ok ? [] : verdict.issues;
    const seconds = output.scenes.reduce(
      (sum, scene) => sum + speechSeconds(scene.narration, 2.6),
      0,
    );
    if (!input.capture.length && seconds < brief.targetSeconds * 0.6)
      issues.push(
        `The script runs about ${Math.round(seconds)} s; the brief asks for ${brief.targetSeconds} s.`,
      );
    for (const scene of output.scenes)
      if (/[—–]/.test(scene.narration))
        issues.push(`${scene.id}: use a full stop or comma instead of a dash.`);
    return issues.slice(0, 15);
  };
  const facts = JSON.stringify(writerPromptInput(input));
  let script = await crew.assign({
    role: 'scriptwriter',
    about: `script, ${brief.targetSeconds} s`,
    schema: writerOutputSchema,
    corrections: 3,
    user: [
      `BRIEF:\n${briefForCrew(brief)}`,
      `EVIDENCE AND MATERIAL (the only source of facts):\n${facts}`,
      [
        'FORMAT:',
        `- About ${words} spoken words in total. At most ${limits.maxSceneWords} words per scene and ${limits.maxSentenceWords} per sentence.`,
        '- First scene role "hook", last scene role "summary", others "content". Scene ids are short lowercase words with underscores.',
        '- Spoken text only: no markdown, URLs, code, dashes used as pauses, or parentheses. Write symbols as they are said. Put respellings for hard names in "pronunciations".',
        '- Every number spoken or shown must appear in the evidence cited by that scene. Every scene cites the evidence ids it rests on (evidence_brief is the request itself).',
        '- "onScreen": a headline of at most 6 words naming the scene\'s point, and no bullets; the visual director designs the picture. "visual" is {"kind":"text"} unless the scene is about a supplied image, then {"kind":"image","material":"<name>"}.',
        '- "seconds" is the word count divided by 2.6, plus 0.6.',
        '- "captureNarration" narrates each listed capture scene, faithful to its steps; otherwise {}.',
        `- Write in ${input.language}.`,
      ].join('\n'),
    ].join('\n\n'),
    check,
  });
  // One editorial pass. The editor supplies replacements, so accepted fixes need no rewrite call.
  const review = await crew.assign({
    role: 'script-editor',
    about: 'editorial pass',
    schema: scriptReviewSchema,
    user: `BRIEF:\n${briefForCrew(brief)}\n\nSCRIPT:\n${JSON.stringify(script.scenes.map((scene) => ({ sceneId: scene.id, narration: scene.narration, evidenceIds: scene.evidenceIds })))}\n\nEVIDENCE:\n${JSON.stringify(writerPromptInput(input).evidence)}`,
    check: (value) =>
      value.issues
        .filter((issue) => !script.scenes.some((scene) => scene.id === issue.sceneId))
        .map((issue) => `Unknown scene ${issue.sceneId}.`),
  });
  const applied: string[] = [];
  const refused: string[] = [];
  for (const issue of review.issues) {
    if (!issue.replacementNarration) continue;
    const next = {
      ...script,
      scenes: script.scenes.map((scene) =>
        scene.id === issue.sceneId ? { ...scene, narration: issue.replacementNarration! } : scene,
      ),
    };
    if (check(next).length === 0) {
      script = next;
      applied.push(issue.sceneId);
    } else refused.push(issue.sceneId);
  }
  await crew.handOff('3-script', { script, editor: { ...review, applied, refused } });
  return script;
}

// --- Visual direction -----------------------------------------------------------------------------

function luminance(hex: string): number {
  const channel = (at: number) => {
    const value = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

export function contrast(a: string, b: string): number {
  const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y) as [number, number];
  return (high + 0.05) / (low + 0.05);
}

export function treatmentIssues(
  treatment: VisualTreatment,
  script: WriterOutput,
  assetIds: readonly string[],
): string[] {
  const issues: string[] = [];
  const { palette, fonts } = treatment;
  const need = (label: string, ratio: number, minimum: number) => {
    if (ratio < minimum)
      issues.push(`palette: ${label} contrast is ${ratio.toFixed(1)}:1; at least ${minimum}:1.`);
  };
  need('text on bg', contrast(palette.text, palette.bg), 7);
  need('text on surface', contrast(palette.text, palette.surface), 5);
  need('muted on bg', contrast(palette.muted, palette.bg), 3.5);
  need('accent on bg', contrast(palette.accent, palette.bg), 2.5);
  for (const family of [fonts.display, fonts.body])
    if (!FONT_LIBRARY.some((font) => font.family === family))
      issues.push(`fonts: "${family}" is not in the font library.`);
  const wanted = script.scenes.map((scene) => scene.id);
  const given = treatment.scenes.map((scene) => scene.sceneId);
  if (wanted.join() !== given.join())
    issues.push(`scenes: must be exactly these ids in this order: ${wanted.join(', ')}.`);
  for (const scene of treatment.scenes) {
    const narration = script.scenes.find((item) => item.id === scene.sceneId)?.narration ?? '';
    for (const beat of scene.beats)
      if (!cueInNarration(beat.phrase, narration))
        issues.push(`${scene.sceneId}: beat phrase "${beat.phrase}" is not in its narration.`);
    for (const id of scene.assetIds)
      if (!assetIds.includes(id)) issues.push(`${scene.sceneId}: unknown asset ${id}.`);
  }
  return issues;
}

export async function directVisuals(
  crew: Crew,
  request: OwnerRequest,
  brief: ProductionBrief,
  script: WriterOutput,
  assets: readonly { id: string; description: string }[],
  variants: readonly StudioVariant[],
  revision?: { previous: VisualTreatment; note: string },
): Promise<VisualTreatment> {
  const bengali = request.language.startsWith('bn');
  const treatment = await crew.assign({
    role: 'visual-director',
    about: revision ? 'revised look' : 'visual treatment',
    schema: visualTreatmentSchema,
    user: [
      `BRIEF:\n${briefForCrew(brief)}`,
      request.houseStyle ? `HOUSE STYLE:\n${request.houseStyle}` : '',
      request.brandColor || request.brandName
        ? `BRAND: ${request.brandName ?? ''} ${request.brandColor ?? ''}. Build the palette around this colour.`
        : '',
      `FRAME: ${variants.map((variant) => `${variant.width}x${variant.height}`).join(' and ')}`,
      `FONT LIBRARY (use these exact names):\n${FONT_LIBRARY.filter(
        (font) => bengali === (font.family === 'TX Bengali'),
      )
        .map((font) => `${font.family}: ${font.character}`)
        .join('\n')}`,
      `IMAGES AVAILABLE:\n${assets.map((asset) => `${asset.id}: ${asset.description}`).join('\n') || 'none'}`,
      `SCRIPT:\n${JSON.stringify(script.scenes.map((scene) => ({ sceneId: scene.id, narration: scene.narration, seconds: Math.round(speechSeconds(scene.narration, 2.6) * 10) / 10 })))}`,
      revision
        ? `YOUR PREVIOUS TREATMENT:\n${JSON.stringify(revision.previous)}\n\nCHANGE REQUESTED (change what it asks for, keep the rest):\n${revision.note}`
        : '',
    ]
      .filter(Boolean)
      .join('\n\n'),
    check: (value) =>
      treatmentIssues(
        value,
        script,
        assets.map((asset) => asset.id),
      ),
  });
  await crew.handOff('4-treatment', treatment);
  return treatment;
}

// --- Motion design --------------------------------------------------------------------------------

export interface DesignContext {
  crew: Crew;
  brief: ProductionBrief;
  script: WriterOutput;
  treatment: VisualTreatment;
  variants: readonly StudioVariant[];
  /** Absolute path per asset id. */
  assetPaths: Readonly<Record<string, string>>;
  language: string;
}

const captionBandFor = (variant: StudioVariant): { from: number; to: number } | null =>
  variant.height > variant.width ? { from: 0.7, to: 0.86 } : null;

export const designVariables = (treatment: VisualTreatment): Record<string, string> => ({
  '--bg': treatment.palette.bg,
  '--surface': treatment.palette.surface,
  '--text': treatment.palette.text,
  '--muted': treatment.palette.muted,
  '--accent': treatment.palette.accent,
  '--accent2': treatment.palette.accent2,
  '--display': `"${treatment.fonts.display}", sans-serif`,
  '--body': `"${treatment.fonts.body}", sans-serif`,
});

/** Read the designer's three-part answer. */
export function parseDesign(text: string): { html: string; css: string; cues: SceneCues } {
  const match =
    /===HTML===\s*([\s\S]*?)\s*===CSS===\s*([\s\S]*?)\s*===CUES===\s*([\s\S]*?)\s*$/.exec(text);
  if (!match) throw new Error('The answer must contain ===HTML===, ===CSS=== and ===CUES===.');
  const bare = (part: string) => part.replace(/^```[a-z]*\n?/i, '').replace(/\n?```\s*$/, '');
  let cues: unknown;
  try {
    const json = match[3]!;
    cues = JSON.parse(json.slice(json.indexOf('{'), json.lastIndexOf('}') + 1));
  } catch {
    throw new Error('===CUES=== must be one valid JSON object.');
  }
  return {
    html: bare(match[1]!),
    css: bare(match[2]!),
    cues: readHandOff(sceneCuesSchema, cues),
  };
}

const sceneSeconds = (narration: string) =>
  Math.max(2, Math.round((speechSeconds(narration, 2.6) + 0.5) * 10) / 10);

async function preview(
  context: DesignContext,
  sceneId: string,
  variant: StudioVariant,
  design: { html: string; css: string; cues: SceneCues },
  directory: string,
): Promise<ScenePreview> {
  const narration = context.script.scenes.find((scene) => scene.id === sceneId)!.narration;
  const duration = sceneSeconds(narration);
  const clock = motionClock(design.cues.cues, {
    durationSeconds: duration,
    words: estimatedWords(narration, duration - 0.4),
  });
  const times = [0.12, 0.5, 0.97].map((part) => Math.round(duration * part * 100) / 100);
  const assetIds = directionOf(context, sceneId).assetIds;
  const [result] = await previewScenes(
    [
      {
        sceneId,
        width: variant.width,
        height: variant.height,
        theme: {
          brandName: '',
          primaryColor: context.treatment.palette.accent,
          fontFamily: 'Inter',
        },
        assets: Object.fromEntries(assetIds.map((id) => [id, context.assetPaths[id]!])),
        times,
        captionBand: captionBandFor(variant),
        node: {
          id: `node_${sceneId}`,
          kind: 'markup',
          sceneId,
          range: { startUs: 0, endUs: Math.round(duration * 1_000_000) },
          layer: 0,
          html: design.html,
          css: design.css,
          assets: Object.fromEntries(assetIds.map((id) => [id, id])),
          variables: {
            ...designVariables(context.treatment),
            ...Object.fromEntries(
              Object.entries(clock).map(([name, value]) => [`--${name}`, `${value.toFixed(3)}s`]),
            ),
          },
        } as Parameters<typeof previewScenes>[0][number]['node'],
      },
    ],
    directory,
  );
  return result!;
}

const directionOf = (context: DesignContext, sceneId: string) =>
  context.treatment.scenes.find((scene) => scene.sceneId === sceneId)!;

const previewDirectory = (context: DesignContext, variant: StudioVariant) =>
  join(context.crew.directory, 'previews', variant.id);

async function designScene(
  context: DesignContext,
  sceneId: string,
  variant: StudioVariant,
  change: { previous: { html: string; css: string; cues: SceneCues }; note: string } | null,
  /** Another orientation's accepted design; the cues must stay the same. */
  sibling: { html: string; css: string; cues: SceneCues } | null,
): Promise<{ html: string; css: string; cues: SceneCues }> {
  const { script, treatment } = context;
  const index = script.scenes.findIndex((scene) => scene.id === sceneId);
  const scene = script.scenes[index]!;
  const direction = directionOf(context, sceneId);
  const neighbour = (at: number) => {
    const other = treatment.scenes[at];
    return other ? `${other.shot}: ${other.idea.slice(0, 220)}` : 'none';
  };
  const band = captionBandFor(variant);
  const { scenes: _scenes, ...look } = treatment;
  const raw = (design: { html: string; css: string; cues: SceneCues }) =>
    `===HTML===\n${design.html}\n===CSS===\n${design.css}\n===CUES===\n${JSON.stringify(design.cues)}`;
  // The shared look comes first so it is a common prefix across the scenes.
  const user = [
    `LOOK OF THE VIDEO:\n${JSON.stringify(look)}`,
    `STAGE: ${variant.width}x${variant.height} px.${band ? ` CAPTION BAND: keep all text and key detail out of ${band.from * 100}% to ${band.to * 100}% of the height; plain background or shapes may pass behind it.` : ''}`,
    `TONE: ${context.brief.tone}. LANGUAGE ON SCREEN: ${context.language}.`,
    `SCENE ${index + 1} OF ${script.scenes.length} (${sceneId}), about ${sceneSeconds(scene.narration)} s`,
    `NARRATION: ${scene.narration}`,
    `DIRECTION:\n${JSON.stringify(direction)}`,
    direction.assetIds.length ? `ASSETS: ${direction.assetIds.join(', ')}` : '',
    `SCENE BEFORE: ${neighbour(index - 1)}\nSCENE AFTER: ${neighbour(index + 1)}`,
    sibling
      ? `THE SAME SCENE IN THE OTHER ORIENTATION (recompose it for this stage; keep the same cues and sounds):\n${raw(sibling)}`
      : '',
    change
      ? `YOUR CURRENT VERSION:\n${raw(change.previous)}\n\nNOTES TO ADDRESS (keep what already works):\n${change.note}`
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  let mechanicalOnly: { html: string; css: string; cues: SceneCues } | null = null;
  try {
    return await context.crew.assign({
      role: 'motion-designer',
      about: `${sceneId}${context.variants.length > 1 ? ` (${variant.id})` : ''}${change ? ', revision' : ''}`,
      user,
      editable: change ? raw(change.previous) : true,
      parse: parseDesign,
      corrections: 3,
      check: async (design) => {
        const compiled = compileMotionScene(design, {
          rootId: `node_${sceneId}`,
          assetIds: direction.assetIds,
        });
        const issues = compiled.ok ? [] : [...compiled.issues];
        for (const cue of design.cues.cues)
          if (!cueInNarration(cue.phrase, scene.narration))
            issues.push(`cue "${cue.id}": "${cue.phrase}" is not in the narration word for word.`);
        const known = new Set([
          'start',
          ...design.cues.cues.map((cue) => cue.id),
          ...Array.from({ length: 8 }, (_, at) => `b${at + 1}`),
        ]);
        for (const sound of design.cues.sounds)
          if (!known.has(sound.at)) issues.push(`sound at "${sound.at}" has no such cue.`);
        for (const match of `${design.css} ${design.html}`.matchAll(/var\(\s*--c-([a-z0-9-]+)/g))
          if (!known.has(match[1]!)) issues.push(`--c-${match[1]} is used but not listed in cues.`);
        if (sibling && JSON.stringify(sibling.cues.cues) !== JSON.stringify(design.cues.cues))
          issues.push('Keep exactly the same cues as the other orientation.');
        if (issues.length) return issues;
        mechanicalOnly = design;
        const shot = await preview(
          context,
          sceneId,
          variant,
          design,
          previewDirectory(context, variant),
        );
        return shot.issues;
      },
    });
  } catch (error) {
    // Renderable but with a small layout fault: let the critic and the owner see it, not a crash.
    if (mechanicalOnly && /could not meet its checks/.test(String(error))) return mechanicalOnly;
    throw error;
  }
}

const SHEET_SCENES = 5;

async function critique(
  context: DesignContext,
  variant: StudioVariant,
  sceneIds: readonly string[],
  designs: Record<string, SceneDesign>,
): Promise<Map<string, { score: number; problems: string[] }>> {
  const directory = previewDirectory(context, variant);
  const groups: string[][] = [];
  for (let at = 0; at < sceneIds.length; at += SHEET_SCENES)
    groups.push(sceneIds.slice(at, at + SHEET_SCENES) as string[]);
  const reviews = await pooled(groups, 3, async (group) => {
    const rows = await pooled(group, 2, async (sceneId) => {
      const design = designs[sceneId]!;
      const shot = await preview(
        context,
        sceneId,
        variant,
        { ...design.layouts[variant.id]!, cues: design.cues },
        directory,
      );
      return { label: sceneId, frames: shot.frames.map((frame) => frame.path) };
    });
    const sheet = await contactSheet(
      rows,
      join(directory, `sheet-${group[0]}-${group.length}.jpg`),
      variant,
    );
    return context.crew.assign({
      role: 'art-critic',
      about: group.join(', '),
      schema: visualReviewSchema,
      images: [sheet],
      user: `VIDEO LOOK: ${context.treatment.concept} Motif: ${context.treatment.motif}\n\nSCENES ON THE SHEET, TOP TO BOTTOM:\n${group
        .map((sceneId) => {
          const direction = directionOf(context, sceneId);
          return JSON.stringify({
            sceneId,
            narration: context.script.scenes.find((scene) => scene.id === sceneId)!.narration,
            idea: direction.idea,
          });
        })
        .join('\n')}`,
      check: (value) =>
        group
          .filter((id) => value.scenes.filter((scene) => scene.sceneId === id).length !== 1)
          .map((id) => `Give exactly one score for ${id}.`)
          .concat(
            value.scenes
              .filter((scene) => scene.score <= 3 && scene.problems.length === 0)
              .map((scene) => `${scene.sceneId} scored ${scene.score}; list its problems.`),
          ),
    });
  });
  return new Map(reviews.flatMap((review) => review.scenes.map((scene) => [scene.sceneId, scene])));
}

export interface DesignOrder {
  sceneId: string;
  /** What to change in the existing design; null designs the scene afresh. */
  note: string | null;
}

const PASSING = 4;
const CRITIC_ROUNDS = 2;

/** Design the ordered scenes, then redo only those the art critic turns down. */
export async function designScenes(
  context: DesignContext,
  orders: readonly DesignOrder[],
  existing: Readonly<Record<string, SceneDesign>> = {},
  notes: string[] = [],
): Promise<Record<string, SceneDesign>> {
  for (const variant of context.variants)
    await mkdir(previewDirectory(context, variant), { recursive: true });
  const designs: Record<string, SceneDesign> = { ...existing };
  const lead = context.variants[0]!;
  const build = async (order: DesignOrder, current: SceneDesign | undefined) => {
    const layouts: SceneDesign['layouts'] = {};
    let cues: SceneCues | null = null;
    let sibling: { html: string; css: string; cues: SceneCues } | null = null;
    for (const variant of context.variants) {
      const previous = current?.layouts[variant.id];
      const made: { html: string; css: string; cues: SceneCues } = await designScene(
        context,
        order.sceneId,
        variant,
        order.note && previous && !sibling
          ? { previous: { ...previous, cues: current!.cues }, note: order.note }
          : null,
        sibling,
      );
      layouts[variant.id] = { html: made.html, css: made.css };
      cues ??= made.cues;
      sibling ??= made;
    }
    return { layouts, cues: cues!, score: null } satisfies SceneDesign;
  };
  const made = await pooled(orders, 4, (order) => build(order, existing[order.sceneId]));
  for (const [index, order] of orders.entries()) designs[order.sceneId] = made[index]!;

  let waiting = orders.map((order) => order.sceneId);
  for (let round = 0; waiting.length; round++) {
    const candidates = { ...designs };
    const verdicts = await critique(context, lead, waiting, candidates);
    for (const sceneId of waiting)
      designs[sceneId] = { ...designs[sceneId]!, score: verdicts.get(sceneId)!.score };
    const failing = waiting.filter((sceneId) => verdicts.get(sceneId)!.score < PASSING);
    context.crew.log(
      `Art critic: ${waiting.length - failing.length} of ${waiting.length} scene(s) approved`,
    );
    if (failing.length === 0) break;
    if (round >= CRITIC_ROUNDS) {
      for (const sceneId of failing)
        notes.push(
          `Scene ${sceneId} stayed at ${verdicts.get(sceneId)!.score}/5 after ${CRITIC_ROUNDS} redesigns: ${verdicts.get(sceneId)!.problems[0] ?? ''}`,
        );
      break;
    }
    const redone = await pooled(failing, 4, (sceneId) =>
      build(
        { sceneId, note: `From the art critic: ${verdicts.get(sceneId)!.problems.join(' ')}` },
        designs[sceneId],
      ),
    );
    for (const [index, sceneId] of failing.entries()) designs[sceneId] = redone[index]!;
    waiting = failing;
  }
  return designs;
}

/** The accepted hand-offs as plan scenes the production worker can execute. */
export function planScenes(
  production: Production,
  variantIds: readonly string[],
  validEvidence: ReadonlySet<string>,
): JsonObject[] {
  return production.script.scenes.map((scene) => {
    const direction = production.treatment.scenes.find((item) => item.sceneId === scene.id)!;
    const design = production.designs[scene.id]!;
    return {
      id: scene.id,
      title: scene.title.slice(0, 200),
      narration: scene.narration,
      intent: direction.why.slice(0, 1000),
      evidenceIds: scene.evidenceIds.filter((id) => validEvidence.has(id)),
      visual: {
        kind: 'custom',
        providerId: MOTION_PROVIDER_ID,
        templateId: MOTION_TEMPLATE_ID,
        requiredCapabilities: [],
        data: {
          concept: direction.idea,
          layouts: design.layouts,
          cues: design.cues.cues,
          sounds: design.cues.sounds,
          assetIds: direction.assetIds,
          variables: designVariables(production.treatment),
        },
      },
      estimatedDurationUs: Math.round(sceneSeconds(scene.narration) * 1_000_000),
      transition: direction.transition,
      variantFraming:
        variantIds.length > 1
          ? Object.fromEntries(
              variantIds.map((id) => [id, { focus: null, notes: `Designed for ${id}.` }]),
            )
          : {},
    } as unknown as JsonObject;
  });
}

export const imageAssets = (input: WriterInput) =>
  input.materials
    .filter((material) => material.kind === 'image')
    .map((material) => ({
      id: stemOf(material.name),
      description: material.caption ?? material.name,
      name: material.name,
    }));
