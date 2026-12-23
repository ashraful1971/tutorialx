/*
 * Designed ("motion") scenes. A motion designer returns HTML/SVG and CSS for one scene; this module
 * decides whether that markup is safe and deterministic enough to render. It is an allow-list: no
 * scripts, event handlers, network references, or escapes out of the scene root. Anything outside
 * the list is reported so the designer can correct it; nothing is silently stripped.
 */

export const MOTION_PROVIDER_ID = 'tutorialx_motion';
export const MOTION_TEMPLATE_ID = 'designed_scene';

export type SoundCueKind = 'whoosh' | 'pop' | 'tick' | 'rise' | 'impact' | 'shimmer';

/** `data` of a `custom` plan visual owned by the motion provider. */
export interface MotionSceneData {
  concept: string;
  layouts: Record<string, { html: string; css: string }>;
  /** Named moments: each cue is the instant its phrase is spoken. */
  cues: { id: string; phrase: string }[];
  sounds: { at: string; kind: SoundCueKind }[];
  assetIds: string[];
  variables: Record<string, string>;
}

const TAGS = new Set(
  'div span p h1 h2 h3 h4 ul ol li b strong i em small code pre table thead tbody tr td th img br hr figure figcaption section header footer sup sub svg g path rect circle ellipse line polyline polygon text tspan defs lineargradient radialgradient stop clippath mask use filter fegaussianblur feoffset femerge femergenode fedropshadow feflood fecomposite feblend fecolormatrix pattern marker symbol title'.split(
    ' ',
  ),
);
const VOID = new Set(['img', 'br', 'hr']);
const ATTRIBUTE =
  /^(?:class|id|style|alt|data-asset|data-label|aria-[a-z]+|role|viewbox|xmlns|width|height|x|y|x1|x2|y1|y2|cx|cy|r|rx|ry|d|dx|dy|points|fill|stroke|transform|opacity|offset|href|preserveaspectratio|pathlength|textlength|lengthadjust|patternunits|patterntransform|gradientunits|gradienttransform|spreadmethod|fx|fy|markerwidth|markerheight|refx|refy|orient|markerunits|clippathunits|maskunits|maskcontentunits|filterunits|in|in2|result|stddeviation|type|values|mode|operator|k1|k2|k3|k4|colspan|rowspan|text-anchor|dominant-baseline|(?:fill|stroke|stop|font|letter|word|clip|flood|marker|vector|paint|color|text)-[a-z-]+|clip-path|mask|filter)$/;
const ID = /^[A-Za-z][A-Za-z0-9_-]{0,60}$/;

