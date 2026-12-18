#!/usr/bin/env node
// Failure-injection drills against the real pipeline (see docs/local-recovery.md).
//   node examples/full-video/drills.mjs recover [WORKSPACE]   kill the worker mid-job, restart it
//   node examples/full-video/drills.mjs cancel [WORKSPACE]    cancel while the renderer is running
// Prints one JSON document with the attempt history and final status.
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  act,
  attempts,
  createDemoJob,
  review,
  status,
  useWorkspace,
  worker,
  workspace,
} from './lib.mjs';

const [drill, directory] = process.argv.slice(2);
useWorkspace(directory);
const { jobId, revision } = createDemoJob();
const cli = join(
  fileURLToPath(new URL('../..', import.meta.url)),
  'packages',
  'cli',
  'dist',
  'bin.js',
);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const { jobId: _ignored, ...rest } = { jobId };
void rest;
let current = act('job.run', { jobId }, revision, 'run').data.revision;

if (drill === 'recover') {
  const crashed = worker(['--lease-ms', '2000'], {
    ...process.env,
    TUTORIALX_WORKER_FAULT: 'finalize:running',
  });
  const afterCrash = {
    exitStatus: crashed.status,
    signal: crashed.signal,
    job: status(jobId),
    attempts: await attempts(),
  };
  worker(['--lease-ms', '2000']);
  const checked = status(jobId);
  await review(jobId);
  act('job.export', { jobId }, status(jobId).revision, 'export');
  worker(['--lease-ms', '2000']);
  console.log(
    JSON.stringify(
      { drill, afterCrash, checked, final: status(jobId), attempts: await attempts() },
      null,
      2,
    ),
  );
} else if (drill === 'cancel') {
  const child = spawn(
    'node',
    [cli, 'worker', 'run', '--once', '--json', '--workspace', workspace],
    {
      stdio: 'ignore',
    },
  );
  const exited = new Promise((resolve) => child.once('close', resolve));
  const deadline = Date.now() + 240_000;
  for (;;) {
    const list = await attempts();
    if (list.some((item) => item.stage === 'render' && item.status === 'running')) break;
    if (Date.now() > deadline) throw new Error('render did not start');
    await sleep(500);
  }
  act('job.cancel', { jobId }, status(jobId).revision, 'cancel');
  const started = Date.now();
  await Promise.race([exited, sleep(60_000)]);
  console.log(
    JSON.stringify(
      {
        drill,
        workerExitedWithinMs: Date.now() - started,
        job: status(jobId),
        attempts: await attempts(),
      },
      null,
      2,
    ),
  );
  child.kill('SIGKILL');
} else throw new Error('Choose recover or cancel.');
void current;
