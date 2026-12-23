import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { deriveCaptureScript } from '@tutorialx/adapters';
import { afterEach, expect, it } from 'vitest';

const enabled = process.env.TUTORIALX_MEDIA_E2E === '1' || Boolean(process.env.TUTORIALX_CHROMIUM);
const children: { kill(): void }[] = [];
afterEach(() => children.splice(0).forEach((child) => child.kill()));

async function site() {
  const child = spawn(process.execPath, [resolve('tests/fixtures/site/server.mjs')], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  children.push(child);
  const line = await new Promise<string>((done) =>
    createInterface({ input: child.stdout }).once('line', done),
  );
  return (JSON.parse(line) as { origin: string }).origin;
}

it.skipIf(!enabled)(
  'derives a bounded, read-only, same-origin capture script from a URL and a goal',
  async () => {
    const origin = await site();
    const derived = await deriveCaptureScript({
      url: `${origin}/`,
      goal: 'show pricing and features',
    });
    const scenes = (
      derived.script as { scenes: { id: string; steps: { action: string; url?: string }[] }[] }
    ).scenes;
    expect(scenes.length).toBeGreaterThanOrEqual(3);
    expect(scenes.length).toBeLessThanOrEqual(5);
    const ids = scenes.map((scene) => scene.id);
    expect(ids).toContain('scene_auto_overview');
    expect(ids).toContain('scene_auto_link_1');
    expect(ids).not.toContain('scene_auto_search');
    const flat = JSON.stringify(scenes);
    expect(flat).not.toMatch(/logout|Log out|elsewhere\.example/);
    expect(flat).toContain('Pricing');
    for (const scene of scenes)
      for (const step of scene.steps) {
        expect(['navigate', 'scroll', 'observe']).toContain(step.action);
        if (step.url) expect(new URL(step.url).origin).toBe(origin);
      }
    expect((derived.script as { mutationTargets?: string[] }).mutationTargets).toBeUndefined();
    expect(derived.pages.length).toBeGreaterThanOrEqual(2);
    expect(derived.pages[0]!.text).toContain('Keep every project in one place');
  },
  60_000,
);

it.skipIf(!enabled)(
  'opt-in interactions click same-origin links and type into search without submitting, and declare the mutation target',
  async () => {
    const origin = await site();
    const derived = await deriveCaptureScript({
      url: `${origin}/`,
      goal: 'pricing',
      interactions: true,
    });
    const script = derived.script as {
      scenes: { id: string; steps: { action: string }[] }[];
      mutationTargets: string[];
    };
    expect(script.mutationTargets).toEqual([`${origin}/`]);
    const actions = script.scenes.flatMap((scene) => scene.steps.map((step) => step.action));
    expect(actions).toEqual(expect.arrayContaining(['click', 'fill']));
    expect(JSON.stringify(script)).not.toMatch(/logout|Log out|elsewhere\.example/);
  },
  60_000,
);
