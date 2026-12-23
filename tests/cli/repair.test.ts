import type { JsonObject } from '@tutorialx/contracts';
import { describe, expect, it } from 'vitest';
import { autoAspect } from '../../packages/cli/src/autopilot.js';
import { repairPlanScenes } from '../../packages/cli/src/repair.js';
import { lumaContrastRatio, REVIEW_LIMITS } from '../../packages/cli/src/reviewer.js';

const scene = (id: string, narration: string, visual: JsonObject): JsonObject => ({
  id,
  title: id,
  narration,
  intent: id,
  evidenceIds: ['evidence_brief'],
  visual,
  estimatedDurationUs: 10_000_000,
  transition: 'fade',
  variantFraming: {},
});
const long = Array.from(
  { length: 12 },
  (_, i) => `Sentence number ${i + 1} says something useful here.`,
).join(' ');

describe('plan repair', () => {
  it('splits over-long narration into two scenes that keep every word', () => {
    const scenes = [scene('scene_a', long, { kind: 'text', headline: 'A', body: '' })];
    const fixed = repairPlanScenes(scenes, [
      { code: 'SCENE_NARRATION_TOO_LONG', sceneId: 'scene_a' },
    ]);
    expect(fixed.scenes.map((item) => item.id)).toEqual(['scene_a', 'scene_a_b']);
    expect(`${fixed.scenes[0]!.narration} ${fixed.scenes[1]!.narration}`).toBe(long);
    expect(fixed.scenes[1]!.transition).toBe('cut');
    expect(fixed.changes[0]).toMatch(/split/);
    expect(
      Number(fixed.scenes[0]!.estimatedDurationUs) + Number(fixed.scenes[1]!.estimatedDurationUs),
    ).toBe(10_000_000);
  });

  it('cuts dense on-screen text to a readable size', () => {
    const body = Array.from(
      { length: 8 },
      (_, i) => `• point ${i} has quite a few extra words in it`,
    ).join('\n');
    const fixed = repairPlanScenes(
      [
        scene('scene_b', 'Short narration here today.', {
          kind: 'text',
          headline: 'A very long headline that goes on and on and on forever',
          body,
        }),
      ],
      [{ code: 'ONSCREEN_TEXT_TOO_DENSE', sceneId: 'scene_b' }],
    );
    const visual = fixed.scenes[0]!.visual as { headline: string; body: string };
    expect(visual.body.split('\n').length).toBeLessThanOrEqual(3);
    expect(visual.headline.split(' ').length).toBeLessThanOrEqual(8);
    expect(fixed.changes[0]).toMatch(/shortened/);
  });

  it('leaves untouched scenes alone and reports nothing when it cannot help', () => {
    const scenes = [scene('scene_c', 'Short.', { kind: 'image', assetId: 'x', fit: 'contain' })];
    expect(
      repairPlanScenes(scenes, [{ code: 'SCENE_NARRATION_TOO_LONG', sceneId: 'scene_c' }]),
    ).toEqual({ scenes, changes: [] });
    expect(
      repairPlanScenes(scenes, [{ code: 'ONSCREEN_TEXT_TOO_DENSE', sceneId: 'other' }]).changes,
    ).toEqual([]);
  });
});

describe('mechanical reviewer helpers', () => {
  it('computes a contrast ratio from luma extremes', () => {
    expect(lumaContrastRatio(16, 235)).toBeGreaterThan(REVIEW_LIMITS.minContrastRatio);
    expect(lumaContrastRatio(200, 215)).toBeLessThan(REVIEW_LIMITS.minContrastRatio);
  });

  it('chooses portrait for short-form wording', () => {
    expect(autoAspect('A 30 second TikTok reel about tea')).toBe('portrait');
    expect(autoAspect('A tour of the dashboard')).toBe('landscape');
  });
});
