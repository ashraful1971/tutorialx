import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** How a named personal voice is rendered. Only settings live here: this repository is public. */
interface NamedVoice {
  name: string;
  exaggeration: number;
  cfgWeight: number;
  accentBlend: number;
}

export type NamedVoiceId = 'ashraful';

/** Personal voices picked with `--voice NAME`. They are never a default. */
export const NAMED_VOICES: Readonly<Record<NamedVoiceId, NamedVoice>> = {
  ashraful: { name: 'Ashraful', exaggeration: 0.5, cfgWeight: 0.5, accentBlend: 0.65 },
};

export const isNamedVoice = (voice: string): voice is NamedVoiceId =>
  Object.hasOwn(NAMED_VOICES, voice);

/** Private folder with one `<voice>.wav` recording per named voice. */
export const voicesDirectory = (): string =>
  resolve(process.env.TUTORIALX_VOICES_DIR || join(homedir(), '.tutorialx', 'voices'));

export const namedVoicePath = (voice: NamedVoiceId): string =>
  join(voicesDirectory(), `${voice}.wav`);

/** Pin a reference WAV by digest, so replacing it can never reuse audio in the old voice. */
export async function voiceSampleAt(
  path: string,
  missing = `The voice sample could not be read: ${path}`,
): Promise<{ path: string; sha256: string }> {
  const bytes = await readFile(path).catch(() => {
    throw new Error(missing);
  });
  if (bytes.toString('latin1', 0, 4) !== 'RIFF')
    throw new Error(
      `${path} must be a WAV file. Convert it with runtimes/speech/chatterbox/try_voice.py (see docs/local-speech.md).`,
    );
  return { path, sha256: createHash('sha256').update(bytes).digest('hex') };
}
