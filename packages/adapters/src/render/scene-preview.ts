import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CompositionGraph, CompositionNode } from '@tutorialx/contracts';
import { type CompositionTheme, renderCompositionDocument } from './composition-html.js';

/*
 * Fast stills of a designed scene, using the exact document the renderer uses, plus a layout audit
 * measured in the browser. Mechanical faults (text off frame, overlapping, too small, never shown)
 * are found here for free, before any model looks at a picture and long before a full render.
 */

export interface ScenePreviewInput {
  sceneId: string;
  node: CompositionNode;
  width: number;
  height: number;
  theme: CompositionTheme;
  /** Absolute file path per artifact id. */
  assets: Readonly<Record<string, string>>;
  /** Seconds from the scene start at which to capture and audit. */
  times: readonly number[];
  /** Vertical band (0..1) that captions will cover; text may not sit there. */
  captionBand: { from: number; to: number } | null;
}

export interface ScenePreview {
  sceneId: string;
  frames: { at: number; path: string }[];
  issues: string[];
}

export interface Measured {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  size: number;
  /** Share of the text its masking containers leave visible. */
  visible: number;
  opacity: number;
  key: number;
  parents: number[];
}

async function browser() {
  const playwright = await import('playwright');
  const executablePath = process.env.TUTORIALX_CHROMIUM || undefined;
  return playwright.chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });
}

function documentFor(input: ScenePreviewInput): string {
  const durationUs = input.node.range.endUs - input.node.range.startUs;
  const graph: CompositionGraph = {
    schemaVersion: 1,
    id: 'composition_preview',
    createdAt: '2026-01-01T00:00:00.000Z',
    jobId: 'job_preview',
    planId: 'plan_preview',
    planRevision: 1,
    settingsDigest: '0'.repeat(64),
    template: { id: 'preview', version: '1.0.0', digest: '0'.repeat(64) },
    variant: {
      id: 'preview',
      width: input.width,
      height: input.height,
      frameRate: { numerator: 30, denominator: 1 },
    },
    durationUs,
    assetIds: Object.keys(input.assets),
    captionTrackId: null,
    nodes: [{ ...input.node, range: { startUs: 0, endUs: durationUs } }],
  };
  return renderCompositionDocument({
    graph,
    theme: input.theme,
    assetPaths: Object.fromEntries(
      Object.entries(input.assets).map(([id, path]) => [id, pathToFileURL(path).href]),
    ),
  });
}

/** Runs in the page: every visible run of text with its box. */
function measure(): { items: Measured[]; hidden: string[]; painted: number } {
  const items: Measured[] = [];
  const hidden: string[] = [];
  const all = [...document.querySelectorAll('.scene *')];
  const key = new Map(all.map((element, index) => [element, index]));
  let painted = 0;
  for (const element of all) {
    let opacity = 1;
    const parents: number[] = [];
    for (let node: Element | null = element; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.visibility === 'hidden' || style.display === 'none') opacity = 0;
      opacity *= Number(style.opacity);
      if (node !== element && key.has(node)) parents.push(key.get(node)!);
    }
    const text = [...element.childNodes]
      .filter((node) => node.nodeType === Node.TEXT_NODE)
      .map((node) => node.textContent ?? '')
      .join(' ')
      .replaceAll(/\s+/g, ' ')
      .trim();
    const box = element.getBoundingClientRect();
    if (opacity > 0.15 && box.width > 2 && box.height > 2) painted++;
    if (!text || element.closest('defs')) continue;
    // Measure the words, not the element box.
    const range = document.createRange();
    range.selectNodeContents(element);
    const rect = element instanceof SVGElement ? box : range.getBoundingClientRect();
    if (opacity < 0.15 || rect.width < 1) {
      hidden.push(text);
      continue;
    }
    // Containers may mask content on purpose (rolling digits, wipes): measure what is left visible.
    let left = rect.left;
    let top = rect.top;
    let right = rect.right;
    let bottom = rect.bottom;
    for (
      let node: Element | null = element;
      node && !node.classList.contains('scene');
      node = node.parentElement
    ) {
      if (node instanceof SVGElement || getComputedStyle(node).overflowX === 'visible') continue;
      const mask = node.getBoundingClientRect();
      left = Math.max(left, mask.left);
      top = Math.max(top, mask.top);
      right = Math.min(right, mask.right);
      bottom = Math.min(bottom, mask.bottom);
    }
    const width = Math.max(0, right - left);
    const height = Math.max(0, bottom - top);
    const visible = (width * height) / (rect.width * rect.height || 1);
    if (visible < 0.4) continue;
    const style = getComputedStyle(element);
    const svg = element instanceof SVGElement ? element.closest('svg') : null;
    const scale = svg?.viewBox.baseVal.width
      ? Math.min(
          svg.getBoundingClientRect().width / svg.viewBox.baseVal.width,
          svg.getBoundingClientRect().height / svg.viewBox.baseVal.height,
        )
      : 1;
    items.push({
      text: text.slice(0, 60),
      x: left,
      y: top,
      width,
      height,
      size: Number.parseFloat(style.fontSize) * scale,
      visible,
      opacity,
      key: key.get(element)!,
      parents,
    });
  }
  return { items, hidden, painted };
}

