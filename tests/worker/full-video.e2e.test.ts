import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';

/**
 * M2 integration gate: real HyperFrames render, real narration audio, real ffprobe. It needs
 * ffmpeg, espeak-ng, a Chromium HyperFrames can use, and network access for `npx hyperframes`, so it
 * runs only when TUTORIALX_MEDIA_E2E=1 (see docs/full-video.md).
 */
const enabled = process.env.TUTORIALX_MEDIA_E2E === '1';
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

interface VideoReport {
  streams: string[];
  durationSeconds: number;
  files: string[];
  video: string;
}
const filesOf = (report: VideoReport) => report.files.sort();
const PACKAGE_FILES = [
  'attribution.txt',
  'manifest.json',
  'quality.json',
  'subtitles.srt',
  'subtitles.vtt',
  'thumbnail.jpg',
  'video.mp4',
];

it.skipIf(!enabled)(
  'video create turns materials and a topic into a checked MP4 with synthesized narration',
  async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'tutorialx-m2-'));
    roots.push(workspace);
    const result = spawnSync('node', [resolve('examples/full-video/run.mjs'), workspace], {
      encoding: 'utf8',
      timeout: 600_000,
    });
    expect(result.status, result.stderr.slice(-3000)).toBe(0);
    const report = JSON.parse(result.stdout) as VideoReport;
    expect(report.streams).toEqual(['video:h264', 'audio:aac']);
    expect(report.durationSeconds).toBeGreaterThan(10);
    expect(filesOf(report)).toEqual(PACKAGE_FILES);
  },
  660_000,
);

it.skipIf(!enabled)(
  'keeps the supplied-narration path working with real audio and an independent review',
  async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'tutorialx-supplied-'));
    roots.push(workspace);
    const result = spawnSync(
      'node',
      [resolve('examples/full-video/supplied-audio.mjs'), workspace],
      {
        encoding: 'utf8',
        timeout: 600_000,
      },
    );
    expect(result.status, result.stderr.slice(-3000)).toBe(0);
    const report = JSON.parse(result.stdout) as VideoReport;
    expect(report.streams).toEqual(['video:h264', 'audio:aac']);
    expect(report.durationSeconds).toBeGreaterThan(20);
    expect(filesOf(report)).toEqual(PACKAGE_FILES);
  },
  660_000,
);

it.skipIf(!enabled || !process.env.TUTORIALX_CHROMIUM)(
  'records a scripted browser flow into the video with cursor, focus and transitions',
  async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'tutorialx-capture-'));
    roots.push(workspace);
    const result = spawnSync('node', [resolve('examples/full-video/capture-demo.mjs'), workspace], {
      encoding: 'utf8',
      timeout: 600_000,
    });
    expect(result.status, result.stderr.slice(-3000)).toBe(0);
    const report = JSON.parse(result.stdout) as VideoReport;
    expect(report.streams).toEqual(['video:h264', 'audio:aac']);
    expect(filesOf(report)).toEqual(PACKAGE_FILES);
  },
  660_000,
);

it.skipIf(!enabled || !process.env.TUTORIALX_CHROMIUM)(
  'records the WordPress plugin fixture into a narrated, checked video',
  async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'tutorialx-wordpress-'));
    roots.push(workspace);
    const result = spawnSync(
      'node',
      [resolve('examples/full-video/wordpress-demo.mjs'), workspace],
      { encoding: 'utf8', timeout: 600_000 },
    );
    expect(result.status, result.stderr.slice(-3000)).toBe(0);
    const report = JSON.parse(result.stdout) as VideoReport;
    expect(report.streams).toEqual(['video:h264', 'audio:aac']);
    expect(filesOf(report)).toEqual(PACKAGE_FILES);
  },
  660_000,
);

it.skipIf(!enabled)(
  'survives a killed worker and cancellation against the real renderer',
  async () => {
    for (const drill of ['recover', 'cancel']) {
      const workspace = await mkdtemp(join(tmpdir(), `tutorialx-${drill}-`));
      roots.push(workspace);
      const result = spawnSync(
        'node',
        [resolve('examples/full-video/drills.mjs'), drill, workspace],
        {
          encoding: 'utf8',
          timeout: 600_000,
          maxBuffer: 32 * 1024 * 1024,
        },
      );
      expect(result.status, result.stderr.slice(-3000)).toBe(0);
      const report = JSON.parse(result.stdout) as {
        final?: { lifecycle: string };
        job?: { lifecycle: string };
        attempts: { stage: string; status: string; code: string | null }[];
      };
      if (drill === 'recover') {
        expect(report.final?.lifecycle).toBe('finished');
        expect(report.attempts.filter((item) => item.stage === 'render')).toHaveLength(1);
        expect(
          report.attempts
            .filter((item) => item.stage === 'finalize')
            .map((item) => item.code ?? item.status),
        ).toEqual(['WORKER_INTERRUPTED', 'succeeded']);
      } else {
        expect(report.job?.lifecycle).toBe('cancelled');
        expect(report.attempts.at(-1)).toMatchObject({ stage: 'render', status: 'cancelled' });
      }
    }
  },
  1_300_000,
);
