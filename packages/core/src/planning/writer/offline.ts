import type { WriterOutput, WriterScene } from '@tutorialx/contracts';
import {
  naturalCompare,
  onScreenText,
  pronunciationHints,
  speechSeconds,
  splitSentences,
  toSpokenText,
  wordCount,
} from './speech.js';
import { stemOf, type WriterInput, type WriterMaterial } from './types.js';

export type ToneKey = 'friendly' | 'professional' | 'technical' | 'energetic';

const clip = (text: string, length: number) =>
  text.length <= length ? text : `${text.slice(0, length - 1).trimEnd()}…`;
const clipWords = (text: string, words: number) => {
  const list = text.split(/\s+/).filter(Boolean);
  return list.length <= words ? text : `${list.slice(0, words).join(' ')}…`;
};
const humanize = (name: string) =>
  name
    .replace(/\.[^.]+$/, '')
    .replaceAll(/[_-]+/g, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim();
const sentenceCase = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
/** Words safe to lowercase at the start of a phrase; proper nouns (Acme, Docker) are left alone. */
const COMMON_FIRST = new Set(
  'a an the this that these those why how what when where who which getting get create creating install installing open opening share sharing review reviewing use using set setting add adding build building run running configure configuring publish publishing track tracking write writing click clicking connect connecting manage managing start starting learn learning understand understanding explore exploring introduction overview next first then finally your our my its it we you they there here some every each all'.split(
    ' ',
  ),
);
const lowerFirst = (text: string) => {
  const word = /^[A-Za-z]+/.exec(text)?.[0] ?? '';
  const second = /^[A-Za-z]+\s+([A-Za-z])/.exec(text)?.[1];
  const phrase =
    second !== undefined && second === second.toLowerCase() && /^[A-Z][a-z]+$/.test(word);
  return COMMON_FIRST.has(word.toLowerCase()) || phrase
    ? text.charAt(0).toLowerCase() + text.slice(1)
    : text;
};
const stripEnd = (text: string) => text.replace(/[.!?…:]+$/, '').trim();
const listPhrase = (items: string[]): string =>
  items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')}, and ${items.at(-1)}`;
const cardinal = (value: number) =>
  ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'][value] ??
  String(value);

/** Tone from an explicit hint, else from audience/topic wording. */
export function pickTone(input: Pick<WriterInput, 'tone' | 'audience' | 'topic'>): ToneKey {
  const hint = `${input.tone ?? ''}`.toLowerCase();
  for (const key of ['friendly', 'professional', 'technical', 'energetic'] as const)
    if (hint.includes(key)) return key;
  const text = `${input.audience} ${input.topic}`.toLowerCase();
  if (/\b(developer|engineer|devops|sre|programmer|api|sdk|cli|code|admin)/.test(text))
    return 'technical';
  if (/\b(executive|manager|stakeholder|leadership|business|customer|sales|enterprise)/.test(text))
    return 'professional';
  if (/\b(kid|student|beginner|new to|novice|everyone|everybody|family|teen)/.test(text))
    return 'friendly';
  if (/\b(reel|short|promo|launch|trailer|teaser)/.test(text)) return 'energetic';
  return 'friendly';
}

interface Section {
  heading: string;
  paragraphs: string[];
  bullets: string[];
  evidenceId: string;
  material: string;
}

/** Split markdown/plain text into heading-led sections. */
export function parseSections(
  text: string,
  fallbackHeading: string,
): Omit<Section, 'evidenceId' | 'material'>[] {
  const sections: Omit<Section, 'evidenceId' | 'material'>[] = [];
  let current: Omit<Section, 'evidenceId' | 'material'> = {
    heading: fallbackHeading,
    paragraphs: [],
    bullets: [],
  };
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length) current.paragraphs.push(paragraph.join(' ').trim());
    paragraph = [];
  };
  const push = () => {
    flush();
    if (current.paragraphs.length || current.bullets.length) sections.push(current);
  };
  let inFence = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const heading = /^#{1,4}\s+(.+?)\s*#*$/.exec(line);
    if (heading) {
      push();
      current = { heading: heading[1]!.trim(), paragraphs: [], bullets: [] };
      continue;
    }
    const bullet = /^(?:[-*+]|\d+[.)])\s+(.+)$/.exec(line);
    if (bullet) {
      flush();
      current.bullets.push(bullet[1]!.trim());
      continue;
    }
    if (!line) flush();
    else paragraph.push(line);
  }
  push();
  return sections;
}

