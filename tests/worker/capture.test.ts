import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { JsonObject } from '@tutorialx/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { runLocalReviewer } from '../../packages/cli/src/index.js';
import { cleanupHarness, createHarness, harnessScene, useFakeRenderer } from './harness.js';

const hasMedia = spawnSync('ffmpeg', ['-version']).status === 0;
const chromium = process.env.TUTORIALX_CHROMIUM;
const children: ChildProcess[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGTERM');
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  await cleanupHarness();
});

async function demo() {
  const root = await mkdtemp(join(tmpdir(), 'tutorialx-demo-'));
  roots.push(root);
  const child = spawn(
    process.execPath,
    [
      'tests/fixtures/demo-app/server.mjs',
      '--state',
      join(root, 'state.json'),
      '--fixture-token',
      'worker-test',
    ],
    { cwd: resolve('.'), stdio: ['ignore', 'pipe', 'pipe'] },
  );
  children.push(child);
  const line = await new Promise<string>((done, reject) => {
    createInterface({ input: child.stdout }).once('line', done);
    child.once('exit', () => reject(new Error('fixture exited')));
  });
  return {
    origin: (JSON.parse(line) as { origin: string }).origin,
    state: join(root, 'state.json'),
  };
}

const step = (
  id: string,
  extra: Record<string, unknown>,
  expected: JsonObject[],
  dwellUs = 200_000,
) => ({
  id,
  description: `Step ${id}`,
  evidenceIds: ['evidence_one'],
  expected,
  dwellUs,
  ...extra,
});

describe.skipIf(!hasMedia || !chromium)('worker browser capture', () => {
  it('records an approved demo-app flow and draws cursor, focus, and callouts in the composition', async () => {
    useFakeRenderer();
    const fixture = await demo();
    const settings = `${fixture.origin}/admin/settings`;
    const harness = await createHarness({
      ceiling: { allowedOrigins: [fixture.origin], mutationTargets: [settings] },
      overrides: {
        policy: {
          mode: 'review',
          maxAttempts: 1,
          allowedOrigins: [fixture.origin],
          mutationTargets: [settings],
        },
      },
      scenes: ({ evidenceId }) => [
        harnessScene(
          'scene_intro',
          { kind: 'text', headline: 'Settings', body: 'Demo' },
          evidenceId,
          '',
        ),
        {
          ...harnessScene(
            'scene_demo',
            {
              kind: 'browser',
              target: settings,
              setupRecipeId: null,
              focus: null,
              maskRegions: [],
              steps: [
                step('open', { action: 'navigate', url: settings }, [
                  { kind: 'visible', locator: { by: 'test-id', value: 'site-title' } },
                ]),
                step(
                  'title',
                  {
                    action: 'fill',
                    locator: { by: 'label', value: 'Site title' },
                    value: 'Worker demo',
                  },
                  [{ kind: 'visible', locator: { by: 'test-id', value: 'site-title' } }],
                ),
                step(
                  'save',
                  {
                    action: 'click',
                    locator: { by: 'role', role: 'button', name: 'Save changes' },
                  },
                  [
                    {
                      kind: 'text',
                      locator: { by: 'css', value: '[role="status"]' },
                      text: 'Settings saved.',
                    },
                  ],
                ),
              ],
            },
            evidenceId,
            'Fill in the title and save the settings.',
          ),
          transition: 'fade',
        },
      ],
    });
    await harness.request('job.run', 'run');
    const ran = await harness.worker();
    expect(ran.handled[0]!.outcome, JSON.stringify(await harness.attempts())).toBe('waiting');
    expect(JSON.parse(await readFile(fixture.state, 'utf8'))).toMatchObject({
      siteTitle: 'Worker demo',
    });
    const root = spawnSync('bash', ['-c', `ls -d ${harness.directory}/*/jobs/${harness.jobId}-*`], {
      encoding: 'utf8',
    }).stdout.trim();
    const graphFile = spawnSync('bash', ['-c', `ls ${root}/work/render/*/index.html`], {
      encoding: 'utf8',
    }).stdout.trim();
    const html = await readFile(graphFile, 'utf8');
    expect(html).toContain('class="clip media"');
    for (const marker of [
      'class="clip cursor"',
      'class="clip ripple"',
      'class="clip focus"',
      'class="clip callout"',
      'class="clip transition fade"',
    ])
      expect(html).toContain(marker);
    expect(
      await runLocalReviewer({ projectDirectory: harness.directory, jobId: harness.jobId }),
    ).toMatchObject([{ outcome: 'pass' }]);
    await harness.request('job.export', 'export');
    expect((await harness.worker()).handled[0]!.outcome).toBe('finished');
  }, 240_000);
});
