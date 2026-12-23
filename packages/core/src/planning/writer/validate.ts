import { type WriterOutput, writerOutputSchema } from '@tutorialx/contracts';
import { speechSeconds, splitSentences, wordCount } from './speech.js';
import type { WriterInput } from './types.js';

export interface WriterConstraints {
  maxSceneWords: number;
  maxSentenceWords: number;
  /** Total spoken words beyond which the plan is rejected (default: 20 minutes at 2.6 wps). */
  maxTotalWords: number;
}

export const DEFAULT_CONSTRAINTS: WriterConstraints = {
  maxSceneWords: 90,
  maxSentenceWords: 32,
  maxTotalWords: 3000,
};

const MARKUP = /(https?:\/\/|www\.|`|\*\*|__|^#{1,6}\s|\]\(|<\/?[a-z][^>]*>|\{\{|\}\})/im;

const numbersIn = (text: string): string[] =>
  [...text.matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((match) => match[0].replaceAll(',', ''));

/**
 * Mechanical checks of a candidate writer output. They enforce shape, speakability, evidence
 * citation and *numeric grounding* (every digit sequence must appear in cited evidence, the brief
 * or the supplied captions). They cannot prove a prose claim true; that remains the reviewer's job.
 */
export function validateWriterOutput(
  value: unknown,
  input: WriterInput,
  constraints: WriterConstraints = DEFAULT_CONSTRAINTS,
): { ok: true; output: WriterOutput } | { ok: false; issues: string[] } {
  const parsed = writerOutputSchema.safeParse(value);
  if (!parsed.success)
    return {
      ok: false,
      issues: parsed.error.issues
        .slice(0, 20)
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    };
  const output = parsed.data;
  const issues: string[] = [];
  const evidence = new Map(input.evidence.map((item) => [item.id, item]));
  const images = new Set(input.materials.filter((m) => m.kind === 'image').map((m) => m.name));
  const captureIds = new Set(input.capture.map((scene) => scene.id));
  const base = `${input.title} ${input.topic} ${input.audience}`;
  const ids = new Set<string>();
  let total = 0;

  const first = output.scenes[0]!;
  const last = output.scenes.at(-1)!;
  if (first.role !== 'hook') issues.push(`scenes.0: the first scene must have role "hook".`);
  if (last.role !== 'summary')
    issues.push(`scenes.${output.scenes.length - 1}: the last scene must have role "summary".`);
  if (output.scenes.filter((scene) => scene.role === 'hook').length > 1)
    issues.push('Only one scene may have role "hook".');
  if (output.scenes.filter((scene) => scene.role === 'summary').length > 1)
    issues.push('Only one scene may have role "summary".');

  for (const [index, scene] of output.scenes.entries()) {
    const at = `scenes.${index} (${scene.id})`;
    if (ids.has(scene.id)) issues.push(`${at}: duplicate scene id.`);
    ids.add(scene.id);
    if (captureIds.has(scene.id)) issues.push(`${at}: collides with a capture scene id.`);
    const words = wordCount(scene.narration);
    total += words;
    if (words < 4) issues.push(`${at}: narration is too short (${words} words).`);
    if (words > constraints.maxSceneWords)
      issues.push(
        `${at}: narration has ${words} words; split it into scenes of at most ${constraints.maxSceneWords}.`,
      );
    for (const sentence of splitSentences(scene.narration))
      if (wordCount(sentence) > constraints.maxSentenceWords)
        issues.push(
          `${at}: a sentence has ${wordCount(sentence)} words; use short spoken sentences (at most ${constraints.maxSentenceWords}).`,
        );
    if (MARKUP.test(scene.narration))
      issues.push(
        `${at}: narration contains markdown, a URL, or code; write it as speech (say "example dot com").`,
      );
    if (/[<>{}[\]|]/.test(scene.narration))
      issues.push(`${at}: narration contains symbols that are not speakable.`);
    for (const id of scene.evidenceIds)
      if (!evidence.has(id)) issues.push(`${at}: evidence id "${id}" is not in the research pack.`);
    if (scene.visual.kind === 'image' && !images.has(scene.visual.material))
      issues.push(
        `${at}: image material "${scene.visual.material}" does not exist; available: ${[...images].join(', ') || 'none'}.`,
      );
    if (scene.visual.kind === 'diagram') {
      const nodeIds = new Set(scene.visual.nodes.map((node) => node.id));
      if (nodeIds.size !== scene.visual.nodes.length)
        issues.push(`${at}: duplicate diagram node ids.`);
      for (const edge of scene.visual.edges)
        if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to))
          issues.push(`${at}: diagram edge ${edge.from}->${edge.to} uses an unknown node.`);
    }
    // Numeric grounding.
    const cited = scene.evidenceIds.map((id) => evidence.get(id)).filter(Boolean);
    const allowed = new Set(
      numbersIn(
        `${base} ${cited.map((item) => `${item!.claim} ${item!.extract}`).join(' ')} ${input.materials.map((m) => m.caption ?? '').join(' ')}`,
      ),
    );
    // Labels such as "Step 2" or "Part 1" are structure, not claims; everything else must be grounded.
    const label = /\b(?:step|part|scene|chapter|number|section|tip)\s+\d+\b/gi;
    for (const number of numbersIn(
      `${scene.narration} ${scene.onScreen.headline} ${scene.onScreen.bullets.join(' ')}`.replaceAll(
        label,
        ' ',
      ),
    ))
      if (!allowed.has(number))
        issues.push(
          `${at}: the number ${number} does not appear in the cited evidence; remove it or cite the evidence that states it.`,
        );
  }
  for (const [id, narration] of Object.entries(output.captureNarration)) {
    if (!captureIds.has(id)) issues.push(`captureNarration.${id}: unknown capture scene id.`);
    else if (MARKUP.test(narration))
      issues.push(`captureNarration.${id}: contains markdown, a URL, or code.`);
    total += wordCount(narration);
  }
  if (total > constraints.maxTotalWords)
    issues.push(
      `The script has ${total} spoken words; at most ${constraints.maxTotalWords} are allowed.`,
    );
  if (input.targetSeconds) {
    const seconds = output.scenes.reduce(
      (sum, scene) => sum + speechSeconds(scene.narration, input.wordsPerSecond ?? 2.6),
      0,
    );
    if (seconds > input.targetSeconds * 1.5)
      issues.push(
        `The script runs about ${Math.round(seconds)} seconds; the target is ${input.targetSeconds} seconds. Cut it.`,
      );
  }
  return issues.length ? { ok: false, issues: issues.slice(0, 20) } : { ok: true, output };
}
