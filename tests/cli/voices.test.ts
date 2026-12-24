import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVideo } from '../../packages/cli/src/video.js';
import { namedVoicePath, voiceSampleAt } from '../../packages/cli/src/voices.js';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'tutorialx-voices-'));
  vi.stubEnv('TUTORIALX_VOICES_DIR', join(root, 'voices'));
  vi.stubEnv('TUTORIALX_CHATTERBOX_MODEL_DIR', '');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});
const create = (options: object) =>
  createVideo({
    workspace: join(root, 'workspace'),
    topic: 'How to rename a file',
    materials: [],
    voice: 'ashraful',
    ...options,
  });

describe('named voices', () => {
  it('stops before any work when the private recording or the model is missing', async () => {
    await expect(create({})).rejects.toThrow('The ashraful voice needs --chatterbox-model-dir');
    await expect(create({ chatterboxModelDir: root })).rejects.toThrow(
      `private recording at ${namedVoicePath('ashraful')}`,
    );
    await expect(create({ chatterboxModelDir: root, language: 'bn-BD' })).rejects.toThrow(
      'English only',
    );
  });

  it('pins the recording by digest and accepts only WAV', async () => {
    await mkdir(join(root, 'voices'));
    const path = namedVoicePath('ashraful');
    await writeFile(path, 'RIFF one');
    const first = await voiceSampleAt(path);
    await writeFile(path, 'RIFF two');
    expect((await voiceSampleAt(path)).sha256).not.toBe(first.sha256);
    await writeFile(path, 'ID3');
    await expect(voiceSampleAt(path)).rejects.toThrow('must be a WAV file');
  });
});
