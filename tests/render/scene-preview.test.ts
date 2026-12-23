import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  captionHighlight,
  previewScenes,
  renderMusicBed,
  serializeDynamicAss,
} from '@tutorialx/adapters';
import { compileMotionScene, cueInNarration, motionClock } from '@tutorialx/core';
import { chromium } from 'playwright';
import { afterAll, describe, expect, it } from 'vitest';

const root = await mkdtemp(join(tmpdir(), 'tutorialx-preview-test-'));
afterAll(() => rm(root, { recursive: true, force: true }));

const compile = (html: string, css = '') =>
  compileMotionScene({ html, css }, { rootId: 'node_x', assetIds: ['logo'] });

describe('designed scene markup', () => {
  it.each([
    ['script', '<script>alert(1)</script>', ''],
    ['event handler', '<div onclick="x()">a</div>', ''],
    ['iframe', '<iframe src="https://example.com"></iframe>', ''],
    ['foreign object', '<svg><foreignObject></foreignObject></svg>', ''],
    ['remote image', '<img src="https://example.com/a.png">', ''],
    ['unknown asset', '<img data-asset="other">', ''],
    ['script url', '<svg><use href="javascript:alert(1)"/></svg>', ''],
    ['remote css', '<div class="a">a</div>', '.a{background:url(https://example.com/a.png)}'],
    ['css import', '<div>a</div>', '@import "https://example.com/a.css";'],
    ['closing the style element', '<div>a</div>', '.a{color:red}</style><script>x</script>'],
    ['escaped css', '<div class="a">a</div>', '.a{background:\\75 rl(https://example.com)}'],
    ['page-level css', '<div>a</div>', 'body{display:none}'],
  ])('refuses %s', (_name, html, css) => {
    expect(compile(html, css).ok).toBe(false);
  });

  it('keeps every rule inside its own scene', () => {
    const result = compile(
      '<div class="a">a</div>',
      '.a{color:red;animation:in 1s both}@keyframes in{to{opacity:1}}',
    );
    expect(result).toMatchObject({ ok: true });
    if (result.ok) {
      expect(result.css).toContain('#node_x');
      expect(result.css).not.toMatch(/(^|\})\s*\.a\s*\{/);
      expect(result.css).not.toMatch(/@keyframes in\b/);
    }
  });

  it('reaches the copies an svg <use> makes, without touching the page', () => {
    const result = compile(
      '<svg><defs><g id="jet"><path class="ink" d="M0 0"/></g></defs><use href="#jet"/></svg><div class="a">a</div>',
      '.ink{fill:red}.scene .a{color:blue}path{stroke:red}div{color:green}',
    );
    if (!result.ok) throw new Error(result.issues.join());
    expect(result.html).toContain('class="ink node_x-ink"');
    expect(result.css).toContain('\n.node_x-ink{fill:red}');
    expect(result.css).toContain('\npath{stroke:red}');
    expect(result.css).not.toMatch(/\ndiv\{/);
  });

  it('times cues from the spoken words', () => {
    const words = ['One', 'two', 'three', 'four'].map((text, at) => ({
      text,
      startUs: at * 1_000_000,
      endUs: (at + 0.8) * 1_000_000,
    }));
    const clock = motionClock([{ id: 'here', phrase: 'three four' }], {
      durationSeconds: 5,
      words,
    });
    expect(clock['c-here']).toBeGreaterThan(1.5);
    expect(clock['c-here']).toBeLessThanOrEqual(2.1);
    expect(cueInNarration('Three, four', 'One two three four.')).toBe(true);
    expect(cueInNarration('four five', 'One two three four.')).toBe(false);
  });
});

it('highlights the spoken word in a readable tint and cannot be escaped by the text', () => {
  expect(captionHighlight('#FFD84D')).toBe('#ffd84d');
  const lifted = captionHighlight('#1A2A6C');
  expect(Number.parseInt(lifted.slice(1, 3), 16)).toBeGreaterThan(0x80);
  const word = (text: string, at: number) => ({
    text,
    range: { startUs: at * 500_000, endUs: at * 500_000 + 400_000 },
  });
  const ass = serializeDynamicAss(
    {
      cues: [{ sceneId: 'a', words: [word('Hello', 0), word('{\\\\p1}there', 1)] }],
    } as unknown as Parameters<typeof serializeDynamicAss>[0],
    { width: 1080, height: 1920, highlight: '#B3261E' },
  );
  const lines = ass.split('\n').filter((line) => line.startsWith('Dialogue:'));
  expect(lines).toHaveLength(2);
  expect(lines[0]).toMatch(/\{\\1c&H[0-9A-F]+&\}Hello\{\\r\}/i);
  expect(ass).not.toContain('{\\p1}');
});

it('composes a different, seamless music bed per mood', () => {
  const calm = renderMusicBed('calm');
  expect(calm.subarray(0, 4).toString()).toBe('RIFF');
  expect(calm.equals(renderMusicBed('calm'))).toBe(true);
  expect(calm.equals(renderMusicBed('upbeat'))).toBe(false);
}, 60_000);

const executable = process.env.TUTORIALX_CHROMIUM ?? chromium.executablePath();
const hasBrowser = await readFile(executable).then(
  () => true,
  () => false,
);
describe.skipIf(!hasBrowser)('scene preview', () => {
  const issues = async (html: string, css: string, seconds = 3) => {
    const [result] = await previewScenes(
      [
        {
          sceneId: 'x',
          width: 1920,
          height: 1080,
          theme: { brandName: '', primaryColor: '#112233', fontFamily: 'Inter' },
          assets: {},
          times: [0.2, seconds],
          captionBand: null,
          node: {
            id: 'node_x',
            kind: 'markup',
            sceneId: 'x',
            range: { startUs: 0, endUs: seconds * 1_000_000 },
            layer: 0,
            html,
            css: `.t{position:absolute;font-size:90px;line-height:1.1;white-space:nowrap}${css}`,
            assets: {},
            variables: { '--bg': '#ffffff', '--text': '#111111', '--body': 'sans-serif' },
          },
        },
      ],
      root,
    );
    return result!.issues.join('\n');
  };
  const word = (text: string, name: string) => `<div class="t ${name}">${text}</div>`;

  it('passes a clean layout, and text that is only shown between the pictures', async () => {
    expect(
      await issues(
        word('Clean', 'a') + word('Brief', 'b'),
        '.a{left:200px;top:200px}.b{left:200px;top:600px;opacity:0;animation:blink 3s both}@keyframes blink{0%,30%{opacity:0}40%,60%{opacity:1}70%,100%{opacity:0}}',
      ),
    ).toBe('');
  });

  it('reports overlap, cut-off, tiny and never-shown text', async () => {
    const found = await issues(
      word('Left', 'a') +
        word('Right', 'b') +
        word('Outside', 'c') +
        word('Tiny', 'd') +
        word('Ghost', 'e'),
      '.a{left:200px;top:200px}.b{left:240px;top:210px}.c{left:1800px;top:500px}.d{left:200px;top:800px;font-size:12px}.e{left:200px;top:600px;opacity:0}',
    );
    expect(found).toMatch(/"Left" and "Right" overlap/);
    expect(found).toMatch(/"Outside" runs outside the frame/);
    expect(found).toMatch(/"Tiny"/);
    expect(found).toMatch(/"Ghost" never becomes visible/);
  }, 30_000);
});
