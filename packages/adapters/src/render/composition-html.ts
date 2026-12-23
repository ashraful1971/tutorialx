import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { CompositionGraph, CompositionNode, FocusRegion } from '@tutorialx/contracts';
import { compileMotionScene } from '@tutorialx/core';
import { libraryFontFaces } from './font-library.js';

export interface CompositionTheme {
  brandName: string;
  primaryColor: string;
  fontFamily: string;
}

export interface CompositionDocumentInput {
  graph: CompositionGraph;
  /** Staged project-relative path for every artifact referenced by graph nodes. */
  assetPaths: Readonly<Record<string, string>>;
  theme: CompositionTheme;
}

const escapeHtml = (value: string) =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
const seconds = (microseconds: number) => (microseconds / 1_000_000).toFixed(6);
const color = (value: string) => (/^#[0-9a-fA-F]{6}$/.test(value) ? value : '#176bff');
const font = (value: string) => value.replaceAll(/[^A-Za-z0-9 ,_-]/g, '');

function timed(node: CompositionNode, track: number) {
  return `id="${escapeHtml(node.id)}" data-start="${seconds(node.range.startUs)}" data-duration="${seconds(node.range.endUs - node.range.startUs)}" data-track-index="${track}"`;
}
const layer = (node: CompositionNode) => `z-index:${node.layer + 1000};`;

/** CSS transform that centers the selected source region and scales it to fill the frame. */
function cropTransform(region: FocusRegion | null): string {
  if (!region) return '';
  const scale = Math.max(1, Math.min(8, 1 / Math.max(region.width, region.height)));
  const tx = (0.5 - (region.x + region.width / 2)) * 100;
  const ty = (0.5 - (region.y + region.height / 2)) * 100;
  return `transform:scale(${scale.toFixed(4)}) translate(${tx.toFixed(3)}%,${ty.toFixed(3)}%);`;
}

/** Keyframes collected while rendering nodes; CSS animations restart at each clip's data-start. */
type Keyframes = string[];
const pct = (value: number) => `${(value * 100).toFixed(3)}%`;

function element(
  node: CompositionNode,
  input: CompositionDocumentInput,
  track: number,
  keyframes: Keyframes,
): string {
  const attributes = timed(node, track);
  const clipSeconds = (node.range.endUs - node.range.startUs) / 1_000_000;
  const asset = (id: string) => {
    const path = input.assetPaths[id];
    if (!path) throw new Error('COMPOSITION_ASSET_PATH_MISSING');
    return escapeHtml(path);
  };
  if (node.kind === 'markup') {
    // Re-validated at the render boundary: a plan is data, whoever wrote it.
    const compiled = compileMotionScene(node, {
      rootId: node.id,
      assetIds: Object.keys(node.assets),
      resolveAsset: (id) => input.assetPaths[node.assets[id]!] ?? '',
    });
    if (!compiled.ok)
      throw new Error(`COMPOSITION_MARKUP_REJECTED: ${compiled.issues.slice(0, 4).join(' ')}`);
    for (const id of Object.values(node.assets)) asset(id);
    keyframes.push(compiled.css);
    const variables = Object.entries(node.variables)
      .map(([name, value]) => `${name}:${escapeHtml(value)};`)
      .join('');
    return `<section class="clip scene" ${attributes} style="${layer(node)}${variables}">${compiled.html}</section>`;
  }
  if (node.kind === 'title')
    return `<section class="clip card ${node.align}" ${attributes} style="${layer(node)}"><h1>${escapeHtml(node.text)}</h1>${node.subtitle ? `<p class="sub">${escapeHtml(node.subtitle)}</p>` : ''}</section>`;
  if (node.kind === 'text')
    return `<section class="clip card ${node.align}" ${attributes} style="${layer(node)}"><p class="body">${escapeHtml(node.text).replaceAll('\n', '<br>')}</p></section>`;
  if (node.kind === 'image')
    return `<section class="clip frame" ${attributes} style="${layer(node)}"><img src="${asset(node.artifactId)}" alt="" style="object-fit:${node.fit};${cropTransform(node.crop)}"></section>`;
  if (node.kind === 'video' || node.kind === 'capture') {
    // A video must be timed directly under the stage; a timed wrapper would desynchronize frames.
    const masks =
      node.kind === 'capture'
        ? node.masks
            .map(
              (mask, index) =>
                `<i id="${escapeHtml(node.id)}_mask_${index}" class="clip mask" data-start="${seconds(node.range.startUs)}" data-duration="${seconds(node.range.endUs - node.range.startUs)}" data-track-index="${track}" style="left:${mask.x * 100}%;top:${mask.y * 100}%;width:${mask.width * 100}%;height:${mask.height * 100}%;right:auto;bottom:auto;z-index:${node.layer + 1001}"></i>`,
            )
            .join('')
        : '';
    return `<video class="clip media" ${attributes} src="${asset(node.artifactId)}" muted playsinline data-has-audio="false" data-media-start="${seconds(node.sourceStartUs)}" style="${layer(node)}object-fit:${node.fit};${cropTransform(node.crop)}"></video>${masks}`;
  }
  if (node.kind === 'diagram') {
    const count = Math.max(1, node.nodes.length);
    const tall = input.graph.variant.height > input.graph.variant.width;
    const at = (index: number) => 8 + (84 / count) * (index + 0.5);
    const step = Math.min(0.6, (clipSeconds * 0.6) / count);
    const position = new Map(node.nodes.map((entry, index) => [entry.id, index]));
    const boxes = node.nodes
      .map(
        (entry, index) =>
          `<div class="node" style="${tall ? `left:50%;top:${at(index)}%` : `left:${at(index)}%;top:50%;max-width:${(84 / count) * 0.72}%`};animation:tx-rise 0.5s cubic-bezier(.2,.8,.2,1) ${(index * step).toFixed(3)}s both"><b>${escapeHtml(entry.label)}</b></div>`,
      )
      .join('');
    // Neighbours get a straight arrow between the boxes; longer links arc past them.
    const links = node.edges
      .map((edge) => {
        const from = position.get(edge.from);
        const to = position.get(edge.to);
        if (from === undefined || to === undefined || from === to) return '';
        const direction = to > from ? 1 : -1;
        const gap = (84 / count) * 0.38;
        const a = at(from) + direction * gap;
        const b = at(to) - direction * gap;
        const bend = Math.abs(to - from) === 1 ? 50 : 50 - 14 * Math.min(2, Math.abs(to - from));
        const near = bend === 50 ? 50 : 40;
        const path = tall
          ? `M${near} ${a} Q${bend} ${(a + b) / 2} ${near} ${b}`
          : `M${a} ${near} Q${(a + b) / 2} ${bend} ${b} ${near}`;
        const delay = (Math.max(from, to) * step).toFixed(3);
        const label = edge.label
          ? `<small style="${tall ? `left:62%;top:${(a + b) / 2}%` : `left:${(a + b) / 2}%;top:${bend - 9}%`};animation:tx-fade-in 0.4s ${delay}s both">${escapeHtml(edge.label)}</small>`
          : '';
        const head = tall
          ? `left:${near}%;top:${b}%;rotate:${direction > 0 ? 90 : -90}deg`
          : `left:${b}%;top:${near}%;rotate:${direction > 0 ? 0 : 180}deg`;
        return `<svg viewBox="0 0 100 100" preserveAspectRatio="none"><path d="${path}" style="animation:tx-fade-in 0.4s ease-out ${delay}s both"/></svg><i class="head" style="${head};animation:tx-fade-in 0.2s ${(Number(delay) + 0.35).toFixed(3)}s both"></i>${label}`;
      })
      .join('');
    return `<section class="clip diagram" ${attributes} style="${layer(node)}">${links}${boxes}</section>`;
  }
  if (node.kind === 'callout')
    return `<section class="clip callout" ${attributes} style="${layer(node)}animation:tx-fade-in 0.25s ease-out both"><span style="left:${node.region.x * 100}%;top:${node.region.y * 100}%">${escapeHtml(node.text)}</span></section>`;
  if (node.kind === 'focus')
    return `<i class="clip focus" ${attributes} style="${layer(node)}left:${pct(node.region.x)};top:${pct(node.region.y)};width:${pct(node.region.width)};height:${pct(node.region.height)};right:auto;bottom:auto;animation:tx-fade-in 0.2s ease-out both"></i>`;
  if (node.kind === 'cursor') {
    const name = `cursor_${keyframes.length}`;
    const travel = Math.min(0.45, Math.max(0.05, clipSeconds * 0.6));
    const start = node.from ?? node.to;
    keyframes.push(
      `@keyframes ${name}{from{left:${pct(start.x)};top:${pct(start.y)}}to{left:${pct(node.to.x)};top:${pct(node.to.y)}}}`,
    );
    const pointer = `<i class="clip cursor" ${attributes} style="${layer(node)}left:${pct(node.to.x)};top:${pct(node.to.y)};right:auto;bottom:auto;animation:${name} ${travel.toFixed(3)}s ease-in-out both"></i>`;
    if (!node.click) return pointer;
    const ripple = `<i id="${escapeHtml(node.id)}_click" class="clip ripple" data-start="${seconds(node.range.startUs)}" data-duration="${seconds(node.range.endUs - node.range.startUs)}" data-track-index="${track}" style="z-index:${node.layer + 1002};left:${pct(node.to.x)};top:${pct(node.to.y)};right:auto;bottom:auto;animation:tx-ripple 0.6s ease-out ${Math.min(travel, 0.45).toFixed(3)}s both"></i>`;
    return `${pointer}${ripple}`;
  }
  if (node.kind === 'transition' && node.style !== 'cut' && node.durationUs > 0) {
    const duration = Math.min(clipSeconds, node.durationUs / 1_000_000).toFixed(3);
    const animation =
      node.style === 'fade'
        ? `tx-fade-out ${duration}s ease-in both`
        : `tx-wipe ${duration}s ease-in-out both`;
    return `<i class="clip transition ${node.style}" ${attributes} style="z-index:4000;animation:${animation}"></i>`;
  }
  // audio and captions carry no standalone visual in this renderer. Audio is mixed and muxed by
  // FFmpeg, captions are exported from the accepted track, and cuts are literal.
  return '';
}

/** Deterministic, script-free HyperFrames composition. Authored text is escaped, never executed. */
export function renderCompositionDocument(input: CompositionDocumentInput): string {
  const { graph, theme } = input;
  const primary = color(theme.primaryColor);
  const family = font(theme.fontFamily) || 'sans-serif';
  // Behind and between designed scenes the page and the transitions keep the video's own colours.
  const look = graph.nodes.find((node) => node.kind === 'markup')?.variables;
  const canvas = look?.['--bg'] ? color(look['--bg']) : '#f4f6fb';
  const wipe = look?.['--accent'] ? color(look['--accent']) : primary;
  const nodes = [...graph.nodes].sort(
    (a, b) => a.range.startUs - b.range.startUs || a.layer - b.layer || (a.id < b.id ? -1 : 1),
  );
  const keyframes: Keyframes = [];
  const body = nodes
    .map((node, index) => element(node, input, index % 8, keyframes))
    .filter(Boolean)
    .join('\n    ');
  const brand = theme.brandName
    ? `<div id="brand" class="brand clip" data-start="0" data-duration="${seconds(graph.durationUs)}" data-track-index="9" style="z-index:5000">${escapeHtml(theme.brandName)}</div>`
    : '';
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <style>
      ${libraryFontFaces(JSON.stringify(graph.nodes.map((node) => (node.kind === 'markup' ? [node.variables, node.css] : ''))))}
      * { box-sizing: border-box; }
      html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; background: ${canvas}; }
      #root { position: relative; width: ${graph.variant.width}px; height: ${graph.variant.height}px; background: ${canvas}; font-family: "${family}", Inter, Arial, sans-serif; color: #101828; overflow: hidden; }
      .clip { position: absolute; inset: 0; }
      .scene { overflow: hidden; container-type: size; background: var(--bg); color: var(--text); font-family: var(--body); }
      .card { display: flex; flex-direction: column; justify-content: center; padding: 8%; gap: 2.5%; background: linear-gradient(135deg, #f4f6fb 0%, #e3ebfb 100%); }
      .card.center { align-items: center; text-align: center; }
      .card.end { align-items: flex-end; text-align: right; }
      .card h1 { margin: 0; font-size: ${Math.round(graph.variant.height * 0.085)}px; line-height: 1.12; font-weight: 800; color: #101828; border-left: ${Math.round(graph.variant.height * 0.012)}px solid ${primary}; padding-left: 2.5%; }
      .card.center h1 { border-left: 0; padding-left: 0; }
      .card .sub { margin: 0; font-size: ${Math.round(graph.variant.height * 0.042)}px; color: #344054; white-space: pre-line; line-height: 1.45; }
      .card .body { margin: 0; font-size: ${Math.round(graph.variant.height * 0.052)}px; line-height: 1.35; color: #1d2939; max-width: 92%; }
      .frame { display: block; background: #eef2f8; overflow: hidden; }
      .frame img, .media { position: absolute; inset: 0; width: 100%; height: 100%; transform-origin: 50% 50%; }
      .mask { position: absolute; background: #98a2b3; }
      .diagram { background: #f4f6fb; }
      .diagram .node { position: absolute; top: 50%; transform: translate(-50%, -50%); min-width: 14%; padding: 2.4% 2.6%; border: 4px solid ${primary}; border-radius: 18px; background: #ffffff; text-align: center; font-size: ${Math.round(graph.variant.height * 0.04)}px; }
      .diagram svg { position: absolute; inset: 0; width: 100%; height: 100%; }
      .diagram path { fill: none; stroke: ${primary}; stroke-width: 5px; vector-effect: non-scaling-stroke; }
      .diagram .head { position: absolute; width: 0; height: 0; translate: -70% -50%; border: 13px solid transparent; border-left: 22px solid ${primary}; border-right: 0; }
      .diagram small { position: absolute; transform: translate(-50%, -50%); color: #344054; font-size: ${Math.round(graph.variant.height * 0.026)}px; font-weight: 600; white-space: nowrap; }
      .card > * { animation: tx-rise-plain 0.6s cubic-bezier(.2,.8,.2,1) both; }
      .card > :nth-child(2) { animation-delay: 0.25s; }
      .frame img { animation: tx-settle 0.8s ease-out both; }
      .callout span { position: absolute; padding: 10px 18px; border-radius: 12px; background: ${primary}; color: #ffffff; font-size: ${Math.round(graph.variant.height * 0.034)}px; }
      .cursor { width: ${Math.round(graph.variant.height * 0.035)}px; height: ${Math.round(graph.variant.height * 0.035)}px; margin: 0; border-radius: 50%; background: #101828; border: 3px solid #ffffff; box-shadow: 0 2px 8px rgba(16,24,40,0.45); transform: translate(-50%, -50%); }
      .ripple { width: ${Math.round(graph.variant.height * 0.08)}px; height: ${Math.round(graph.variant.height * 0.08)}px; border-radius: 50%; border: 4px solid ${primary}; transform: translate(-50%, -50%); }
      .focus { border: 4px solid ${primary}; border-radius: 10px; box-shadow: 0 0 0 9999px rgba(16,24,40,0.28); }
      .transition { z-index: 4000; background: ${canvas}; }
      .transition.slide { background: ${wipe}; }
      @keyframes tx-rise { from { opacity: 0; transform: translate(-50%, -20%); } to { opacity: 1; transform: translate(-50%, -50%); } }
      @keyframes tx-rise-plain { from { opacity: 0; transform: translateY(40px); } to { opacity: 1; transform: none; } }
      @keyframes tx-settle { from { opacity: 0; } to { opacity: 1; } }
      @keyframes tx-fade-in { from { opacity: 0; } to { opacity: 1; } }
      @keyframes tx-fade-out { from { opacity: 1; } to { opacity: 0; } }
      @keyframes tx-wipe { from { transform: translateX(0); } to { transform: translateX(100%); } }
      @keyframes tx-ripple { from { opacity: 0.9; transform: translate(-50%, -50%) scale(0.3); } to { opacity: 0; transform: translate(-50%, -50%) scale(1.4); } }
      ${keyframes.join('\n      ')}
      .brand { inset: auto auto ${Math.round(graph.variant.height * 0.03)}px ${Math.round(graph.variant.width * 0.03)}px; width: auto; height: auto; padding: 6px 14px; border-radius: 10px; background: ${primary}; color: #ffffff; font-weight: 700; font-size: ${Math.round(graph.variant.height * 0.026)}px; }
    </style>
  </head>
  <body>
    <div id="root" data-composition-id="root" data-no-timeline data-start="0" data-duration="${seconds(graph.durationUs)}" data-width="${graph.variant.width}" data-height="${graph.variant.height}">
    ${body}
    ${brand}
    </div>
  </body>
</html>
`;
}

/** Writes the composition project directory consumed by the pinned HyperFrames renderer adapter. */
export async function writeCompositionProject(
  directory: string,
  input: CompositionDocumentInput,
): Promise<{ indexPath: string }> {
  const indexPath = join(directory, 'index.html');
  await mkdir(dirname(indexPath), { recursive: true, mode: 0o700 });
  await writeFile(indexPath, renderCompositionDocument(input), { mode: 0o600, flag: 'wx' });
  return { indexPath };
}
