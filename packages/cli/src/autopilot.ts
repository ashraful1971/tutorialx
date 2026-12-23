import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { runProcess } from './worker/process.js';

/**
 * A gentle synthesized pad (A minor triad, slow tremolo, low-passed) so `--music auto` works with
 * no assets. It is generated with ffmpeg, royalty-free by construction, and deliberately plain.
 */
export async function generateMusicBed(directory: string, seconds = 60): Promise<string> {
  await mkdir(directory, { recursive: true });
  const target = join(directory, 'auto_music_bed.wav');
  const ffmpeg = process.env.TUTORIALX_FFMPEG ?? 'ffmpeg';
  const tone = (frequency: number) =>
    `sine=frequency=${frequency}:sample_rate=44100:duration=${seconds}`;
  const run = await runProcess(
    ffmpeg,
    [
      '-hide_banner',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      tone(220),
      '-f',
      'lavfi',
      '-i',
      tone(261.63),
      '-f',
      'lavfi',
      '-i',
      tone(329.63),
      '-filter_complex',
      `[0][1][2]amix=inputs=3:normalize=1,tremolo=f=0.25:d=0.35,lowpass=f=1200,afade=t=in:d=3,afade=t=out:st=${seconds - 3}:d=3,volume=0.6,aformat=channel_layouts=stereo`,
      target,
    ],
    { signal: new AbortController().signal },
  );
  if (run.exitCode !== 0)
    throw new Error(`Could not synthesize the music bed: ${run.stderr.slice(-300)}`);
  return target;
}

/** Aspect choice when the user does not give one: short-form wording means portrait. */
export function autoAspect(topic: string): 'landscape' | 'portrait' {
  return /\b(reel|shorts?|tiktok|story|stories|vertical|portrait|phone)\b/i.test(topic)
    ? 'portrait'
    : 'landscape';
}