const CONNECTORS = ['First,', 'Next,', 'Then,', 'After that,', 'Finally,'];
const stepConnector = (index: number, total: number) =>
  index === 0
    ? CONNECTORS[0]!
    : index === total - 1
      ? CONNECTORS[4]!
      : CONNECTORS[1 + ((index - 1) % 3)]!;

function bulletsToSpoken(bullets: string[], tone: ToneKey): string {
  const spoken = bullets.map((item) => stripEnd(toSpokenText(item).replace(/[.!?]\s.*$/, '')));
  if (spoken.length === 1) return `${sentenceCase(spoken[0]!)}.`;
  return spoken
    .map((item, index) =>
      tone === 'technical' || tone === 'friendly'
        ? `${stepConnector(index, spoken.length)} ${lowerFirst(item)}.`
        : `${sentenceCase(item)}.`,
    )
    .join(' ');
}

/** Key phrase for on-screen bullets: first clause, short, no leading connectors. */
function keyPhrase(sentence: string): string {
  const first = stripEnd(
    sentence.split(/\s+(?:so that|because|which|before|after|while|when)\s+|[,;:]\s/)[0] ??
      sentence,
  )
    .replace(/^(?:first|next|then|finally|now|also|so|and|but),?\s+/i, '')
    .replace(/^(?:you can|you'll|you will|we can|let's)\s+/i, '');
  return sentenceCase(clipWords(first, 8)).replace(/…$/, '');
}

function chunkSentences(sentences: string[], limit: number): string[] {
  const chunks: string[] = [];
  let current: string[] = [];
  let words = 0;
  for (const sentence of sentences) {
    const count = wordCount(sentence);
    if (current.length && words + count > limit) {
      chunks.push(current.join(' '));
      current = [];
      words = 0;
    }
    current.push(sentence);
    words += count;
  }
  if (current.length) chunks.push(current.join(' '));
  return chunks;
}

const tokens = (text: string) =>
  new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(
        (word) => word.length > 2 && !/^(the|and|for|with|png|jpg|jpeg|webp|gif)$/.test(word),
      ),
  );

function hookNarration(tone: ToneKey, title: string, headings: string[]): string {
  const base = stripEnd(title);
  const parts = headings.map((heading) => lowerFirst(stripEnd(toSpokenText(heading))));
  const count = parts.length;
  const cover = count >= 2 && count <= 4 ? listPhrase(parts) : '';
  const n = cardinal(Math.min(count, 10));
  switch (tone) {
    case 'professional':
      return toSpokenText(
        `${base}. ${cover ? `This overview covers ${cover}.` : count > 1 ? `This overview has ${n} parts.` : ''}`,
      );
    case 'technical':
      return toSpokenText(
        `${base}. ${cover ? `We'll walk through ${cover}.` : count > 1 ? `We'll walk through ${n} parts, in order.` : ''}`,
      );
    case 'energetic':
      return toSpokenText(
        `Let's dive into ${lowerFirst(base)}! ${cover ? `In just a few minutes you'll see ${cover}.` : 'Here we go.'}`,
      );
    default:
      return toSpokenText(
        `Welcome! ${sentenceCase(base)}. ${cover ? `We'll cover ${cover}.` : count > 1 ? `We'll go through ${n} short parts.` : ''}`,
      );
  }
}

function summaryNarration(tone: ToneKey, title: string, headings: string[]): string {
  const parts = headings.slice(0, 5).map((heading) => lowerFirst(stripEnd(toSpokenText(heading))));
  const recap =
    parts.length >= 2
      ? `To recap: ${listPhrase(parts)}.`
      : `That covers ${lowerFirst(stripEnd(title))}.`;
  const close =
    tone === 'professional'
      ? 'Thank you for watching.'
      : tone === 'energetic'
        ? "That's it. Now go try it!"
        : tone === 'technical'
          ? 'That is the full walkthrough.'
          : 'Thanks for watching!';
  return toSpokenText(`${recap} ${close}`);
}

/** A short on-screen title for the thumbnail: the title, at most eight words. */
export function thumbnailTextFor(title: string): string {
  const base = stripEnd(title.replaceAll(/\s+/g, ' '));
  return clip(clipWords(base, 8).replace(/…$/, ''), 60);
}

