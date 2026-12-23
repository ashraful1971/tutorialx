import type { JsonObject, WriterOutput } from '@tutorialx/contracts';
import { stemOf, type WriterInput } from '@tutorialx/core';

/** Legacy hand-authored scene (`--plan`): a draft the CLI completes, or a full scene plan. */
export interface SceneDraft {
  id: string;
  title: string;
  narration: string;
  visual: JsonObject;
  material: string | null;
  transition?: 'cut' | 'fade' | 'slide';
  seconds?: number;
}

/** Map writer output to scene plans (schema-valid `scenePlanSchema` objects). */
export function writerToScenes(
  output: WriterOutput,
  input: WriterInput,
  variantIds: string[],
): JsonObject[] {
  return output.scenes.map((scene) => {
    const bullets = scene.onScreen.bullets;
    const visual: JsonObject =
      scene.visual.kind === 'image'
        ? { kind: 'image', assetId: stemOf(scene.visual.material), fit: 'contain' }
        : scene.visual.kind === 'diagram'
          ? { kind: 'diagram', nodes: scene.visual.nodes, edges: scene.visual.edges }
          : {
              kind: 'text',
              headline: scene.onScreen.headline.slice(0, 500),
              body: bullets
                .map((item) => `• ${item}`)
                .join('\n')
                .slice(0, 5000),
            };
    const notes = scene.callouts.length
      ? `Callouts: ${scene.callouts.join('; ')}`.slice(0, 2000)
      : null;
    return {
      id: scene.id,
      title: scene.title.slice(0, 200),
      narration: scene.narration,
      intent: scene.title,
      evidenceIds: scene.evidenceIds.filter((id) => input.evidence.some((item) => item.id === id)),
      visual,
      estimatedDurationUs: Math.round(scene.seconds * 1_000_000),
      transition: scene.transition,
      variantFraming: notes
        ? Object.fromEntries(variantIds.map((id) => [id, { focus: null, notes }]))
        : {},
    };
  });
}
