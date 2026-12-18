import { fingerprintJson } from '@tutorialx/adapters';
import { computeStageLineage, diffStageLineage } from '@tutorialx/core';
import { describe, expect, it } from 'vitest';
import { lineageInputs, lineageModel } from '../fixtures/lineage.js';

/**
 * Lineage-level M3 evidence. A counting executor re-runs only the stages the lineage diff reports
 * as changed, so zero new capture/voice calls is a property of the invalidation contract. It is not
 * a recorded end-to-end production run (task 11.6/12.x own that).
 */
const stages = [
  'research',
  'plan',
  'capture',
  'voice',
  'alignment',
  'timeline',
  'framing',
  'composition',
  'render',
  'quality',
  'delivery',
];

function rerun(edit: (model: ReturnType<typeof lineageModel>) => void) {
  const original = lineageModel();
  const next = structuredClone(original);
  edit(next);
  const diff = diffStageLineage(
    computeStageLineage(lineageInputs(original), fingerprintJson),
    computeStageLineage(lineageInputs(next), fingerprintJson),
    fingerprintJson,
  );
  const calls: Record<string, number> = Object.fromEntries(stages.map((stage) => [stage, 1]));
  for (const stage of diff.changed) calls[stage] = (calls[stage] ?? 0) + 1;
  return { diff, calls };
}

describe('M3 swaps keep unaffected expensive stages', () => {
  it('regenerates a caption style with zero new capture, narration, or alignment calls', () => {
    const { diff, calls } = rerun((model) => {
      model.settings.captions.style.fontSize = 64;
      model.settings.captions.style.color = '#ffee00';
    });
    expect(diff.changed).toEqual(['composition', 'delivery', 'quality', 'render']);
    expect([calls.capture, calls.voice, calls.alignment, calls.research, calls.plan]).toEqual([
      1, 1, 1, 1, 1,
    ]);
  });

  it('swaps HyperFrames for Remotion by re-rendering only render and its consumers', () => {
    const { diff, calls } = rerun((model) => {
      model.settings.providers.renderer = {
        id: 'remotion',
        version: '1.0.0',
        config: { quality: 'standard', maxOutputBytes: 1 },
        credentialRef: null,
      };
    });
    expect(diff.changed).toEqual(['delivery', 'quality', 'render']);
    expect(diff.reasons.render).toContain('provider');
    expect([calls.capture, calls.voice, calls.composition, calls.timeline]).toEqual([1, 1, 1, 1]);
  });

  it('swaps the voice provider without recapturing the browser', () => {
    const { diff, calls } = rerun((model) => {
      model.settings.providers.voice = {
        id: 'sample-local-voice',
        version: '1.0.0',
        config: { model: 'local' },
        credentialRef: null,
      };
    });
    expect(diff.changed).toContain('voice');
    expect(diff.changed).not.toContain('capture');
    expect(calls.capture).toBe(1);
  });
});
