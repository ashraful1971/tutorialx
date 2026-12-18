/**
 * Small trusted Remotion template pack. It is declarative-data driven: the adapter writes
 * `props.json` from the approved timeline and these files only draw that data. The pack uses
 * plain ES modules and `React.createElement` so no JSX/TypeScript build step is required.
 */
export const REMOTION_PACK_VERSION = '1.0.0';

const entry = `import React from 'react';
import { registerRoot, Composition } from 'remotion';
import { Main } from './scenes.js';

const Root = () =>
  React.createElement(Composition, {
    id: 'main',
    component: Main,
    durationInFrames: 30,
    fps: 30,
    width: 1280,
    height: 720,
    defaultProps: {},
    calculateMetadata: ({ props }) => ({
      durationInFrames: props.durationInFrames ?? 30,
      fps: props.fps ?? 30,
      width: props.width ?? 1280,
      height: props.height ?? 720,
    }),
  });
registerRoot(Root);
`;

const scenes = `import React from 'react';
import {
  AbsoluteFill,
  Audio,
  Img,
  OffthreadVideo,
  Sequence,
  interpolate,
  staticFile,
  useCurrentFrame,
} from 'remotion';

const h = React.createElement;
const box = (r) => ({ position: 'absolute', left: r.x, top: r.y, width: r.width, height: r.height });

function Media({ clip, rect, masks, transform }) {
  const style = { width: '100%', height: '100%', objectFit: clip.fit === 'cover' ? 'cover' : 'fill' };
  const media =
    clip.type === 'image'
      ? h(Img, { src: staticFile(clip.file), style })
      : h(OffthreadVideo, {
          src: staticFile(clip.file),
          startFrom: clip.sourceStartFrame,
          playbackRate: clip.playbackRate,
          muted: true,
          style,
        });
  return h(
    'div',
    { style: { ...box(rect), overflow: 'hidden' } },
    h('div', { style: { width: '100%', height: '100%', transformOrigin: 'center', transform } }, media,
      ...masks.map((m, i) =>
        h('div', {
          key: i,
          style: {
            position: 'absolute',
            left: m.x * 100 + '%',
            top: m.y * 100 + '%',
            width: m.width * 100 + '%',
            height: m.height * 100 + '%',
            background: '#000',
          },
        }),
      ),
    ),
  );
}

function Diagram({ visual, rect, brand }) {
  const count = visual.nodes.length;
  const columns = Math.min(count, 4);
  const rows = Math.ceil(count / columns);
  const gap = 24;
  const cellW = (rect.width - gap * (columns + 1)) / columns;
  const cellH = Math.min(120, (rect.height - gap * (rows + 1)) / rows);
  return h(
    'div',
    { style: box(rect) },
    ...visual.nodes.map((node, i) =>
      h(
        'div',
        {
          key: node.id,
          style: {
            position: 'absolute',
            left: gap + (i % columns) * (cellW + gap),
            top: gap + Math.floor(i / columns) * (cellH + gap),
            width: cellW,
            height: cellH,
            border: '3px solid ' + brand.primaryColor,
            borderRadius: 12,
            color: '#fff',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            textAlign: 'center',
            padding: 8,
            fontSize: 28,
            boxSizing: 'border-box',
          },
        },
        node.label,
      ),
    ),
  );
}

function SceneView({ scene, layout, brand, durationInFrames }) {
  const frame = useCurrentFrame();
  const enter = scene.transition === 'cut' ? 1 : interpolate(frame, [0, 12], [0, 1], { extrapolateRight: 'clamp' });
  const slide = scene.transition === 'slide' ? (1 - enter) * 60 : 0;
  const visual = scene.visual;
  const content = layout.contentRegion;
  let body = null;
  if (visual.kind === 'text')
    body = h(
      'div',
      { style: { ...box(content), color: '#fff', display: 'flex', flexDirection: 'column', justifyContent: 'center' } },
      h('div', { style: { fontSize: Math.round(content.height * 0.16), fontWeight: 700 } }, visual.headline),
      h('div', { style: { fontSize: Math.round(content.height * 0.08), marginTop: 16, opacity: 0.85 } }, visual.body),
    );
  else if (visual.kind === 'diagram') body = h(Diagram, { visual, rect: content, brand });
  else if (scene.clip)
    body = h(Media, {
      clip: scene.clip,
      rect: scene.mediaRect ?? content,
      masks: scene.masks ?? [],
      transform: scene.focusTransform
        ? 'translate(' + scene.focusTransform.translateX * 100 + '%,' + scene.focusTransform.translateY * 100 + '%) scale(' + scene.focusTransform.scale + ')'
        : undefined,
    });
  return h(
    AbsoluteFill,
    { style: { opacity: enter, transform: 'translateX(' + slide + 'px)' } },
    h('div', { style: { ...box(layout.titleRegion), color: brand.primaryColor, fontSize: Math.round(layout.titleRegion.height * 0.55), fontWeight: 700, display: 'flex', alignItems: 'center', overflow: 'hidden' } }, scene.title),
    body,
  );
}

function Captions({ captions, layout }) {
  const frame = useCurrentFrame();
  const cue = captions.cues.find((c) => frame >= c.startFrame && frame < c.endFrame);
  if (!cue || !layout.captionRegion) return null;
  return h(
    'div',
    {
      style: {
        ...box(layout.captionRegion),
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        textAlign: 'center',
        color: captions.style.color,
        background: captions.style.backgroundColor,
        fontSize: captions.style.fontSize,
        fontFamily: captions.style.fontFamily + ', sans-serif',
        overflow: 'hidden',
      },
    },
    cue.text,
  );
}

export function Main(props) {
  if (!props.scenes) return h(AbsoluteFill, { style: { background: '#000' } });
  const { brand, layout } = props;
  return h(
    AbsoluteFill,
    { style: { background: '#0b1020', fontFamily: brand.fontFamily + ', sans-serif' } },
    ...props.scenes.map((scene) =>
      h(
        Sequence,
        { key: scene.id, from: scene.startFrame, durationInFrames: scene.endFrame - scene.startFrame },
        h(SceneView, { scene, layout, brand, durationInFrames: scene.endFrame - scene.startFrame }),
      ),
    ),
    ...props.audio.map((clip) =>
      h(
        Sequence,
        { key: clip.id, from: clip.startFrame, durationInFrames: clip.endFrame - clip.startFrame },
        h(Audio, { src: staticFile(clip.file), startFrom: clip.sourceStartFrame, volume: clip.volume, playbackRate: clip.playbackRate }),
      ),
    ),
    props.captions ? h(Captions, { captions: props.captions, layout }) : null,
  );
}
`;

/** Deterministic path -> content map for the maintained pack. */
export function remotionTemplatePack(): Readonly<Record<string, string>> {
  return {
    'package.json': `${JSON.stringify({ name: 'tutorialx-remotion-pack', private: true, type: 'module', version: REMOTION_PACK_VERSION })}\n`,
    'src/index.js': entry,
    'src/scenes.js': scenes,
  };
}

/** Maintained template IDs map one-to-one to the HyperFrames common templates. */
export const REMOTION_TEMPLATE_IDS = [
  'tutorial_branded',
  'explainer_branded',
  'reel_branded',
] as const;
