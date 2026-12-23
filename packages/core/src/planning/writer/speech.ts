/**
 * Deterministic rewriting of written text into text that reads well aloud and captions cleanly.
 * It only rewrites form (abbreviations, symbols, markdown, long sentences); it never adds facts.
 */

const SMALL = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
];
const ORDINAL: Record<string, string> = {
  '1st': 'first',
  '2nd': 'second',
  '3rd': 'third',
  '4th': 'fourth',
  '5th': 'fifth',
  '6th': 'sixth',
  '7th': 'seventh',
  '8th': 'eighth',
  '9th': 'ninth',
  '10th': 'tenth',
};

const ABBREVIATIONS: [RegExp, string][] = [
  [/\be\.g\.,?/gi, 'for example,'],
  [/\bi\.e\.,?/gi, 'that is,'],
  [/\betc\.(?=\s+[A-Z])/g, 'and so on.'],
  [/\betc\.?/gi, 'and so on'],
  [/\bvs\.?(?=\s)/gi, 'versus'],
  [/\bapprox\.(?=\s)/gi, 'approximately'],
  [/\bw\/o\b/gi, 'without'],
  [/\bw\/(?=\s)/gi, 'with'],
  [/\bDr\.(?=\s)/g, 'Doctor'],
  [/\bMr\.(?=\s)/g, 'Mister'],
  [/\bMrs\.(?=\s)/g, 'Missus'],
  [/\bMs\.(?=\s)/g, 'Ms'],
  [/\bFAQs?\b/g, 'frequently asked questions'],
  [/\bASAP\b/g, 'as soon as possible'],
  [/\bFYI\b/g, 'for your information'],
];

/** Voice-engine respellings for acronyms and tool names that engines commonly mispronounce. */
const KNOWN_PRONUNCIATIONS: Record<string, string> = {
  API: 'A P I',
  APIs: 'A P Is',
  CLI: 'C L I',
  URL: 'U R L',
  URLs: 'U R Ls',
  UI: 'U I',
  UX: 'U X',
  HTML: 'H T M L',
  CSS: 'C S S',
  JSON: 'jason',
  YAML: 'yammel',
  SQL: 'sequel',
  SQLite: 'S Q lite',
  GUI: 'gooey',
  CPU: 'C P U',
  GPU: 'G P U',
  SSH: 'S S H',
  HTTP: 'H T T P',
  HTTPS: 'H T T P S',
  CI: 'C I',
  CD: 'C D',
  PDF: 'P D F',
  SaaS: 'sass',
  OAuth: 'oh auth',
  npm: 'N P M',
  pnpm: 'P N P M',
  nginx: 'engine X',
  WordPress: 'Word Press',
  GitHub: 'Git Hub',
  macOS: 'mac O S',
  iOS: 'eye O S',
  TutorialX: 'Tutorial X',
};

export function numberToWords(value: number): string {
  if (!Number.isInteger(value) || value < 0) return String(value);
  if (value <= 12) return SMALL[value]!;
  return String(value);
}

