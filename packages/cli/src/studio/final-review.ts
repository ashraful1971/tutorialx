import { mkdir, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { contactSheet } from '@tutorialx/adapters';
import { type FinalReview, finalReviewSchema } from '@tutorialx/contracts';
import { runProcess } from '../worker/process.js';
import type { ReviewBrief } from '../worker/review.js';
import { type Crew, pooled } from './crew.js';
import type { Production } from './preproduction.js';

const SCENES_PER_SHEET = 5;

/** Show the finished cut to the final reviewer: real frames, real timings, the original brief. */
export async function reviewFinalCut(
  crew: Crew,
  production: Production,
  jobDirectory: string,
  earlier: FinalReview | null,
): Promise<FinalReview> {
  const root = join(jobDirectory, 'work', 'review', 'current');
  const variantId = (await readdir(root)).sort()[0]!;
  const brief = JSON.parse(
    await readFile(join(root, variantId, 'brief.json'), 'utf8'),
  ) as ReviewBrief;
  const directory = join(crew.directory, 'final-cut');
  await mkdir(directory, { recursive: true });
  const ffmpeg = process.env.TUTORIALX_FFMPEG ?? 'ffmpeg';
  let size = { width: 1920, height: 1080 };
  if (variantId === 'portrait') size = { width: 1080, height: 1920 };
  const rows = await pooled(brief.scenes, 3, async (scene) => {
    const seconds = (scene.range.endUs - scene.range.startUs) / 1_000_000;
    const frames = await pooled([0.12, 0.5, 0.93], 1, async (part, index) => {
      const path = join(directory, `${scene.sceneId}.${index}.jpg`);
      const run = await runProcess(
        ffmpeg,
        [
          '-v',
          'error',
          '-nostdin',
          '-y',
          '-ss',
          (seconds * part).toFixed(2),
          '-i',
          join(jobDirectory, scene.files.clip),
          '-frames:v',
          '1',
          '-vf',
          'scale=iw/2:-2',
          path,
        ],
        { signal: new AbortController().signal },
      );
      if (run.exitCode !== 0)
        throw new Error(`Could not read a frame of ${scene.sceneId}: ${run.stderr.slice(-200)}`);
      return path;
    });
    return { label: scene.sceneId, frames };
  });
  const sheets: string[] = [];
  for (let at = 0; at < rows.length; at += SCENES_PER_SHEET)
    sheets.push(
      await contactSheet(
        rows.slice(at, at + SCENES_PER_SHEET),
        join(directory, `sheet-${at / SCENES_PER_SHEET + 1}.jpg`),
        size,
      ),
    );
  const ids = new Set(production.script.scenes.map((scene) => scene.id));
  const timings = brief.scenes.map((scene) => {
    const seconds = (scene.range.endUs - scene.range.startUs) / 1_000_000;
    return {
      sceneId: scene.sceneId,
      start: Number((scene.range.startUs / 1_000_000).toFixed(1)),
      seconds: Number(seconds.toFixed(1)),
      wordsPerSecond: Number(
        (scene.narration.split(/\s+/).filter(Boolean).length / seconds).toFixed(1),
      ),
      narration: scene.narration,
    };
  });
  const { successCriteria } = production.brief;
  return crew.assign({
    role: 'final-reviewer',
    about: earlier ? 'second look at the cut' : 'finished cut',
    schema: finalReviewSchema,
    images: sheets,
    user: [
      `BRIEF: ${JSON.stringify({ title: production.brief.title, audience: production.brief.audience, viewerNeed: production.brief.viewerNeed, coreMessage: production.brief.coreMessage, hookStrategy: production.brief.hookStrategy, targetSeconds: production.brief.targetSeconds, callToAction: production.brief.callToAction })}`,
      `SUCCESS CRITERIA:\n${successCriteria.map((item) => `- ${item}`).join('\n')}`,
      `THE CUT (measured):\n${timings.map((item) => JSON.stringify(item)).join('\n')}`,
      earlier
        ? `YOUR EARLIER NOTES (check that they were addressed; do not open new minor points):\n${JSON.stringify(earlier.notes.filter((note) => note.severity === 'must-fix'))}`
        : '',
    ]
      .filter(Boolean)
      .join('\n\n'),
    check: (review) => {
      const issues = review.notes
        .filter((note) => !ids.has(note.sceneId))
        .map((note) => `Notes may only name designed scenes; ${note.sceneId} is not one.`);
      const blocking = review.notes.some((note) => note.severity === 'must-fix');
      if (blocking !== (review.verdict === 'revise'))
        issues.push('verdict must be "revise" exactly when a must-fix note exists.');
      if (review.criteria.length !== successCriteria.length)
        issues.push('Answer every success criterion once.');
      return issues;
    },
  });
}
