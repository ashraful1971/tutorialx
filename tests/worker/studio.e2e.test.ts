import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { makeVideo, readStudioState, reviseVideo } from '../../packages/cli/src/index.js';
import { fakeCrew } from '../fixtures/studio-model.js';

/**
 * The studio path with real browser previews, real narration, render, mix and checks. The crew is
 * scripted, so this proves the workflow, not the quality of a model's writing or design.
 */
const enabled = process.env.TUTORIALX_MEDIA_E2E === '1';
const root = await mkdtemp(join(tmpdir(), 'tutorialx-studio-e2e-'));
afterAll(() => rm(root, { recursive: true, force: true }));

it.skipIf(!enabled)(
  'researches, designs, renders, sends one scene back, delivers, and applies an owner note',
  async () => {
    const model = fakeCrew({
      aspect: 'portrait',
      facts: 12,
      finalReviews: ['revise', 'revise', 'approve'],
      order: {
        scenes: [
          {
            sceneId: 'opening',
            narration: 'Your kettle switches itself off, and nobody tells it to.',
            visualNote: null,
            remove: false,
          },
        ],
      },
    });
    const workspace = join(root, 'video');
    const made = await makeVideo({
      topic: 'How does a kettle know when to stop?',
      materials: [],
      workspace,
      voice: 'espeak-ng',
      model,
    });
    expect(made.status, made.message).toBe('finished');
    expect((await readdir(join(workspace, 'final'))).sort()).toEqual([
      'publish.md',
      'subtitles.srt',
      'subtitles.vtt',
      'thumbnail.jpg',
      'video.mp4',
    ]);
    const probe = spawnSync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'stream=codec_name,width,height', '-of', 'csv=p=0'].concat(
        join(workspace, 'final', 'video.mp4'),
      ),
      { encoding: 'utf8' },
    ).stdout;
    expect(probe).toContain('h264,1080,1920');
    expect(probe).toContain('aac');
    const first = await readStudioState(workspace);
    expect(first?.finalReviews).toHaveLength(2);
    expect(first?.production?.notes.join()).toContain('Still open after the final review');
    const page = await readFile(made.overview, 'utf8');
    expect(page).toContain('../final/video.mp4');
    expect(page).toContain('Dropped an unsupported fact');

    const before = model.calls.length;
    const revised = await reviseVideo({ workspace, model, feedback: 'Start with "your kettle".' });
    expect(revised.status, revised.message).toBe('finished');
    expect((await readStudioState(workspace))?.production?.notes.join()).not.toContain(
      'Still open',
    );
    expect(await readFile(join(workspace, 'final', 'subtitles.srt'), 'utf8')).toContain(
      'Your kettle',
    );
    // The picture still fits the new words, so no designer was called.
    expect(model.calls.slice(before).map((call) => call.role)).toEqual([
      'post-supervisor',
      'final-reviewer',
      'publicist',
    ]);
  },
  600_000,
);
