import {
  type RevisionOrder,
  revisionOrderSchema,
  type VisualTreatment,
  type WriterOutput,
} from '@tutorialx/contracts';
import {
  cueInNarration,
  speechSeconds,
  validateWriterOutput,
  writerPromptInput,
} from '@tutorialx/core';
import type { Crew } from './crew.js';
import {
  type DesignContext,
  type DesignOrder,
  designScenes,
  directVisuals,
  imageAssets,
  type OwnerRequest,
  type Production,
  type StudioVariant,
} from './preproduction.js';

/*
 * One route for every change, whether it comes from the owner or from the final reviewer: notes are
 * turned into an order, the order changes the hand-offs, and only the scenes it touches are redone.
 */

function revisedScript(script: WriterOutput, order: RevisionOrder): WriterOutput {
  const edits = new Map(order.scenes.map((scene) => [scene.sceneId, scene]));
  const scenes = script.scenes.flatMap((scene) => {
    const edit = edits.get(scene.id);
    const kept = edit?.remove
      ? []
      : [
          edit?.narration
            ? {
                ...scene,
                narration: edit.narration,
                seconds: Math.min(60, Math.max(2, speechSeconds(edit.narration, 2.6) + 0.6)),
              }
            : scene,
        ];
    const added = order.add
      .filter((item) => item.afterSceneId === scene.id)
      .map((item) => ({
        id: item.sceneId,
        role: 'content' as const,
        title: item.title,
        narration: item.narration,
        onScreen: { headline: item.title.slice(0, 80), bullets: [] },
        visual: { kind: 'text' as const },
        evidenceIds: item.evidenceIds,
        seconds: Math.min(60, Math.max(2, speechSeconds(item.narration, 2.6) + 0.6)),
        transition: 'cut' as const,
        callouts: [],
      }));
    return [...kept, ...added];
  });
  return {
    ...script,
    scenes: scenes.map((scene, index) => ({
      ...scene,
      role: index === 0 ? 'hook' : index === scenes.length - 1 ? 'summary' : 'content',
    })),
  };
}

const limits = { maxSceneWords: 70, maxSentenceWords: 30, maxTotalWords: 3000 };

/** The post supervisor reads the notes; code checks that the order can be carried out. */
export async function planRevision(
  crew: Crew,
  production: Production,
  notes: string,
  from: 'owner' | 'final reviewer',
): Promise<RevisionOrder> {
  const { script, treatment, writerInput } = production;
  const known = new Set(script.scenes.map((scene) => scene.id));
  return crew.assign({
    role: 'post-supervisor',
    about: `notes from the ${from}`,
    schema: revisionOrderSchema,
    user: [
      `BRIEF: ${JSON.stringify({ title: production.brief.title, audience: production.brief.audience, coreMessage: production.brief.coreMessage, tone: production.brief.tone, musicMood: production.brief.musicMood })}`,
      `SCENES IN ORDER:\n${script.scenes
        .map((scene) =>
          JSON.stringify({
            sceneId: scene.id,
            narration: scene.narration,
            picture: treatment.scenes.find((item) => item.sceneId === scene.id)?.idea ?? '',
          }),
        )
        .join('\n')}`,
      `LOOK: ${treatment.concept} Palette ${JSON.stringify(treatment.palette)}`,
      `EVIDENCE:\n${JSON.stringify(writerPromptInput(writerInput).evidence)}`,
      `NOTES FROM THE ${from.toUpperCase()}:\n${notes}`,
    ].join('\n\n'),
    check: (order) => {
      const issues = [
        ...order.scenes.map((scene) => scene.sceneId),
        ...order.add.map((scene) => scene.afterSceneId),
      ]
        .filter((id) => !known.has(id))
        .map((id) => `Unknown scene ${id}.`);
      for (const item of order.add)
        if (known.has(item.sceneId)) issues.push(`${item.sceneId} already exists.`);
      if (issues.length) return issues;
      const next = revisedScript(script, order);
      if (next.scenes.length < 2) return ['At least two scenes must remain.'];
      const verdict = validateWriterOutput(next, { ...writerInput, targetSeconds: null }, limits);
      return verdict.ok ? [] : verdict.issues;
    },
  });
}

