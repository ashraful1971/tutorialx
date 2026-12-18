#!/usr/bin/env node
// Hermetic stand-in for the HyperFrames CLI used by worker tests. It implements only `check` and
// `render`, producing a real H.264 file with ffmpeg at the composition's declared size/duration.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const [command, directory, ...rest] = process.argv.slice(2);
if (command === '--version') {
  console.log('0.9.70');
  process.exit(0);
}
if (command === 'check') {
  console.log(JSON.stringify({ ok: true, lint: { findings: [] } }));
  process.exit(0);
}
const html = readFileSync(join(directory, 'index.html'), 'utf8');
const duration = Number(
  /data-composition-id="root"[^>]*data-duration="([0-9.]+)"/.exec(html)?.[1] ??
    /data-duration="([0-9.]+)"/.exec(html)?.[1] ??
    3,
);
const width = Number(/width:\s*(\d+)px/.exec(html)?.[1] ?? 640);
const height = Number(/height:\s*(\d+)px/.exec(html)?.[1] ?? 360);
const output = rest[rest.indexOf('--output') + 1];
if (process.env.FAKE_RENDER_SLEEP)
  await new Promise((resolve) => setTimeout(resolve, Number(process.env.FAKE_RENDER_SLEEP) * 1000));
const color = process.env.FAKE_RENDER_COLOR ?? '0xf4f6fb';
const result = spawnSync(
  'ffmpeg',
  [
    '-y',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    `color=c=${color}:s=${width}x${height}:r=30:d=${duration}`,
    // A visible block keeps frames non-blank for reviewers; FAKE_RENDER_COLOR=black stays black.
    ...(color === 'black'
      ? []
      : [
          '-vf',
          `drawbox=x=${width / 8}:y=${height / 4}:w=${width / 2}:h=${height / 4}:color=0x176bff:t=fill,hue=h=n*6`,
        ]),
    '-pix_fmt',
    'yuv420p',
    '-c:v',
    'libx264',
    output,
  ],
  { encoding: 'utf8' },
);
process.exit(result.status ?? 1);
