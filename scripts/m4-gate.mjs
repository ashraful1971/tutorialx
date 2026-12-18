// M4 integration gate runner. Requires real PostgreSQL and redis-server; it fails (never skips)
// when they are missing. See docs/cloud-deployment.md for what the gate does and does not prove.
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const url = process.env.TUTORIALX_TEST_POSTGRES_URL;
if (!url) {
  console.error(
    'Set TUTORIALX_TEST_POSTGRES_URL to a PostgreSQL URL whose role can create schemas.',
  );
  process.exit(2);
}
if (spawnSync('redis-server', ['--version']).status !== 0) {
  console.error('redis-server is required on PATH.');
  process.exit(2);
}
const report = join(mkdtempSync(join(tmpdir(), 'tutorialx-m4-')), 'report.json');
const run = spawnSync(
  process.execPath,
  [
    process.env.npm_execpath ?? 'pnpm',
    'exec',
    'vitest',
    'run',
    'tests/cloud/m4-gate.test.ts',
  ].filter(Boolean),
  {
    stdio: 'inherit',
    env: { ...process.env, TUTORIALX_M4_GATE_REQUIRED: '1', GATE_REPORT: report },
  },
);
if (run.status !== 0) process.exit(run.status ?? 1);
process.stdout.write(`${(await import('node:fs')).readFileSync(report, 'utf8')}\n`);