export interface LayoutFrame {
  width: number;
  height: number;
  captionBand: { from: number; to: number } | null;
  /** The settled last moment. Earlier ones may still have elements on their way in or out. */
  settled: boolean;
}

/** Turn one measured moment into plain findings the designer can act on. */
export function layoutIssues(items: readonly Measured[], frame: LayoutFrame): string[] {
  const issues: string[] = [];
  const name = (item: Measured) => `"${item.text}"`;
  const minimum = Math.round(Math.min(frame.width, frame.height) * 0.024);
  for (const item of items) {
    const right = item.x + item.width;
    const bottom = item.y + item.height;
    if (item.size < minimum)
      issues.push(
        `${name(item)} is ${Math.round(item.size)}px; the smallest readable size is ${minimum}px.`,
      );
    if (!frame.settled) continue;
    // Entirely out of view is off camera on purpose; partly out of view is a mistake.
    if (right <= 0 || bottom <= 0 || item.x >= frame.width || item.y >= frame.height) continue;
    if (item.x < -4 || item.y < -4 || right > frame.width + 4 || bottom > frame.height + 4)
      issues.push(`${name(item)} runs outside the frame.`);
    if (item.visible < 0.93) issues.push(`${name(item)} is cut off by its container.`);
    if (
      frame.captionBand &&
      bottom > frame.captionBand.from * frame.height + 4 &&
      item.y < frame.captionBand.to * frame.height - 4
    )
      issues.push(
        `${name(item)} sits in the caption band (${Math.round(frame.captionBand.from * 100)}% to ${Math.round(frame.captionBand.to * 100)}% of the height).`,
      );
  }
  const solid = items.filter((item) => item.opacity > 0.5);
  for (const [index, a] of solid.entries())
    for (const b of solid.slice(index + 1)) {
      if (a.parents.includes(b.key) || b.parents.includes(a.key)) continue;
      const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
      const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
      if (width <= 0 || height <= 0) continue;
      if ((width * height) / Math.min(a.width * a.height, b.width * b.height) > 0.25)
        issues.push(`${name(a)} and ${name(b)} overlap.`);
    }
  return issues;
}

