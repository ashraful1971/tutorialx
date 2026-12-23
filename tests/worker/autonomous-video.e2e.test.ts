import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, describe, expect, it } from 'vitest';

/**
 * Real-media gate for the autonomous path (topic-only, LLM-written via a fake command writer,
 * repair loop, URL-derived capture). Needs ffmpeg, espeak-ng, a Chromium, and network for
 * `npx hyperframes`; it runs only with TUTORIALX_MEDIA_E2E=1.
 */
const enabled = process.env.TUTORIALX_MEDIA_E2E === '1';
const roots: string[] = [];
const killers: (() => void)[] = [];
afterEach(async () => {
  killers.splice(0).forEach((kill) => kill());
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const bin = resolve('packages/cli/dist/bin.js');
const temp = async () => {
  const root = await mkdtemp(join(tmpdir(), 'tutorialx-auto-'));
  roots.push(root);
  return root;
};

interface Created {
  status: string;
  packages: { video: string; files: string[] }[];
  writer: { writer: string; runner: string | null; limitations: string[]; spokenWords: number };
  decisions: string[];
}
function create(args: string[]): Created {
  const run = spawnSync(process.execPath, [bin, 'video', 'create', '--json', ...args], {
    encoding: 'utf8',
    timeout: 900_000,
    env: { ...process.env, ANTHROPIC_API_KEY: '' },
  });
  expect(run.status, run.stderr.slice(-3000)).toBe(0);
  return (JSON.parse(run.stdout) as { data: Created }).data;
}
function probe(video: string) {
  const run = spawnSync(
    'ffprobe',
    ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', video],
    { encoding: 'utf8' },
  );
  const info = JSON.parse(run.stdout) as {
    streams: { codec_type: string; codec_name: string }[];
    format: { duration: string };
  };
  return {
    streams: info.streams.map((s) => `${s.codec_type}:${s.codec_name}`),
    seconds: Number(info.format.duration),
  };
}
const PACKAGE = [
  'attribution.txt',
  'manifest.json',
  'quality.json',
  'subtitles.srt',
  'subtitles.vtt',
  'thumbnail.jpg',
  'video.mp4',
];

describe.skipIf(!enabled)('autonomous video create (real media)', () => {
  it('makes a topic-only explainer with no materials and labels the offline writer', async () => {
    const workspace = await temp();
    const result = create([
      '--topic',
      'Cache invalidation, TTLs and CDN edge nodes',
      '--title',
      'Why caching matters',
      '--workspace',
      workspace,
    ]);
    expect(result.status).toBe('finished');
    expect(result.writer.writer).toBe('offline-deterministic');
    expect(result.writer.limitations.join(' ')).toMatch(/Topic-only offline outline/);
    const [delivered] = result.packages;
    expect(delivered!.files.sort()).toEqual(PACKAGE);
    const media = probe(delivered!.video);
    expect(media.streams).toEqual(['video:h264', 'audio:aac']);
    expect(media.seconds).toBeGreaterThan(15);
  }, 900_000);

  it('uses an LLM writer through the AgentRunner port, with materials, music, and a labelled plan', async () => {
    const workspace = await temp();
    const materials = join(await temp(), 'm');
    await mkdir(materials);
    await writeFile(
      join(materials, 'guide.md'),
      '# Projects\nAcme tracks projects. It sends updates to everyone on the team.\n',
    );
    const writer = `command:${process.execPath} ${resolve('tests/fixtures/fake-writer.mjs')} good`;
    const result = create([
      '--topic',
      'A tour of Acme',
      '--materials',
      materials,
      '--writer',
      writer,
      '--music',
      'auto',
      '--workspace',
      workspace,
    ]);
    expect(result.status).toBe('finished');
    expect(result.writer).toMatchObject({ writer: 'llm' });
    expect(result.writer.runner).toContain('command:');
    expect(result.decisions.join('\n')).toMatch(/Editorial review/);
    expect(result.decisions.join('\n')).toMatch(/Music: synthesized/);
    expect(probe(result.packages[0]!.video).seconds).toBeGreaterThan(10);
  }, 900_000);

  it('repairs the plan (split long narration, shorten dense text) instead of rerunning identically', async () => {
    const workspace = await temp();
    const plan = join(await temp(), 'plan.json');
    const narration = Array.from(
      { length: 11 },
      (_, i) => `Acme gives teams one shared place for project number ${i + 1} and its updates.`,
    ).join(' ');
    await writeFile(
      plan,
      JSON.stringify([
        {
          id: 'scene_intro',
          title: 'Intro',
          narration: 'Here is a quick look at Acme.',
          visual: { kind: 'text', headline: 'Acme', body: 'Projects' },
          material: null,
          seconds: 4,
        },
        {
          id: 'scene_long',
          title: 'Everything about Acme',
          narration,
          visual: {
            kind: 'text',
            headline: 'Everything you need to know about how teams use Acme every single day',
            body: Array.from({ length: 30 }, (_, i) => `word${i}`).join(' '),
          },
          material: null,
          seconds: 10,
        },
      ]),
    );
    const result = create(['--topic', 'Acme overview', '--plan', plan, '--workspace', workspace]);
    expect(result.status).toBe('finished');
    expect(result.decisions.join('\n')).toMatch(
      /Repair round 1[\s\S]*split \d+-word narration into \d+ scenes/,
    );
    expect(result.writer.writer).toBe('supplied-plan');
  }, 900_000);

  it('derives a read-only capture script from a URL and records it', async () => {
    const workspace = await temp();
    const server = spawn(process.execPath, [resolve('tests/fixtures/site/server.mjs')], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    killers.push(() => server.kill());
    const line = await new Promise<string>((done) =>
      createInterface({ input: server.stdout }).once('line', done),
    );
    const origin = (JSON.parse(line) as { origin: string }).origin;
    const result = create([
      '--topic',
      'Tour of Acme Projects',
      '--url',
      `${origin}/`,
      '--goal',
      'show features and pricing',
      '--workspace',
      workspace,
    ]);
    expect(result.status).toBe('finished');
    expect(result.decisions.join('\n')).toMatch(/read-only/);
    expect(probe(result.packages[0]!.video).seconds).toBeGreaterThan(20);
  }, 900_000);
});
