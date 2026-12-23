import type { CompositionGraph } from '@tutorialx/contracts';
import { expect, it } from 'vitest';
import {
  renderSlots,
  rendersByScene,
  splitByScene,
} from '../../packages/cli/src/worker/scene-render.js';

const node = (kind: string, sceneId: string, startUs: number, endUs: number) => ({
  id: `${kind}_${sceneId}`,
  kind,
  sceneId,
  layer: 0,
  range: { startUs, endUs },
});
const graph = {
  durationUs: 9_700_000,
  assetIds: [],
  nodes: [
    node('markup', 'a', 0, 4_510_001),
    node('markup', 'b', 4_510_001, 7_000_000),
    node('transition', 'b', 4_510_001, 4_910_001),
    node('capture', 'c', 7_000_000, 9_700_000),
    node('focus', 'c', 8_000_000, 9_000_000),
  ],
} as unknown as CompositionGraph;
const scenes = [
  { sceneId: 'a', startUs: 0 },
  { sceneId: 'b', startUs: 4_510_001 },
  { sceneId: 'c', startUs: 7_000_000 },
];

it('starts every scene at zero and keeps the exact number of frames', () => {
  const parts = splitByScene(graph, scenes, 30);
  expect(parts.map((part) => part.frames)).toEqual([135, 75, 81]);
  expect(parts.reduce((sum, part) => sum + part.frames, 0)).toBe(291);
  expect(parts[1]!.graph.nodes.map((item) => item.range)).toEqual([
    { startUs: 0, endUs: 2_500_000 },
    { startUs: 0, endUs: 400_000 },
  ]);
  expect(parts[2]!.graph.nodes[1]!.range).toEqual({ startUs: 1_000_000, endUs: 2_000_000 });
});

it('is used only for designed videos, and stays within the machine', () => {
  expect(rendersByScene(graph)).toBe(true);
  expect(rendersByScene({ ...graph, nodes: graph.nodes.slice(3) })).toBe(false);
  expect(renderSlots(1, 2 ** 34)).toBe(1);
  expect(renderSlots(4, 2 ** 34)).toBe(3);
  expect(renderSlots(64, 2 ** 38)).toBe(6);
});
