import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ActionResponse, JsonObject } from '@tutorialx/contracts';
import { afterEach, expect, it } from 'vitest';
import { createActionService } from '../../packages/cli/src/index.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const key = (name: string) => createHash('sha256').update(name).digest('hex');

async function device(role: 'operator' | 'creative' = 'operator') {
  const directory = await mkdtemp(resolve(tmpdir(), 'tutorialx-portable-cli-'));
  roots.push(directory);
  let count = 0;
  const call = (action: string, params: JsonObject = {}, identity: string | null = null) =>
    createActionService({
      projectDirectory: directory,
      authority: { actorId: 'test_operator', actions: ['*'], roles: [], principalRole: role },
    }).execute({
      apiVersion: 1,
      requestId: `request_${count++}`,
      action,
      params,
      expectedRevision: null,
      idempotencyKey: identity ? key(identity) : null,
    });
  return { directory, call };
}
const data = (response: ActionResponse): JsonObject => {
  if (response.status !== 'ok') throw new Error(JSON.stringify(response));
  return response.data;
};

it('exports and imports through public actions, with previews first and operator-only authority', async () => {
  const a = await device();
  const b = await device();
  data(await a.call('workspace.init'));
  data(await b.call('workspace.init'));
  const created = data(
    await a.call(
      'job.create',
      { title: 'Portable', topic: 'Move me', audience: 'Anyone' },
      'create',
    ),
  );
  const exported = data(
    await a.call('bundle.export', {
      jobId: created.jobId as string,
      destination: join(a.directory, 'bundles'),
    }),
  );
  const bundlePath = exported.path as string;
  const preview = data(await b.call('bundle.import', { bundlePath }));
  expect(preview).toMatchObject({ dryRun: true, directory: null, jobId: created.jobId });
  expect(data(await b.call('job.list')).items).toEqual([]);
  const imported = data(await b.call('bundle.import', { bundlePath, dryRun: false }));
  expect(imported.dryRun).toBe(false);
  expect((data(await b.call('job.list')).items as JsonObject[]).map((item) => item.jobId)).toEqual([
    created.jobId,
  ]);
  const again = await b.call('bundle.import', { bundlePath, dryRun: false });
  expect(again).toMatchObject({ status: 'error', error: { code: 'REVISION_CONFLICT' } });

  const creative = await device('creative');
  data(await creative.call('workspace.init'));
  const params: Record<string, JsonObject> = {
    'bundle.export': { jobId: 'job_x', destination: '/x' },
    'bundle.import': { bundlePath: '/x' },
    'workspace.clean': {},
    'workspace.backup': { destination: '/x' },
    'workspace.migrate': {},
  };
  for (const [action, input] of Object.entries(params))
    expect(await creative.call(action, input)).toMatchObject({
      status: 'error',
      error: { code: 'POLICY_DENIED' },
    });
});

it('previews cleanup by default and backs up before migrations', async () => {
  const a = await device();
  data(await a.call('workspace.init'));
  const created = data(
    await a.call('job.create', { title: 'Clean', topic: 'T', audience: 'A' }, 'c'),
  );
  const cache = join(a.directory, '.tutorialx/cache');
  await mkdir(cache, { recursive: true });
  await writeFile(join(cache, 'old.bin'), 'x');
  await utimes(join(cache, 'old.bin'), new Date('2020-01-01'), new Date('2020-01-01'));
  const preview = data(await a.call('workspace.clean', { categories: ['cache'] }));
  expect(preview.applied).toBe(false);
  const plan = preview.plan as { planDigest: string; entries: { path: string }[] };
  expect(plan.entries.map((entry) => entry.path)).toEqual(['.tutorialx/cache/old.bin']);
  await stat(join(cache, 'old.bin'));
  const applied = data(
    await a.call('workspace.clean', { categories: ['cache'], confirmPlanDigest: plan.planDigest }),
  );
  expect(applied).toMatchObject({ applied: true, deleted: ['.tutorialx/cache/old.bin'] });
  await expect(stat(join(cache, 'old.bin'))).rejects.toThrow();
  const backup = data(
    await a.call('workspace.backup', { destination: join(a.directory, 'backups') }),
  );
  expect(backup.manifest).toMatchObject({ metadataSchemaVersion: expect.any(Number) });
  expect(data(await a.call('workspace.migrate')).applied).toBe(false);
  expect((created.jobId as string).startsWith('job_')).toBe(true);
});
