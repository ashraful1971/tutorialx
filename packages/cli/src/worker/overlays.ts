import type { CompositionNode, FocusRegion, ScenePlan } from '@tutorialx/contracts';
import type { CaptureSceneResult, SceneTiming } from './stage-kit.js';

export interface FrameLayout {
  frameWidth: number;
  frameHeight: number;
  sourceWidth: number;
  sourceHeight: number;
  /** Zoom region in composition-frame units; null shows the whole recording. */
  crop: FocusRegion | null;
}

interface Point {
  x: number;
  y: number;
}
const clamp = (value: number, low = 0, high = 1) => Math.min(high, Math.max(low, value));

/** `contain`-fit placement of the recording inside the frame, as normalized frame coordinates. */
function containBox(layout: FrameLayout) {
  const sourceAspect = layout.sourceWidth / layout.sourceHeight;
  const frameAspect = layout.frameWidth / layout.frameHeight;
  return frameAspect >= sourceAspect
    ? { width: sourceAspect / frameAspect, height: 1 }
    : { width: 1, height: frameAspect / sourceAspect };
}

/** Scale/translate that the composition renderer applies for a crop (see `cropTransform`). */
export function cropParameters(crop: FocusRegion | null) {
  if (!crop) return null;
  const scale = Math.max(1, Math.min(8, 1 / Math.max(crop.width, crop.height)));
  return {
    scale,
    tx: 0.5 - (crop.x + crop.width / 2),
    ty: 0.5 - (crop.y + crop.height / 2),
  };
}

/** Maps a point in the recording (0..1) to the final frame (0..1), including contain-fit and crop. */
export function mapPoint(layout: FrameLayout, point: Point): Point {
  const box = containBox(layout);
  let x = (1 - box.width) / 2 + point.x * box.width;
  let y = (1 - box.height) / 2 + point.y * box.height;
  const crop = cropParameters(layout.crop);
  if (crop) {
    x = 0.5 + crop.scale * (x + crop.tx - 0.5);
    y = 0.5 + crop.scale * (y + crop.ty - 0.5);
  }
  return { x: clamp(x), y: clamp(y) };
}

export function mapRegion(layout: FrameLayout, region: FocusRegion): FocusRegion | null {
  const a = mapPoint(layout, { x: region.x, y: region.y });
  const b = mapPoint(layout, { x: region.x + region.width, y: region.y + region.height });
  const width = b.x - a.x;
  const height = b.y - a.y;
  if (width < 0.004 || height < 0.004) return null;
  return { x: a.x, y: a.y, width, height };
}

/** Portrait frames zoom on the plan's focus region; wider frames show the full recording. */
export function layoutFor(
  variant: { width: number; height: number },
  capture: CaptureSceneResult,
  focus: FocusRegion | null,
): FrameLayout {
  const base: FrameLayout = {
    frameWidth: variant.width,
    frameHeight: variant.height,
    sourceWidth: capture.width,
    sourceHeight: capture.height,
    crop: null,
  };
  if (!focus || variant.width >= variant.height) return base;
  return { ...base, crop: mapRegion(base, focus) };
}

const MIN_OVERLAY_US = 400_000;
const TRANSITION_US = 500_000;

/** Capture video plus cursor, focus ring and callouts for every verified step. */
export function captureNodes(input: {
  scene: ScenePlan;
  timing: SceneTiming;
  capture: CaptureSceneResult;
  layout: FrameLayout;
}): CompositionNode[] {
  const { scene, timing, capture, layout } = input;
  const range = { startUs: timing.startUs, endUs: timing.endUs };
  const sourceId = `node_${scene.id}`;
  const nodes: CompositionNode[] = [
    {
      id: sourceId,
      sceneId: scene.id,
      layer: 0,
      range,
      kind: 'capture',
      artifactId: capture.assetId,
      fit: 'contain',
      crop: layout.crop,
      sourceStartUs: 0,
      playbackRate: 1,
      masks: capture.masks,
    },
  ];
  let previous: Point | null = null;
  for (const [index, action] of capture.actions.entries()) {
    const start = Math.min(timing.endUs - 100_000, timing.startUs + action.startUs);
    const end = Math.min(
      timing.endUs,
      Math.max(start + MIN_OVERLAY_US, timing.startUs + action.endUs),
    );
    if (end <= start) continue;
    const overlay = { sceneId: scene.id, range: { startUs: start, endUs: end } };
    const interactive = action.interaction !== 'navigate' && action.interaction !== 'observe';
    if (action.focus && interactive) {
      const region = mapRegion(layout, action.focus);
      if (region)
        nodes.push({
          ...overlay,
          id: `${sourceId}_focus_${index + 1}`,
          layer: 1,
          kind: 'focus',
          sourceNodeId: sourceId,
          region,
          zoom: 1,
        });
    }
    if (action.cursor && interactive) {
      const to = mapPoint(layout, action.cursor);
      nodes.push({
        ...overlay,
        id: `${sourceId}_cursor_${index + 1}`,
        layer: 3,
        kind: 'cursor',
        sourceNodeId: sourceId,
        from: previous,
        to,
        click: action.click,
      });
      previous = to;
      if (action.interaction === 'click' || action.interaction === 'fill') {
        const text = action.description.replaceAll(/\s+/g, ' ').trim().slice(0, 90);
        if (text) {
          const width = 0.34;
          nodes.push({
            ...overlay,
            id: `${sourceId}_callout_${index + 1}`,
            layer: 2,
            kind: 'callout',
            sourceNodeId: sourceId,
            text,
            region: {
              x: clamp(to.x - width / 2, 0.02, 1 - width - 0.02),
              y: clamp(to.y - 0.12, 0.02, 0.9),
              width,
              height: 0.07,
            },
          });
        }
      }
    }
  }
  return nodes;
}

/** A dip-to-background fade or a wipe revealing the incoming scene, drawn as a timed overlay. */
export function transitionNode(input: {
  previous: ScenePlan;
  scene: ScenePlan;
  timing: SceneTiming;
}): CompositionNode | null {
  const { scene, previous, timing } = input;
  if (scene.transition === 'cut') return null;
  const durationUs = Math.min(TRANSITION_US, timing.endUs - timing.startUs);
  if (durationUs < 100_000) return null;
  return {
    id: `node_${scene.id}_transition`,
    sceneId: scene.id,
    layer: 1000,
    range: { startUs: timing.startUs, endUs: timing.startUs + durationUs },
    kind: 'transition',
    fromSceneId: previous.id,
    toSceneId: scene.id,
    style: scene.transition,
    durationUs,
  };
}