/** Remove markdown, code, and HTML and keep the readable words. */
export function stripMarkup(text: string): string {
  return text
    .replaceAll(/```[\s\S]*?```/g, ' ')
    .replaceAll(/<[^>]+>/g, ' ')
    .replaceAll(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replaceAll(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replaceAll(/`([^`]+)`/g, '$1')
    .replaceAll(/^\s{0,3}#{1,6}\s+/gm, '')
    .replaceAll(/^\s*>\s?/gm, '')
    .replaceAll(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
    .replaceAll(/(\*\*|__|\*|_)(\S(?:.*?\S)?)\1/g, '$2')
    .replaceAll(/[|]{1,}/g, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim();
}

/** `https://docs.example.com/a/b?x=1` -> `docs dot example dot com`. */
export function spokenUrl(url: string): string {
  try {
    const host = new URL(url.startsWith('http') ? url : `https://${url}`).hostname.replace(
      /^www\./,
      '',
    );
    return host.replaceAll('.', ' dot ');
  } catch {
    return 'the link';
  }
}

export function expandForSpeech(text: string): string {
  let result = stripMarkup(text);
  result = result.replaceAll(/\bhttps?:\/\/[^\s)>\]]+/gi, (url) => spokenUrl(url));
  result = result.replaceAll(
    /\b(?:[a-z0-9-]+\.)+(?:com|org|net|io|dev|app|ai|co)(?:\/[^\s]*)?/gi,
    (url) => spokenUrl(url),
  );
  for (const [pattern, replacement] of ABBREVIATIONS)
    result = result.replaceAll(pattern, replacement);
  result = result
    .replaceAll(/\$(\d[\d,]*(?:\.\d+)?)/g, '$1 dollars')
    .replaceAll(/(\d)\s?%/g, '$1 percent')
    .replaceAll(/\b(\d+(?:\.\d+)?)\s?x\b/gi, '$1 times')
    .replaceAll(/\bv(\d+(?:\.\d+)*)\b/gi, 'version $1')
    .replaceAll(/(\d)-(\d)/g, '$1 to $2')
    .replaceAll(/(\d),(\d{3})\b/g, '$1$2')
    .replaceAll(/\s&\s/g, ' and ')
    .replaceAll(/\s\+\s/g, ' plus ')
    .replaceAll(/\s[-–—]{1,2}\s/g, ', ')
    .replaceAll(/\s*→\s*/g, ' then ')
    .replaceAll(/\s*->\s*/g, ' then ')
    .replaceAll(/[()[\]{}<>]/g, ' ')
    .replaceAll(/[_*#~^=]/g, ' ');
  result = result.replaceAll(/\b(\d+(?:st|nd|rd|th))\b/g, (match) => ORDINAL[match] ?? match);
  // Small standalone counts read better as words ("3 steps" -> "three steps").
  result = result.replaceAll(
    /(^|[\s,;:])(\d{1,2})(?=\s+(?!to\b)[A-Za-z])/g,
    (match, lead: string, digits: string) => {
      const value = Number(digits);
      return value <= 10 ? `${lead}${numberToWords(value)}` : match;
    },
  );
  return result
    .replaceAll(/\s+/g, ' ')
    .replaceAll(/\s+([,.;:!?])/g, '$1')
    .trim();
}

export function splitSentences(text: string): string[] {
  const sentences: string[] = [];
  let current = '';
  const parts = text
    .replaceAll(/\s+/g, ' ')
    .trim()
    .split(/(?<=[.!?])\s+(?=[A-Z0-9"'])/);
  for (const part of parts) {
    current = part.trim();
    if (current) sentences.push(current);
  }
  return sentences;
}

export const wordCount = (text: string): number => text.split(/\s+/).filter(Boolean).length;

const SPLIT_POINTS = [/;\s+/, /,\s+(?:and|but|so|then|while)\s+/i, /\.?\s+(?:and then)\s+/i];

/** Split a sentence longer than `maximum` words at the clause break nearest its middle. */
export function splitLongSentence(sentence: string, maximum = 28): string[] {
  if (wordCount(sentence) <= maximum) return [sentence];
  const words = wordCount(sentence);
  for (const point of SPLIT_POINTS) {
    let best: { index: number; length: number } | null = null;
    const flags = point.flags.includes('g') ? point.flags : `${point.flags}g`;
    for (const match of sentence.matchAll(new RegExp(point.source, flags))) {
      const before = wordCount(sentence.slice(0, match.index));
      if (before < 5 || words - before < 5) continue;
      const distance = Math.abs(before - words / 2);
      if (!best || distance < Math.abs(wordCount(sentence.slice(0, best.index)) - words / 2))
        best = { index: match.index, length: match[0].length };
    }
    if (best) {
      const head = sentence.slice(0, best.index).replace(/[,;]$/, '').trim();
      let tail = sentence.slice(best.index + best.length).trim();
      tail = tail.charAt(0).toUpperCase() + tail.slice(1);
      return [...splitLongSentence(`${head}.`, maximum), ...splitLongSentence(tail, maximum)];
    }
  }
  // No clause boundary: break at a word boundary near the middle.
  const list = sentence.split(' ');
  const middle = Math.ceil(list.length / 2);
  return [
    `${list.slice(0, middle).join(' ')}.`,
    `${list.slice(middle).join(' ')}`.replace(/^./, (c) => c.toUpperCase()),
  ];
}

const ensureEnd = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

/** Written text -> short spoken sentences (each at most `maxWords`), ready for TTS and captions. */
export function toSpokenText(text: string, maxWords = 28): string {
  const expanded = expandForSpeech(text);
  if (!expanded) return '';
  return splitSentences(expanded)
    .flatMap((sentence) => splitLongSentence(ensureEnd(sentence), maxWords))
    .map((sentence) => ensureEnd(sentence.trim()))
    .join(' ');
}

/** Respelling hints for acronyms/tool names present in the text (known list plus ALL-CAPS runs). */
export function pronunciationHints(texts: readonly string[]): Record<string, string> {
  const hints: Record<string, string> = {};
  const joined = texts.join(' ');
  for (const [word, respelling] of Object.entries(KNOWN_PRONUNCIATIONS))
    if (new RegExp(`\\b${word}\\b`).test(joined)) hints[word] = respelling;
  for (const match of joined.matchAll(/\b[A-Z]{2,5}\b/g)) {
    const word = match[0];
    const pronounceable = word.length >= 4 && /[AEIOU]/.test(word);
    if (
      !(word in hints) &&
      !pronounceable &&
      !/^(?:AND|THE|FOR|NOT|BUT|ALL|NEW|OFF|ON)$/.test(word)
    )
      hints[word] = [...word].join(' ');
  }
  return hints;
}

/** Reading-time estimate in seconds at `wordsPerSecond`, with a short lead-in and tail. */
export function speechSeconds(text: string, wordsPerSecond = 2.6): number {
  return Math.round((wordCount(text) / wordsPerSecond + 0.8) * 10) / 10;
}

/** Natural ordering for file names: img2 before img10. */
export function naturalCompare(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

/** Best-effort BCP-47 guess from the script of the text; Latin text defaults to `fallback`. */
export function detectLanguage(text: string, fallback = 'en-US'): string {
  const counts: [string, RegExp][] = [
    ['bn-BD', /[\u0980-\u09FF]/g],
    ['hi-IN', /[\u0900-\u097F]/g],
    ['ar-SA', /[\u0600-\u06FF]/g],
    ['ru-RU', /[\u0400-\u04FF]/g],
    ['ja-JP', /[\u3040-\u30FF]/g],
    ['ko-KR', /[\uAC00-\uD7AF]/g],
    ['zh-CN', /[\u4E00-\u9FFF]/g],
  ];
  let best = { code: fallback, count: 0 };
  for (const [code, pattern] of counts) {
    const count = text.match(pattern)?.length ?? 0;
    if (count > best.count) best = { code, count };
  }
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  return best.count >= 3 && best.count / Math.max(1, letters) > 0.3 ? best.code : fallback;
}

/** Short on-screen text: markup removed, URLs reduced to their host, otherwise as written. */
export function onScreenText(text: string): string {
  return stripMarkup(text)
    .replaceAll(/\bhttps?:\/\/[^\s)>\]]+/gi, (url) => {
      try {
        return new URL(url).hostname.replace(/^www\./, '');
      } catch {
        return '';
      }
    })
    .replaceAll(/\s+/g, ' ')
    .trim();
}
