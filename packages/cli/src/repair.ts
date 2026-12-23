import type { JsonObject } from '@tutorialx/contracts';
import { splitSentences, wordCount } from '@tutorialx/core';

export interface RepairFinding {
  code: string;
  sceneId: string | null;
}

export interface RepairOutcome {
  scenes: JsonObject[];
  /** Human-readable list of what changed; empty means nothing could be repaired. */
  changes: string[];
}

const clipWords = (text: string, words: number) => {
  const list = text.split(/\s+/).filter(Boolean);
  return list.length <= words ? text : list.slice(0, words).join(' ');
};

/** Split sentences into two balanced halves by word count. */
function halves(narration: string): [string, string] | null {
  const sentences = splitSentences(narration);
  if (sentences.length < 2) return null;
  const total = wordCount(narration);
  let running = 0;
  let cut = 1;
  for (const [index, sentence] of sentences.entries()) {
    running += wordCount(sentence);
    if (running >= total / 2) {
      cut = Math.min(sentences.length - 1, index + 1);
      break;
    }
  }
  return [sentences.slice(0, cut).join(' '), sentences.slice(cut).join(' ')];
}

/**
 * Change the plan so the findings actually go away instead of rerunning identical inputs:
 * long narration is split into two scenes, and dense on-screen text is cut to a readable size.
 */
export function repairPlanScenes(scenes: JsonObject[], findings: RepairFinding[]): RepairOutcome {
  const changes: string[] = [];
  const codes = new Map<string, Set<string>>();
  for (const finding of findings)
    if (finding.sceneId)
      codes.set(finding.sceneId, (codes.get(finding.sceneId) ?? new Set()).add(finding.code));
  const result: JsonObject[] = [];
  for (const scene of scenes) {
    const id = String(scene.id);
    const wanted = codes.get(id);
    if (!wanted) {
      result.push(scene);
      continue;
    }
    let current: JsonObject = { ...scene };
    if (wanted.has('ONSCREEN_TEXT_TOO_DENSE') && (current.visual as JsonObject).kind === 'text') {
      const visual = current.visual as { kind: 'text'; headline: string; body: string };
      const lines = visual.body
        .split('\n')
        .filter(Boolean)
        .slice(0, 3)
        .map((line) => clipWords(line, 6));
      const headline = clipWords(visual.headline, 8);
      if (headline !== visual.headline || lines.join('\n') !== visual.body) {
        current = { ...current, visual: { ...visual, headline, body: lines.join('\n') } };
        changes.push(`${id}: shortened on-screen text to ${lines.length} short line(s).`);
      }
    }
    if (wanted.has('SCENE_NARRATION_TOO_LONG')) {
      // Halve repeatedly until every piece is short enough to stay well under the reviewer's limit.
      const pieces: string[] = [String(current.narration)];
      for (let guard = 0; guard < 4; guard++) {
        const next = pieces.flatMap((piece) => {
          const parts = wordCount(piece) > 55 ? halves(piece) : null;
          return parts ? [parts[0], parts[1]] : [piece];
        });
        if (next.length === pieces.length) break;
        pieces.splice(0, pieces.length, ...next);
      }
      if (pieces.length > 1) {
        const duration = Number(current.estimatedDurationUs ?? 5_000_000);
        const total = Math.max(1, wordCount(String(current.narration)));
        const visual = current.visual as JsonObject;
        const originalWords = total;
        for (const [index, piece] of pieces.entries()) {
          const share = wordCount(piece) / total;
          result.push(
            index === 0
              ? {
                  ...current,
                  narration: piece,
                  estimatedDurationUs: Math.max(1_000_000, Math.round(duration * share)),
                }
              : {
                  ...current,
                  id: `${id.slice(0, 108)}_${String.fromCharCode(97 + index)}`,
                  title: `${String(current.title).slice(0, 180)} (continued)`.slice(0, 200),
                  narration: piece,
                  estimatedDurationUs: Math.max(1_000_000, Math.round(duration * share)),
                  transition: 'cut',
                  visual:
                    visual.kind === 'text'
                      ? { kind: 'text', headline: clipWords(String(visual.headline), 8), body: '' }
                      : visual,
                },
          );
        }
        changes.push(`${id}: split ${originalWords}-word narration into ${pieces.length} scenes.`);
        continue;
      }
    }
    result.push(current);
  }
  return { scenes: result, changes };
}

export const isPlanRepairable = (codes: readonly string[], list: readonly string[]) =>
  codes.some((code) => list.includes(code));
