#!/usr/bin/env node
import { readFileSync } from 'node:fs';
// End-to-end TutorialX demo: asset-only explainer with supplied narration -> checked MP4.
//
//   pnpm build
//   node examples/full-video/run.mjs [WORKSPACE_DIR]
//
// Needs: ffmpeg, ffprobe, espeak-ng (to synthesize the demo narration locally), a Chromium or
// Chrome install that HyperFrames can find, and network access for `npx hyperframes@0.9.70`.
// Everything runs through the public CLI: init, job create, source create, job submit, plan.approve,
// job.run, `worker run --once`, job.export, `worker run --once`. No hosted speech or API keys.
import { join } from 'node:path';
import {
  act,
  createDemoJob,
  jobDirectory,
  log,
  probe,
  status,
  useWorkspace,
  worker,
} from './lib.mjs';

useWorkspace(process.argv[2]);
const { jobId, revision: afterApproval } = createDemoJob();
let revision = afterApproval;

// 4. Produce: the worker executes the approved job; export publishes the checked package.
log('job.run -> worker (capture, render, mix, caption, quality checks)');
revision = act('job.run', { jobId }, revision, 'run').data.revision;
worker();
let inspected = status(jobId);
console.error(
  `status after run: ${inspected.lifecycle}/${inspected.waitReason} delivery=${inspected.delivery}`,
);
log('job.export -> worker (delivery package)');
revision = inspected.revision;
act('job.export', { jobId }, revision, 'export');
worker();
inspected = status(jobId);
console.error(`final status: ${inspected.lifecycle} delivery=${inspected.delivery}`);
if (inspected.lifecycle !== 'finished') {
  console.error(
    JSON.stringify(act('events', { jobId, afterCursor: 0 }).data, null, 2).slice(-4000),
  );
  process.exit(1);
}

// 5. Independent verification of the delivered file.
const directory = jobDirectory(jobId);
const delivery = JSON.parse(readFileSync(join(directory, 'output', 'current.json'), 'utf8'));
for (const [variantId, value] of Object.entries(delivery.variants)) {
  const video = value.files.find((file) => file.role === 'video');
  const path = join(directory, 'output', video.path);
  const media = probe(path);
  console.log(
    JSON.stringify(
      {
        variantId,
        video: path,
        durationSeconds: Number(media.format.duration),
        streams: media.streams.map((stream) => `${stream.codec_type}:${stream.codec_name}`),
        files: value.files.map((file) => file.path),
      },
      null,
      2,
    ),
  );
}