export interface AppliedRevision {
  production: Production;
  changed: string[];
}

const NOT_POSSIBLE = 'Not possible by revision';

export async function applyRevision(
  crew: Crew,
  request: OwnerRequest,
  production: Production,
  order: RevisionOrder,
  variants: readonly StudioVariant[],
  assetPaths: Readonly<Record<string, string>>,
): Promise<AppliedRevision> {
  const notes: string[] = order.cannotDo.map((item) => `${NOT_POSSIBLE}: ${item}`);
  const script = revisedScript(production.script, order);
  const before = new Map(production.script.scenes.map((scene) => [scene.id, scene.narration]));
  const direction = new Map(production.treatment.scenes.map((scene) => [scene.sceneId, scene]));
  const assets = imageAssets(production.writerInput);

  let treatment: VisualTreatment;
  if (order.lookNote || order.add.length) {
    // The director reworks the look, or gives new scenes a place in it.
    const wanted = [
      order.lookNote,
      ...order.add.map((item) => `New scene ${item.sceneId}: ${item.visualNote}`),
      'Copy the direction of every scene that does not have to change word for word.',
    ];
    treatment = await directVisuals(crew, request, production.brief, script, assets, variants, {
      previous: production.treatment,
      note: wanted.filter(Boolean).join('\n'),
    });
  } else
    treatment = {
      ...production.treatment,
      scenes: script.scenes.map((scene) => {
        const current = direction.get(scene.id)!;
        return {
          ...current,
          beats: current.beats.filter((beat) => cueInNarration(beat.phrase, scene.narration)),
        };
      }),
    };

  const orders: DesignOrder[] = [];
  for (const scene of script.scenes) {
    const design = production.designs[scene.id];
    const edit = order.scenes.find((item) => item.sceneId === scene.id);
    if (!design) {
      orders.push({ sceneId: scene.id, note: null });
      continue;
    }
    const reasons: string[] = [];
    if (edit?.visualNote) reasons.push(edit.visualNote);
    if (
      scene.narration !== before.get(scene.id) &&
      !design.cues.cues.every((cue) => cueInNarration(cue.phrase, scene.narration))
    )
      reasons.push(
        'The narration changed. Choose cues from the new narration and make the picture follow it.',
      );
    const next = treatment.scenes.find((item) => item.sceneId === scene.id)!;
    // Colours and fonts reach a design through variables; only a changed idea needs new work.
    if (order.lookNote && next.idea !== direction.get(scene.id)?.idea)
      reasons.push('The direction of this scene changed; follow the new direction.');
    if (reasons.length) orders.push({ sceneId: scene.id, note: reasons.join(' ') });
  }
  const context: DesignContext = {
    crew,
    brief: production.brief,
    script,
    treatment,
    variants,
    assetPaths,
    language: request.language,
  };
  const kept = Object.fromEntries(
    Object.entries(production.designs).filter(([id]) =>
      script.scenes.some((scene) => scene.id === id),
    ),
  );
  const designs = orders.length ? await designScenes(context, orders, kept, notes) : kept;
  const next: Production = {
    ...production,
    version: production.version + 1,
    script,
    treatment,
    designs,
    // A new order replaces what the previous one could not do.
    notes: [...production.notes.filter((note) => !note.startsWith(NOT_POSSIBLE)), ...notes],
  };
  const changed = [
    ...new Set([
      ...orders.map((item) => item.sceneId),
      ...script.scenes
        .filter((scene) => scene.narration !== before.get(scene.id))
        .map((scene) => scene.id),
    ]),
  ];
  return { production: next, changed };
}
