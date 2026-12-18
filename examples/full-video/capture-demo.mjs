#!/usr/bin/env node
// Scripted browser-capture demo: a local demo web app is recorded while the worker clicks through
// its settings page; cursor, focus ring, callouts and transitions are drawn in the HyperFrames
// composition and the narration is synthesized. The demo app is the repo's test fixture.
//
//   pnpm build
//   PLAYWRIGHT_BROWSERS_PATH=... TUTORIALX_CHROMIUM=/path/to/chromium node examples/full-video/capture-demo.mjs [WORKSPACE_DIR]
//
// Capture drives Chromium through Playwright; set TUTORIALX_CHROMIUM when it is not auto-discovered.
import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createVideoCli, makeMaterials, root, workspaceFrom } from './assets.mjs';
import { probe } from './lib.mjs';

const workspace = workspaceFrom(process.argv[2]);
mkdirSync(workspace, { recursive: true });
const token = 'example-fixture-token';
const server = spawn(
  process.execPath,
  [
    join(root, 'tests', 'fixtures', 'demo-app', 'server.mjs'),
    '--state',
    join(workspace, 'demo-state.json'),
    '--fixture-token',
    token,
  ],
  { stdio: ['ignore', 'pipe', 'inherit'] },
);
try {
  const { origin } = JSON.parse(
    await new Promise((resolve, reject) => {
      createInterface({ input: server.stdout }).once('line', resolve);
      server.once('exit', () => reject(new Error('demo app exited')));
    }),
  );
  const settings = `${origin}/admin/settings`;
  const visible = (value) => ({ kind: 'visible', locator: { by: 'test-id', value } });
  const script = {
    mutationTargets: [settings],
    recipes: {
      demo_reset: { resetUrl: `${origin}/__fixture/reset`, tokenEnv: 'DEMO_FIXTURE_TOKEN' },
    },
    scenes: [
      {
        id: 'scene_settings_flow',
        title: 'Change the site title',
        narration:
          'Open the settings page, type a new site title, and press save. The page confirms the change.',
        target: settings,
        setupRecipeId: 'demo_reset',
        transition: 'slide',
        steps: [
          {
            action: 'navigate',
            url: settings,
            description: 'Open the settings page',
            expected: [visible('site-title')],
          },
          {
            action: 'fill',
            locator: { by: 'label', value: 'Site title' },
            value: 'Spring launch',
            description: 'Type the new title',
            expected: [visible('site-title')],
          },
          {
            action: 'click',
            locator: { by: 'role', role: 'button', name: 'Save changes' },
            description: 'Save the settings',
            expected: [
              {
                kind: 'text',
                locator: { by: 'css', value: '[role="status"]' },
                text: 'Settings saved.',
              },
            ],
          },
        ],
      },
    ],
  };
  const scriptFile = join(workspace, 'capture-script.json');
  writeFileSync(scriptFile, JSON.stringify(script, null, 2));
  const materials = join(workspace, 'input-materials');
  makeMaterials(materials, [
    { name: 'recap', text: 'That is all it takes. The new title is live.' },
  ]);
  const result = createVideoCli(
    [
      '--topic',
      'Changing the site title in the demo app',
      '--materials',
      materials,
      '--capture-script',
      scriptFile,
      '--voice',
      'espeak-ng',
      '--workspace',
      workspace,
    ],
    { env: { ...process.env, DEMO_FIXTURE_TOKEN: token } },
  );
  if (result.status !== 'finished')
    throw new Error(`Not finished: ${result.status} ${result.message}`);
  const [delivered] = result.packages;
  const media = probe(delivered.video);
  console.log(
    JSON.stringify(
      {
        video: delivered.video,
        durationSeconds: Number(media.format.duration),
        streams: media.streams.map((stream) => `${stream.codec_type}:${stream.codec_name}`),
        files: readdirSync(delivered.directory),
      },
      null,
      2,
    ),
  );
} finally {
  server.kill('SIGTERM');
}
