#!/usr/bin/env node
import { readdirSync, readFileSync } from 'node:fs';
// End-to-end TutorialX demo with SUPPLIED narration audio and word timings (no speech synthesis).
// The friendly path that synthesizes narration is run.mjs.
//
//   pnpm build
//   node examples/full-video/supplied-audio.mjs [WORKSPACE_DIR]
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
  review,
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
log('independent review of the review pack (built-in mechanical reviewer)');
await review(jobId);
inspected = status(jobId);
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
const pointer = JSON.parse(readFileSync(join(directory, 'output', 'current.json'), 'utf8'));
for (const variantId of ['landscape']) {
  const folder = join(directory, 'output', variantId, pointer.manifestIds[0]);
  const path = join(folder, 'video.mp4');
  const media = probe(path);
  console.log(
    JSON.stringify(
      {
        variantId,
        video: path,
        durationSeconds: Number(media.format.duration),
        streams: media.streams.map((stream) => `${stream.codec_type}:${stream.codec_name}`),
        files: readdirSync(folder),
      },
      null,
      2,
    ),
  );
}