export async function previewScenes(
  inputs: readonly ScenePreviewInput[],
  directory: string,
): Promise<ScenePreview[]> {
  await mkdir(directory, { recursive: true });
  const staging = await mkdtemp(join(tmpdir(), 'tutorialx-preview-'));
  const chromium = await browser();
  try {
    const results: ScenePreview[] = [];
    for (const input of inputs) {
      const context = await chromium.newContext({
        viewport: { width: input.width, height: input.height },
        offline: true,
      });
      try {
        const page = await context.newPage();
        const file = join(staging, `${input.sceneId}.html`);
        await writeFile(file, documentFor(input));
        await page.goto(pathToFileURL(file).href, { waitUntil: 'load' });
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        const frames: ScenePreview['frames'] = [];
        const found = new Map<string, number>();
        const seen = new Set<string>();
        const missing = new Set<string>();
        const last = input.times.at(-1)!;
        // Pictures only at the asked times; the layout is read about twice a second in between, so
        // text that shows briefly counts as shown and a passing overlap is not called a fault.
        const step = Math.max(0.5, last / 40);
        const moments = [
          ...new Set([
            ...input.times,
            ...Array.from({ length: Math.floor(last / step) }, (_, at) => (at + 1) * step),
          ]),
        ].sort((x, y) => x - y);
        let earlier = new Map<string, number>();
        for (const at of moments) {
          await page.evaluate((milliseconds) => {
            for (const animation of document.getAnimations()) {
              animation.pause();
              animation.currentTime = milliseconds;
            }
          }, at * 1000);
          const measured = await page.evaluate(measure);
          for (const item of measured.items) seen.add(item.text.slice(0, 60));
          for (const text of measured.hidden) missing.add(text.slice(0, 60));
          const settled = at === last;
          const current = new Map<string, number>();
          for (const issue of layoutIssues(measured.items, { ...input, settled })) {
            const since = earlier.get(issue) ?? at;
            current.set(issue, since);
            if (!found.has(issue) && (settled || at - since >= 0.4)) found.set(issue, since);
          }
          earlier = current;
          if (!input.times.includes(at)) continue;
          if (measured.painted === 0 && at > 0.6) found.set('The frame is empty.', at);
          const path = join(directory, `${input.sceneId}.${at.toFixed(2)}.jpg`);
          await page.screenshot({ path, type: 'jpeg', quality: 82 });
          frames.push({ at, path });
        }
        const never = [...missing].filter((text) => !seen.has(text));
        results.push({
          sceneId: input.sceneId,
          frames,
          issues: [
            ...[...found].map(([issue, at]) => `At ${at.toFixed(1)}s: ${issue}`),
            ...never.map((text) => `"${text}" never becomes visible.`),
          ].slice(0, 12),
        });
      } finally {
        await context.close();
      }
    }
    return results;
  } finally {
    await chromium.close();
    await rm(staging, { recursive: true, force: true });
  }
}

export interface ContactSheetRow {
  label: string;
  frames: readonly string[];
}

/** One labelled picture of many frames: far cheaper to review than the frames one by one. */
export async function contactSheet(
  rows: readonly ContactSheetRow[],
  target: string,
  frame: { width: number; height: number },
): Promise<string> {
  const portrait = frame.height > frame.width;
  const cell = portrait ? 260 : 620;
  const columns = Math.max(1, ...rows.map((row) => row.frames.length));
  const staging = await mkdtemp(join(tmpdir(), 'tutorialx-sheet-'));
  const chromium = await browser();
  try {
    const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
    const file = join(staging, 'sheet.html');
    await writeFile(
      file,
      `<!doctype html><meta charset="utf-8"><style>body{margin:0;background:#777;font:600 18px sans-serif;color:#fff;width:${columns * (cell + 6)}px}${portrait ? 'body{width:auto}main{display:flex;flex-wrap:wrap;gap:14px}' : ''}section{padding:3px}div{display:flex;gap:6px}img{width:${cell}px;display:block}p{margin:4px}</style><main>${rows
        .map(
          (row) =>
            `<section><p>${escape(row.label)}</p><div>${row.frames.map((path) => `<img src="${pathToFileURL(path).href}">`).join('')}</div></section>`,
        )
        .join('')}</main>`,
    );
    const page = await chromium.newPage({
      viewport: { width: portrait ? 1600 : columns * (cell + 6), height: 400 },
    });
    await page.goto(pathToFileURL(file).href, { waitUntil: 'load' });
    await page.screenshot({ path: target, type: 'jpeg', quality: 80, fullPage: true });
    return target;
  } finally {
    await chromium.close();
    await rm(staging, { recursive: true, force: true });
  }
}
