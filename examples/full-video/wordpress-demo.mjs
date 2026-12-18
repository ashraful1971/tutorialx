#!/usr/bin/env node
// WordPress feature tutorial: the repo's WordPress plugin fixture (PHP built-in server, no database)
// is reset, recorded while the plugin settings are changed, narrated, and delivered.
//
//   pnpm build
//   PLAYWRIGHT_BROWSERS_PATH=... TUTORIALX_CHROMIUM=/path/to/chromium node examples/full-video/wordpress-demo.mjs [WORKSPACE_DIR]
//
// Needs `php` in addition to the capture prerequisites in docs/full-video.md.
import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { createVideoCli, makeMaterials, root, workspaceFrom } from './assets.mjs';
import { probe } from './lib.mjs';

const workspace = workspaceFrom(process.argv[2]);
mkdirSync(workspace, { recursive: true });
const port = await new Promise((resolve, reject) => {
  const probeServer = createServer();
  probeServer.once('error', reject);
  probeServer.listen(0, '127.0.0.1', () => {
    const { port: free } = probeServer.address();
    probeServer.close(() => resolve(free));
  });
});
const origin = `http://127.0.0.1:${port}`;
const token = 'example-wordpress-token';
const server = spawn(
  'php',
  ['-S', `127.0.0.1:${port}`, join(root, 'tests', 'fixtures', 'wordpress-plugin', 'router.php')],
  {
    env: {
      ...process.env,
      TUTORIALX_FIXTURE_STATE: join(workspace, 'wordpress-options.json'),
      TUTORIALX_FIXTURE_TOKEN: token,
    },
    stdio: 'ignore',
  },
);
try {
  for (let attempt = 0; ; attempt++) {
    try {
      if ((await fetch(`${origin}/api/state`)).ok) break;
    } catch {
      // not listening yet
    }
    if (attempt > 100) throw new Error('The PHP fixture did not start.');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const page = `${origin}/wp-admin/options-general.php?page=tutorialx-fixture`;
  const script = {
    mutationTargets: [`${origin}/wp-admin/options-general.php`],
    recipes: { wp_reset: { resetUrl: `${origin}/__fixture/reset`, tokenEnv: 'WP_FIXTURE_TOKEN' } },
    scenes: [
      {
        id: 'scene_plugin_settings',
        title: 'Configure the plugin',
        narration:
          'Open the plugin settings under Settings. Enter a site title and an accent color, then save.',
        target: page,
        setupRecipeId: 'wp_reset',
        transition: 'fade',
        steps: [
          {
            action: 'navigate',
            url: page,
            description: 'Open the plugin settings',
            expected: [{ kind: 'visible', locator: { by: 'test-id', value: 'wp-site-title' } }],
          },
          {
            action: 'fill',
            locator: { by: 'label', value: 'Site title' },
            value: 'Recorded WordPress Feature',
            description: 'Enter the site title',
            expected: [{ kind: 'visible', locator: { by: 'test-id', value: 'wp-site-title' } }],
          },
          {
            action: 'fill',
            locator: { by: 'test-id', value: 'wp-accent' },
            value: '#00aa44',
            description: 'Enter the accent color',
            expected: [{ kind: 'visible', locator: { by: 'test-id', value: 'wp-accent' } }],
          },
          {
            action: 'click',
            locator: { by: 'role', role: 'button', name: 'Save plugin settings' },
            description: 'Save the settings',
            expected: [
              {
                kind: 'text',
                locator: { by: 'css', value: '[role="status"]' },
                text: 'Plugin settings saved.',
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
    { name: 'result', text: 'The plugin now uses the new title and color.' },
  ]);
  const result = createVideoCli(
    [
      '--topic',
      'Configuring the TutorialX WordPress plugin',
      '--materials',
      materials,
      '--capture-script',
      scriptFile,
      '--voice',
      'espeak-ng',
      '--workspace',
      workspace,
    ],
    { env: { ...process.env, WP_FIXTURE_TOKEN: token } },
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