/**
 * Strong deterministic fallback writer. It rewrites supplied text for the ear, groups it into
 * scenes from headings/images/capture steps, paces them by words, and writes an intro and recap in
 * an audience-aware tone. It never states a fact that is not in the supplied evidence; with no
 * materials it produces a clearly limited outline from the topic words alone.
 */
export function writeOfflinePlan(input: WriterInput): WriterOutput {
  const tone = pickTone(input);
  const wps = input.wordsPerSecond ?? 2.6;
  const briefEvidence =
    input.evidence.find((item) => item.id === 'evidence_brief')?.id ??
    input.evidence[0]?.id ??
    'evidence_brief';
  const taken = new Set<string>(input.capture.map((scene) => scene.id));
  const id = (base: string) => {
    let candidate = `scene_${base || 'item'}`.slice(0, 100).replace(/_+$/, '');
    let index = 2;
    while (taken.has(candidate)) candidate = `scene_${base}_${index++}`.slice(0, 120);
    taken.add(candidate);
    return candidate;
  };
  const make = (
    partial: Omit<WriterScene, 'id' | 'seconds' | 'callouts' | 'transition'> & {
      key: string;
      transition?: WriterScene['transition'];
    },
  ): WriterScene => {
    const { key, transition, ...rest } = partial;
    return {
      id: id(key),
      ...rest,
      seconds: Math.min(60, Math.max(2, speechSeconds(rest.narration, wps))),
      transition: transition ?? 'fade',
      callouts: [],
    };
  };

  // 1. Sections from text materials, in natural file order.
  const textMaterials = input.materials
    .filter((material) => material.kind === 'text' && material.text)
    .sort((a, b) => naturalCompare(a.name, b.name));
  const sections: Section[] = textMaterials.flatMap((material) =>
    parseSections(material.text!, humanize(material.name)).map((section) => ({
      ...section,
      evidenceId: material.evidenceId,
      material: material.name,
    })),
  );
  // Merge very short sections into the next one so every scene has something to say.
  const merged: Section[] = [];
  for (const section of sections) {
    const words = wordCount([...section.paragraphs, ...section.bullets].join(' '));
    const previous = merged.at(-1);
    if (previous && words < 10 && previous.evidenceId === section.evidenceId) {
      previous.paragraphs.push(...section.paragraphs, ...section.bullets);
    } else
      merged.push({
        ...section,
        paragraphs: [...section.paragraphs],
        bullets: [...section.bullets],
      });
  }

  // 2. Images: match to sections by name overlap, the rest are ordered and spread out.
  const images = input.materials
    .filter((material) => material.kind === 'image')
    .sort((a, b) => naturalCompare(a.name, b.name));
  const matched = new Map<number, WriterMaterial>();
  const loose: WriterMaterial[] = [];
  for (const image of images) {
    const imageTokens = tokens(image.name);
    let best = -1;
    let score = 0;
    for (const [index, section] of merged.entries()) {
      if (matched.has(index)) continue;
      const sectionTokens = tokens(section.heading);
      const overlap = [...imageTokens].filter((word) => sectionTokens.has(word)).length;
      if (overlap > score) {
        score = overlap;
        best = index;
      }
    }
    if (best >= 0) matched.set(best, image);
    else loose.push(image);
  }

  const sectionScenes: WriterScene[][] = merged.map((section, index) => {
    const image = matched.get(index);
    const spoken =
      section.bullets.length && !section.paragraphs.length
        ? bulletsToSpoken(section.bullets, tone)
        : toSpokenText(
            [
              ...section.paragraphs,
              section.bullets.length ? bulletsToSpoken(section.bullets, tone) : '',
            ].join(' '),
          );
    const chunks = chunkSentences(splitSentences(spoken), 55);
    const onScreen = section.bullets.length
      ? section.bullets
          .slice(0, 4)
          .map((item) => clip(clipWords(stripEnd(onScreenText(item)), 9), 90))
      : chunks.length === 1 && splitSentences(spoken).length >= 3
        ? splitSentences(spoken).slice(0, 3).map(keyPhrase)
        : [];
    return chunks.map((chunk, part) =>
      make({
        key: `${stemOf(section.heading) || 'section'}${part ? `_${part + 1}` : ''}`,
        role: 'content',
        title: clip(part ? `${section.heading} (continued)` : section.heading, 120),
        narration: chunk,
        onScreen: {
          headline: clip(
            clipWords(part ? `${section.heading} (continued)` : section.heading, 9),
            80,
          ),
          bullets: part ? [] : onScreen,
        },
        visual: image && part === 0 ? { kind: 'image', material: image.name } : { kind: 'text' },
        evidenceIds: [section.evidenceId],
        transition: part ? 'cut' : index === 0 ? 'fade' : 'slide',
      }),
    );
  });

  // 3. Spread loose images between sections (or list them when there are no sections).
  const imageScene = (image: WriterMaterial, position: number, total: number): WriterScene => {
    const label = humanize(image.name) || 'the screen';
    const caption = image.caption ? toSpokenText(image.caption) : '';
    const lead =
      total > 1 && !caption && merged.length === 0 ? `${stepConnector(position, total)} ` : '';
    const article = /^(?:the|a|an|this|that|my|our|your)\b/i.test(label) ? '' : 'the ';
    const narration =
      caption ||
      toSpokenText(`${lead}${lead ? 'here is' : 'Here is'} ${article}${lowerFirst(label)}.`);
    return make({
      key: stemOf(image.name) || 'image',
      role: 'content',
      title: clip(sentenceCase(label), 120),
      narration,
      onScreen: { headline: clip(sentenceCase(label), 80), bullets: [] },
      visual: { kind: 'image', material: image.name },
      evidenceIds: [image.evidenceId],
    });
  };
  const content: WriterScene[] = [];
  const looseScenes = loose.map((image, index) => imageScene(image, index, loose.length));
  const groups = sectionScenes;
  if (groups.length === 0) content.push(...looseScenes);
  else {
    const slots = new Map<number, WriterScene[]>();
    for (const [index, scene] of looseScenes.entries()) {
      const slot = Math.round(((index + 1) * groups.length) / (looseScenes.length + 1));
      slots.set(slot, [...(slots.get(slot) ?? []), scene]);
    }
    for (const [index, group] of groups.entries()) {
      content.push(...(slots.get(index) ?? []));
      content.push(...group);
    }
    content.push(...(slots.get(groups.length) ?? []));
  }

  const hasCapture = input.capture.length > 0;
  const topicOnly = content.length === 0 && !hasCapture;
  const limitations: string[] = [];
  if (topicOnly) {
    // Nothing to explain from: frame the topic honestly instead of inventing content.
    const phrases = stripEnd(input.topic)
      .split(/\s*(?:,|;|\band\b|\bthen\b|\bvs\.?\b|\bversus\b|\/|\+)\s*/i)
      .map((phrase) => phrase.trim())
      .filter((phrase) => phrase.length > 2);
    const subject = lowerFirst(stripEnd(input.topic));
    const outline = phrases.length >= 2 ? phrases.slice(0, 5) : [];
    content.push(
      make({
        key: 'overview',
        role: 'content',
        title: 'Overview',
        narration: toSpokenText(
          outline.length
            ? `This video touches on ${listPhrase(outline.map((phrase) => lowerFirst(phrase)))}.`
            : `This video is about ${subject}.`,
        ),
        onScreen: {
          headline: 'Overview',
          bullets: outline.length
            ? outline.map((phrase) => clipWords(sentenceCase(phrase), 8))
            : [clipWords(sentenceCase(stripEnd(input.topic)), 10)],
        },
        visual: { kind: 'text' },
        evidenceIds: [briefEvidence],
        transition: 'slide',
      }),
    );
    if (outline.length >= 3)
      content.push(
        make({
          key: 'big_picture',
          role: 'content',
          title: 'How the pieces relate',
          narration: toSpokenText(
            `Here the pieces appear in the order they were named: ${listPhrase(outline.map((phrase) => lowerFirst(phrase)))}.`,
          ),
          onScreen: { headline: 'In order', bullets: [] },
          visual: {
            kind: 'diagram',
            nodes: outline.map((phrase, index) => ({
              id: `node_${index + 1}`,
              label: clip(clipWords(sentenceCase(phrase), 5), 60),
            })),
            edges: outline.slice(1).map((_, index) => ({
              from: `node_${index + 1}`,
              to: `node_${index + 2}`,
              label: '',
            })),
          },
          evidenceIds: [briefEvidence],
        }),
      );
    content.push(
      make({
        key: 'questions',
        role: 'content',
        title: 'Questions to answer next',
        narration: toSpokenText(
          'A full walkthrough would answer three questions. What it is. Why it matters. And how to get started.',
        ),
        onScreen: {
          headline: 'Three questions',
          bullets: ['What is it?', 'Why does it matter?', 'How do you start?'],
        },
        visual: { kind: 'text' },
        evidenceIds: [briefEvidence],
      }),
    );
    limitations.push(
      'Topic-only offline outline: no source material and no LLM writer, so the narration restates the topic and poses questions; it explains nothing beyond the topic text. Configure an LLM writer (--writer) or supply materials for a real explainer.',
    );
  }

  const headings = content
    .filter((scene) => !scene.title.endsWith('(continued)'))
    .map((scene) => scene.title);
  const hookTitle = input.title || input.topic;
  const first = content[0]?.evidenceIds ?? [];
  const hook = make({
    key: 'hook',
    role: 'hook',
    title: clip(hookTitle, 120),
    narration: topicOnly
      ? toSpokenText(`${stripEnd(hookTitle)}. Here is a short outline.`)
      : hookNarration(
          tone,
          hookTitle,
          hasCapture && !headings.length ? input.capture.map((scene) => scene.title) : headings,
        ),
    onScreen: {
      headline: thumbnailTextFor(hookTitle),
      bullets:
        input.topic && stripEnd(input.topic) !== stripEnd(hookTitle)
          ? [clip(clipWords(stripEnd(input.topic), 14), 90)]
          : [],
    },
    visual: { kind: 'text' },
    evidenceIds: [...new Set([briefEvidence, ...first])].slice(0, 5),
  });
  const summary = make({
    key: 'summary',
    role: 'summary',
    title: 'Summary',
    narration: topicOnly
      ? toSpokenText(
          `That was a short outline of ${lowerFirst(stripEnd(hookTitle))}. For the full story, add source material.`,
        )
      : summaryNarration(
          tone,
          hookTitle,
          hasCapture && !headings.length ? input.capture.map((scene) => scene.title) : headings,
        ),
    onScreen: {
      headline: 'Recap',
      bullets: (topicOnly ? [] : headings.slice(0, 4)).map((heading) =>
        clipWords(sentenceCase(heading), 8),
      ),
    },
    visual: { kind: 'text' },
    evidenceIds: [briefEvidence],
  });

  const captureNarration: Record<string, string> = {};
  for (const [index, scene] of input.capture.entries()) {
    const supplied = scene.narration ? toSpokenText(scene.narration) : '';
    const title = stripEnd(scene.title);
    // Navigation and look-at steps just repeat the scene title; keep only distinct actions.
    const actions = scene.steps.filter((step) => {
      const text = step.toLowerCase();
      return !/^(?:open|look at|go to|observe)\b/.test(text) && !text.includes(title.toLowerCase());
    });
    captureNarration[scene.id] =
      supplied ||
      toSpokenText(
        `${index === 0 ? 'First' : 'Next'}, ${lowerFirst(title)}. ${actions
          .slice(0, 3)
          .map(
            (step, at, all) =>
              `${all.length > 1 ? `${stepConnector(at, all.length)} ` : ''}${all.length > 1 ? lowerFirst(stripEnd(step)) : sentenceCase(stripEnd(step))}.`,
          )
          .join(' ')} Take a moment to look at what is on the screen.`,
      );
  }

  const scenes = [hook, ...content, summary];
  const pronunciations = pronunciationHints([
    ...scenes.map((scene) => scene.narration),
    ...Object.values(captureNarration),
  ]);
  void limitations;
  return {
    tone,
    thumbnailText: thumbnailTextFor(hookTitle),
    pronunciations,
    captureNarration,
    scenes,
  };
}

export const offlineLimitations = (output: WriterOutput, input: WriterInput): string[] => {
  const topicOnly =
    input.materials.filter((material) => material.kind !== 'file').length === 0 &&
    input.capture.length === 0;
  return [
    'Narration was written by the built-in deterministic offline writer: it rewrites supplied text for speech and arranges scenes with templates; it does not summarize, explain, or research beyond the supplied materials.',
    ...(topicOnly
      ? [
          'Topic-only offline outline: no source material and no LLM writer, so the narration restates the topic and poses questions; it explains nothing beyond the topic text. Configure an LLM writer (--writer) or supply materials for a real explainer.',
        ]
      : []),
    ...(output.scenes.length ? [] : []),
  ];
};
