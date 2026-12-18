// Tiny helpers shared by the friendly examples: generated placeholder images and the CLI runner.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const cli = join(root, 'packages', 'cli', 'dist', 'bin.js');
export const workspaceFrom = (argument) =>
  resolve(argument ?? mkdtempSync(join(tmpdir(), 'tutorialx-example-')));

export function makeMaterials(directory, names) {
  mkdirSync(directory, { recursive: true });
  const palette = ['0xdbe7ff', '0xfff0d6', '0xe2f5e9'];
  names.forEach(({ name, text }, index) => {
    const result = spawnSync(
      'ffmpeg',
      [
        '-y',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        `color=c=${palette[index % palette.length]}:s=1280x720`,
        '-vf',
        'drawbox=x=160:y=160:w=960:h=400:color=0x176bff@0.85:t=fill,drawbox=x=220:y=220:w=840:h=280:color=white@0.9:t=fill',
        '-frames:v',
        '1',
        join(directory, `${name}.png`),
      ],
      { encoding: 'utf8' },
    );
    if (result.status !== 0) throw new Error(`ffmpeg failed: ${result.stderr}`);
    writeFileSync(join(directory, `${name}.txt`), `${text}\n`);
  });
}

export function createVideoCli(args, options = {}) {
  const result = spawnSync('node', [cli, 'video', 'create', '--json', ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
  process.stderr.write(result.stderr);
  if (result.status !== 0) throw new Error(`video create failed:\n${result.stdout.slice(-3000)}`);
  return JSON.parse(result.stdout).data;
}
