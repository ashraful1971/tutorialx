import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

/*
 * Open-licensed (SIL OFL) typefaces for designed scenes. They are embedded in the composition, so a
 * video looks the same on every machine and needs no font download while rendering.
 */

export interface LibraryFont {
  family: string;
  /** What it is good for; shown to the visual director. */
  character: string;
  file: string;
  weights: string;
}

const variable = (slug: string, weights: string, subset = 'latin') => ({
  file: `@fontsource-variable/${slug}/files/${slug}-${subset}-wght-normal.woff2`,
  weights,
});

export const FONT_LIBRARY: readonly LibraryFont[] = [
  {
    family: 'TX Space Grotesk',
    character: 'technical, slightly quirky sans',
    ...variable('space-grotesk', '300 700'),
  },
  {
    family: 'TX Bricolage',
    character: 'characterful editorial grotesque, strong headlines',
    ...variable('bricolage-grotesque', '200 800'),
  },
  {
    family: 'TX Archivo',
    character: 'sturdy news and data sans',
    ...variable('archivo', '100 900'),
  },
  {
    family: 'TX Anton',
    character: 'condensed poster capitals, loud single weight',
    file: '@fontsource/anton/files/anton-latin-400-normal.woff2',
    weights: '400',
  },
  { family: 'TX Outfit', character: 'clean geometric sans', ...variable('outfit', '100 900') },
  {
    family: 'TX Manrope',
    character: 'modern neutral sans, good labels',
    ...variable('manrope', '200 800'),
  },
  { family: 'TX Figtree', character: 'friendly clear sans', ...variable('figtree', '300 900') },
  {
    family: 'TX DM Sans',
    character: 'quiet low-contrast sans, good body',
    ...variable('dm-sans', '100 1000'),
  },
  { family: 'TX Nunito', character: 'rounded, warm, playful', ...variable('nunito', '200 1000') },
  { family: 'TX Inter', character: 'interface text', ...variable('inter', '100 900') },
  {
    family: 'TX Fraunces',
    character: 'soft old-style serif with personality',
    ...variable('fraunces', '100 900'),
  },
  {
    family: 'TX Playfair',
    character: 'high-contrast elegant serif',
    ...variable('playfair-display', '400 900'),
  },
  {
    family: 'TX Source Serif',
    character: 'readable bookish serif',
    ...variable('source-serif-4', '200 900'),
  },
  {
    family: 'TX Instrument Serif',
    character: 'refined condensed display serif, single weight',
    file: '@fontsource/instrument-serif/files/instrument-serif-latin-400-normal.woff2',
    weights: '400',
  },
  {
    family: 'TX JetBrains Mono',
    character: 'code and terminal',
    ...variable('jetbrains-mono', '100 800'),
  },
  {
    family: 'TX Bengali',
    character: 'Bangla script; required for Bangla text',
    ...variable('noto-sans-bengali', '100 900', 'bengali'),
  },
];

const require = createRequire(import.meta.url);
const loaded = new Map<string, string>();

/** `@font-face` rules for every library family named in `text`. */
export function libraryFontFaces(text: string): string {
  return FONT_LIBRARY.filter((font) => text.includes(font.family))
    .map((font) => {
      let data = loaded.get(font.family);
      if (!data) {
        data = readFileSync(require.resolve(font.file)).toString('base64');
        loaded.set(font.family, data);
      }
      return `@font-face{font-family:"${font.family}";font-weight:${font.weights};font-style:normal;src:url(data:font/woff2;base64,${data}) format("woff2");}`;
    })
    .join('\n');
}
