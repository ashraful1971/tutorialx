import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe.skipIf(spawnSync('espeak-ng', ['--version']).status !== 0)('local speech example', () => {
  it('generates narration WAV and consistent SRT/VTT captions with espeak-ng', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tutorialx-local-speech-example-'));
    roots.push(root);
    const output = join(root, 'output');
    const code = await new Promise<number | null>((accept, reject) => {
      const child = spawn(
        process.execPath,
        [
          resolve('examples/narration/local-speech.mjs'),
          'espeak-ng',
          resolve('examples/narration/local-speech.json'),
          output,
        ],
        { stdio: 'ignore' },
      );
      child.once('error', reject);
      child.once('close', accept);
    });
    expect(code).toBe(0);
    expect((await readFile(join(output, 'narration.wav'))).toString('ascii', 0, 4)).toBe('RIFF');
    expect(await readFile(join(output, 'captions.srt'), 'utf8')).toContain('Welcome to TutorialX');
    expect(await readFile(join(output, 'captions.vtt'), 'utf8')).toMatch(/^WEBVTT/);
  }, 60_000);
});