function valueIssues(css: string, where: string): string[] {
  const issues: string[] = [];
  if (/\\/.test(css)) issues.push(`${where}: backslash escapes are not allowed.`);
  if (/[<]/.test(css)) issues.push(`${where}: "<" is not allowed in CSS.`);
  for (const match of css.matchAll(/url\(\s*(['"]?)([^)'"]*)\1\s*\)/gi))
    if (!/^#[A-Za-z][A-Za-z0-9_-]*$/.test(match[2]!.trim()))
      issues.push(`${where}: url(${match[2]!.slice(0, 40)}) is not allowed; only url(#id).`);
  const opened = css.match(/url\s*\(/gi)?.length ?? 0;
  const complete = css.match(/url\(\s*(['"]?)[^)'"]*\1\s*\)/gi)?.length ?? 0;
  if (opened !== complete) issues.push(`${where}: malformed url().`);
  if (/expression\s*\(|javascript:|behavior\s*:|-moz-binding|image-set\s*\(|\bsrc\s*\(/i.test(css))
    issues.push(`${where}: contains a forbidden CSS construct.`);
  if (/position\s*:\s*(?:fixed|sticky)/i.test(css))
    issues.push(`${where}: position fixed/sticky is not allowed; use absolute.`);
  if (/\btransition(?:-[a-z]+)?\s*:/i.test(css))
    issues.push(`${where}: CSS transitions never run in a rendered video; use @keyframes.`);
  return issues;
}

const ANIMATION_WORDS = new Set(
  'both none forwards backwards infinite linear ease ease-in ease-out ease-in-out normal reverse alternate alternate-reverse running paused steps start end initial inherit unset s ms'.split(
    ' ',
  ),
);
/** Attributes that are plain text; everything else may not hide a reference behind an entity. */
const TEXT_ATTRIBUTE = /^(?:alt|data-label|aria-[a-z]+)$/;

interface Block {
  prelude: string;
  body: string;
}

/** Split a stylesheet into its top-level blocks, honouring strings and nesting. */
function blocks(css: string): { blocks: Block[]; issues: string[] } {
  const result: Block[] = [];
  const issues: string[] = [];
  let depth = 0;
  let start = 0;
  let open = 0;
  let quote: string | null = null;
  for (let index = 0; index < css.length; index++) {
    const char = css[index]!;
    if (quote) {
      if (char === quote) quote = null;
      else if (char === '\n') issues.push('css: unterminated string.');
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '{') {
      if (depth === 0) open = index;
      depth++;
    } else if (char === '}') {
      depth--;
      if (depth < 0) return { blocks: [], issues: ['css: unbalanced braces.'] };
      if (depth === 0) {
        result.push({
          prelude: css.slice(start, open).trim(),
          body: css.slice(open + 1, index),
        });
        start = index + 1;
      }
    } else if (char === ';' && depth === 0) {
      issues.push(`css: statement outside a rule: ${css.slice(start, index).trim().slice(0, 60)}`);
      start = index + 1;
    }
  }
  if (depth !== 0 || quote) issues.push('css: unbalanced braces or quotes.');
  if (css.slice(start).trim()) issues.push('css: trailing text after the last rule.');
  return { blocks: result, issues };
}

/** Tags that occur only inside drawings, so a bare rule for them cannot reach the page. */
const SVG_ONLY =
  /^(?:(?:g|path|circle|ellipse|rect|line|polyline|polygon|text|tspan)(?::[a-z-]+(?:\([^)]*\))?)?[\s>+~]*)+$/;

const stripComments = (css: string) => css.replaceAll(/\/\*[\s\S]*?\*\//g, ' ');
const escaped = (value: string) => value.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');

export interface MotionMarkup {
  html: string;
  css: string;
}

export interface CompileMotionOptions {
  /** Id of the scene root; every rule, id and keyframe is scoped to it. */
  rootId: string;
  assetIds: readonly string[];
  /** Staged path for an asset id. */
  resolveAsset?: (assetId: string) => string;
}

export type CompiledMotion =
  | { ok: true; html: string; css: string; text: string }
  | { ok: false; issues: string[] };

/** Validate one designed layout and scope it to its scene root. */
export function compileMotionScene(
  markup: MotionMarkup,
  options: CompileMotionOptions,
): CompiledMotion {
  const issues: string[] = [];
  if (markup.html.length > 60_000 || markup.css.length > 60_000)
    return { ok: false, issues: ['The scene is too large; simplify it.'] };
  const source = markup.html.replaceAll(/<!--[\s\S]*?-->/g, '');
  const ids = new Set<string>();
  for (const match of source.matchAll(/\sid\s*=\s*(["'])([^"']*)\1/gi)) ids.add(match[2]!);
  const prefix = `${options.rootId}-`;
  const reference = (value: string) =>
    value.replaceAll(/url\(\s*(['"]?)#([A-Za-z][A-Za-z0-9_-]*)\1\s*\)/gi, `url(#${prefix}$2)`);
  const css = stripComments(markup.css);
  issues.push(...valueIssues(css, 'css'));
  const parsed = blocks(css);
  issues.push(...parsed.issues);
  const keyframes = new Map<string, string>();
  const rules: Block[] = [];
  for (const block of parsed.blocks) {
    const frame = /^@keyframes\s+([A-Za-z][A-Za-z0-9_-]*)$/.exec(block.prelude);
    if (frame) keyframes.set(frame[1]!, block.body);
    else if (block.prelude.startsWith('@'))
      issues.push(`css: ${block.prelude.slice(0, 40)} is not allowed; only @keyframes.`);
    else if (/@/.test(block.body)) issues.push('css: nested at-rules are not allowed.');
    else if (/(^|[\s,>+~])(?:html|body|:root|:host)\b/i.test(block.prelude))
      issues.push(
        'css: do not style html, body or :root; use the class .scene for the scene root.',
      );
    else if (block.body.includes('{'))
      issues.push(`css: write flat rules; "${block.prelude.slice(0, 40)}" contains a nested rule.`);
    else rules.push(block);
  }
  for (const name of keyframes.keys())
    if (ANIMATION_WORDS.has(name))
      issues.push(`css: @keyframes "${name}" is a CSS keyword; choose another name.`);
  const rename = (text: string) => {
    let next = text;
    for (const name of keyframes.keys())
      next = next.replaceAll(
        new RegExp(`(?<![\\w-])${escaped(name)}(?![\\w-])`, 'g'),
        `${prefix}${name}`,
      );
    return next;
  };
  const declarations = (body: string) =>
    reference(
      body.replaceAll(
        /(animation(?:-name)?\s*:)([^;}]*)/gi,
        (_, head: string, value: string) => `${head}${rename(value)}`,
      ),
    );

  // The copy an svg <use> makes is styled without its surroundings, so a rule anchored to the scene
  // root cannot reach it. Classes get a second, scene-unique name that needs no anchor.
  const copies = /<use\b/i.test(source);

  // HTML: walk tags, re-emit only what is allow-listed.
  let html = '';
  let text = '';
  const stack: string[] = [];
  let cursor = 0;
  const tag = /<(\/?)([A-Za-z][A-Za-z0-9]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  const chunk = (value: string) => {
    if (value.includes('<')) issues.push(`html: malformed markup near "${value.slice(0, 40)}".`);
    html += value.replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    text += value;
  };
  for (let match = tag.exec(source); match; match = tag.exec(source)) {
    chunk(source.slice(cursor, match.index));
    cursor = match.index + match[0].length;
    const [, closing, rawName, rawAttributes] = match as unknown as [
      string,
      string,
      string,
      string,
    ];
    const name = rawName.toLowerCase();
    if (!TAGS.has(name)) {
      issues.push(`html: <${name}> is not allowed.`);
      continue;
    }
    text += ' ';
    if (closing) {
      if (VOID.has(name)) continue;
      if (stack.pop() !== name) issues.push(`html: </${name}> does not match its opening tag.`);
      html += `</${rawName}>`;
      continue;
    }
    let output = `<${rawName}`;
    const attributes = rawAttributes.replace(/\/\s*$/, '');
    const pattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g;
    for (const attribute of attributes.matchAll(pattern)) {
      const key = attribute[1]!.toLowerCase();
      const value = attribute[2] ?? attribute[3] ?? '';
      if (key === 'xmlns') continue;
      if (!ATTRIBUTE.test(key)) {
        issues.push(`html: attribute ${key} on <${name}> is not allowed.`);
        continue;
      }
      if (value.includes('&') && !TEXT_ATTRIBUTE.test(key)) {
        issues.push(`html: entities are not allowed in ${key}.`);
        continue;
      }
      if (key === 'id') {
        if (!ID.test(value)) issues.push(`html: id "${value.slice(0, 40)}" is invalid.`);
        output += ` id="${prefix}${value}"`;
      } else if (key === 'href') {
        if (!/^#[A-Za-z][A-Za-z0-9_-]*$/.test(value))
          issues.push('html: href may only reference an #id in the same scene.');
        else output += ` href="#${prefix}${value.slice(1)}"`;
      } else if (key === 'data-asset') {
        if (name !== 'img') issues.push('html: data-asset belongs on <img>.');
        else if (!options.assetIds.includes(value))
          issues.push(
            `html: unknown asset "${value.slice(0, 60)}"; available: ${options.assetIds.join(', ') || 'none'}.`,
          );
        else {
          const path = options.resolveAsset?.(value) ?? '';
          output += ` src="${path.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}"`;
        }
      } else if (key === 'class' && copies) {
        const names = value.split(/\s+/).filter((item) => /^[A-Za-z_][\w-]*$/.test(item));
        output += ` class="${names.flatMap((item) => [item, `${prefix}${item}`]).join(' ')}"`;
      } else {
        if (key === 'style') issues.push(...valueIssues(value, `style of <${name}>`));
        else if (/url\s*\(/i.test(value)) issues.push(...valueIssues(value, `${key} of <${name}>`));
        const safe = (key === 'style' ? declarations(value) : reference(value))
          .replaceAll('"', '&quot;')
          .replaceAll('<', '&lt;');
        output += ` ${attribute[1]}="${safe}"`;
      }
    }
    if (name === 'img' && !/data-asset/i.test(attributes))
      issues.push('html: <img> needs data-asset="<asset id>"; other images are not available.');
    const selfClosing = /\/\s*$/.test(rawAttributes);
    if (VOID.has(name)) html += `${output}>`;
    else if (selfClosing) html += `${output}></${rawName}>`;
    else {
      stack.push(name);
      html += `${output}>`;
    }
  }
  chunk(source.slice(cursor));
  if (stack.length) issues.push(`html: unclosed <${stack.at(-1)}>.`);

  let scoped = '';
  for (const [name, body] of keyframes)
    scoped += `@keyframes ${prefix}${name}{${reference(body)}}\n`;
  for (const rule of rules) {
    let selector = rule.prelude;
    for (const id of ids)
      selector = selector.replaceAll(
        new RegExp(`#${escaped(id)}(?![\\w-])`, 'g'),
        `#${prefix}${id}`,
      );
    // Every comma branch is anchored to the root; `.scene` addresses the root itself.
    const anchored = selector
      .split(/,(?![^(]*\))/)
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) =>
        /^\.scene(?![\w-])/.test(part)
          ? `#${options.rootId}${part.slice('.scene'.length)}`
          : `#${options.rootId} ${part}`,
      )
      .join(',');
    if (!anchored) issues.push('css: a rule has no selector.');
    scoped += `${anchored}{${declarations(rule.body)}}\n`;
    if (!copies) continue;
    const loose = selector
      .split(/,(?![^(]*\))/)
      .map((part) => part.trim().replace(/^\.scene\s+/, ''))
      .filter(
        (part) => !/\.scene(?![\w-])/.test(part) && (/[.#]/.test(part) || SVG_ONLY.test(part)),
      )
      .map((part) => part.replaceAll(/\.([A-Za-z_][\w-]*)/g, `.${prefix}$1`));
    if (loose.length) scoped += `${loose.join(',')}{${declarations(rule.body)}}\n`;
  }
  if (issues.length) return { ok: false, issues: [...new Set(issues)].slice(0, 20) };
  return { ok: true, html, css: scoped, text: text.replaceAll(/\s+/g, ' ').trim() };
}

const spoken = (value: string) =>
  value
    .toLowerCase()
    .replaceAll('’', "'")
    .replaceAll(/[^\p{L}\p{N}']+/gu, ' ')
    .trim();

/** Whether a cue phrase occurs, word for word, in the narration. */
export function cueInNarration(phrase: string, narration: string): boolean {
  const wanted = spoken(phrase);
  return wanted.length > 0 && ` ${spoken(narration)} `.includes(` ${wanted} `);
}

export interface MotionTiming {
  durationSeconds: number;
  words: readonly { text: string; startUs: number; endUs: number }[];
}

/**
 * Turn measured narration into the clock a design animates against: `--dur`, `--b1..` (start of each
 * sentence) and `--c-<cue>` (start of each named phrase), all in seconds from the scene start.
 */
export function motionClock(
  cues: readonly { id: string; phrase: string }[],
  timing: MotionTiming,
): Record<string, number> {
  const clock: Record<string, number> = { dur: timing.durationSeconds };
  const seconds = (us: number) => Math.round(us / 1000) / 1000;
  let beat = 0;
  let starts = true;
  for (const word of timing.words) {
    if (starts) clock[`b${++beat}`] = seconds(word.startUs);
    starts = /[.!?]["')\]]?$/.test(word.text);
  }
  if (beat === 0) clock.b1 = 0;
  for (let index = Math.max(beat, 1) + 1; index <= 8; index++)
    clock[`b${index}`] ??= Math.max(0, timing.durationSeconds - 0.8);
  // One entry per spoken token so punctuation-only or hyphenated words still line up.
  const tokens = timing.words.flatMap((word) =>
    spoken(word.text)
      .split(' ')
      .filter(Boolean)
      .map((token) => ({ token, startUs: word.startUs })),
  );
  let from = 0;
  for (const [index, cue] of cues.entries()) {
    const wanted = spoken(cue.phrase).split(' ').filter(Boolean);
    const find = (offset: number) => {
      for (let at = offset; at + wanted.length <= tokens.length; at++)
        if (wanted.every((token, step) => tokens[at + step]!.token === token)) return at;
      return -1;
    };
    let at = wanted.length ? find(from) : -1;
    if (at < 0 && wanted.length) at = find(0);
    if (at >= 0) {
      clock[`c-${cue.id}`] = seconds(tokens[at]!.startUs);
      from = at + 1;
    } else
      clock[`c-${cue.id}`] = seconds(
        ((timing.durationSeconds * 1_000_000) / (cues.length + 1)) * (index + 1),
      );
  }
  return clock;
}

/** Evenly paced words for previews made before the narration exists. */
export function estimatedWords(narration: string, durationSeconds: number) {
  const words = narration.split(/\s+/).filter(Boolean);
  const total = words.reduce((sum, word) => sum + word.length + 1, 0) || 1;
  let at = 0;
  return words.map((text) => {
    const startUs = Math.round((at / total) * durationSeconds * 1_000_000);
    at += text.length + 1;
    return { text, startUs, endUs: Math.round((at / total) * durationSeconds * 1_000_000) };
  });
}

/** Resolve a sound cue position (`c-name`, `b2`, or `start`) on the clock. */
export const cueSeconds = (clock: Record<string, number>, at: string): number | null =>
  at === 'start' ? 0 : (clock[at] ?? clock[`c-${at}`] ?? null);

/** Read motion data from a plan visual; null when the visual belongs to another provider. */
export function motionSceneOf(visual: {
  kind: string;
  providerId?: string;
  data?: unknown;
}): MotionSceneData | null {
  if (visual.kind !== 'custom' || visual.providerId !== MOTION_PROVIDER_ID) return null;
  const data = visual.data as Partial<MotionSceneData> | undefined;
  if (!data || typeof data.layouts !== 'object' || !data.layouts) return null;
  return {
    concept: String(data.concept ?? ''),
    layouts: data.layouts,
    cues: data.cues ?? [],
    sounds: data.sounds ?? [],
    assetIds: data.assetIds ?? [],
    variables: data.variables ?? {},
  };
}
