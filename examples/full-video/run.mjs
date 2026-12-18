#!/usr/bin/env node
// Friendly end-to-end demo: materials + topic -> narrated, captioned, checked MP4.
//
//   pnpm build
//   node examples/full-video/run.mjs [WORKSPACE_DIR]
//
// Needs: ffmpeg, ffprobe, espeak-ng (local voice), a Chromium/Chrome HyperFrames can find, and network
// access for `npx hyperframes@0.9.70`. No hosted services, no API keys. The narration is
// SYNTHESIZED by the worker; nothing is hand-written except the three sentences below.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createVideoCli, makeMaterials, workspaceFrom } from './assets.mjs';
import { probe } from './lib.mjs';

const workspace = workspaceFrom(process.argv[2]);
const materials = join(workspace, 'input-materials');
makeMaterials(materials, [
  {
    name: 'dashboard_overview',
    text: 'This is the dashboard. It shows the status of every project at a glance.',
  },
  {
    name: 'settings_panel',
    text: 'Open the settings panel to change the title and the accent color.',
  },
  {
    name: 'publish_step',
    text: 'When everything looks right, publish and share the result with your team.',
  },
]);
const result = createVideoCli([
  '--topic',
  'A quick tour of the project dashboard',
  '--materials',
  materials,
  '--voice',
  'espeak-ng',
  '--workspace',
  workspace,
]);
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
