import { readFile, rename } from 'node:fs/promises';
import { audibleRangeUs } from '@tutorialx/adapters';
import { runProcess } from './process.js';
import { StageFailure } from './stage-kit.js';

/** Fast for a narrator, still comfortable to follow. */
const WORDS_PER_SECOND = 3;
/** Below this the stretch itself starts to be heard. */
const SLOWEST_TEMPO = 0.84;

const digitsOf = (token: string) => token.match(/[1-9]/g)?.length ?? 0;

/** How many words a written token is when spoken: "35,000" is about three. */
export const spokenWords = (text: string): number =>
  (text.match(/\S*[\p{L}\p{N}]\S*/gu) ?? []).reduce(
    (sum, token) => sum + Math.max(1, digitsOf(token) + (token.match(/\d[,.]\d/g)?.length ?? 0)),
    0,
  );

/** Relative time a written word takes, with the breath after it. */
export const wordWeight = (token: string): number => {
  const letters = token.replace(/[^\p{L}\p{N}]/gu, '').length;
  const number = 5 * digitsOf(token) + 7 * (token.match(/\d[,.]\d/g)?.length ?? 0);
  const breath = /[.!?:]["')\]]*$/.test(token) ? 5 : /[,;]["')\]]*$/.test(token) ? 2 : 0;
  return Math.max(1, letters, number) + breath;
};

/** The tempo that brings a rushed take back to a narrator's pace; 1 leaves it alone. */
export function settledTempo(text: string, audibleSeconds: number, pace = 1): number {
  const words = spokenWords(text);
  if (words < 4 || audibleSeconds <= 0) return 1;
  const tempo = (WORDS_PER_SECOND * pace) / (words / audibleSeconds);
  return tempo > 0.96 ? 1 : Math.max(SLOWEST_TEMPO, Math.round(tempo * 100) / 100);
}

/** Slow a rushed take in place, keeping its pitch. Returns the tempo used. */
export async function settlePace(options: {
  path: string;
  text: string;
  pace: number;
  ffmpeg: string;
  signal: AbortSignal;
}): Promise<number> {
  const range = audibleRangeUs(await readFile(options.path));
  if (!range) return 1;
  const tempo = settledTempo(options.text, (range.endUs - range.startUs) / 1_000_000, options.pace);
  if (tempo === 1) return 1;
  const slowed = `${options.path}.slow.wav`;
  const run = await runProcess(
    options.ffmpeg,
    ['-hide_banner', '-nostdin', '-y', '-i', options.path, '-af', `atempo=${tempo}`].concat([
      '-c:a',
      'pcm_s16le',
      slowed,
    ]),
    { signal: options.signal },
  );
  if (run.exitCode !== 0)
    throw new StageFailure(
      'VOICE_PACING_FAILED',
      `Could not pace the take: ${run.stderr.slice(-400)}`,
    );
  await rename(slowed, options.path);
  return tempo;
}
