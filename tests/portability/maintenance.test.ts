import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyCleanup,
  applyWorkspaceMigration,
  createLocalWorkspaceLayout,
  createSqlitePersistence,
  createWorkspaceBackup,
  planWorkspaceMigration,
  previewCleanup,
  restoreWorkspaceBackup,
  verifyWorkspaceBackup,
} from '@tutorialx/adapters';
import { initializeWorkspace } from '@tutorialx/core';
import { afterEach, expect, it } from 'vitest';
import { fixtureJob, fixtureMutation } from '../conformance/repository-suite.js';
import { digest, timestamp } from '../fixtures/contracts.js';

const roots: string[] = [];
const stores: Awaited<ReturnType<typeof createSqlitePersistence>>[] = [];
afterEach(async () => {
  // Windows cannot delete a database file that is still open.
  for (const store of stores.splice(0)) await store.repository.close();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const sha = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const OLD = new Date('2026-01-01T00:00:00Z');
const NOW = '2026-12-01T00:00:00Z';

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), 'tutorialx-maint-'));
  roots.push(root);
  const project = join(root, 'app');
  await mkdir(project);
  const layout = createLocalWorkspaceLayout(project);
  const { configuration } = await initializeWorkspace(layout, {
    newId: (prefix) => `${prefix}_maint`,
    now: () => timestamp,
  });
  const store = await createSqlitePersistence({
    filename: join(project, '.tutorialx/metadata.sqlite'),
    workspaceId: configuration.id,
    now: () => timestamp,
  });
  stores.push(store);
  await store.repository.initialize();
  const content = join(project, configuration.contentRoot);
  const make = async (id: string, lifecycle: 'finished' | 'running') => {
    const job = fixtureJob(id);
    job.brief.workspaceId = configuration.id;
    await store.repository.create(job);
    const mutation = fixtureMutation(job);
    mutation.job.status.lifecycle = lifecycle;
    const directory = join(content, 'jobs', `${id}-demo`);
    await mkdir(join(directory, 'work/artifacts/objects/att/art/'), { recursive: true });
    await mkdir(join(directory, 'work/artifacts/staging/stale'), { recursive: true });
    await mkdir(join(directory, 'input/sources/s1'), { recursive: true });
    await mkdir(join(directory, 'output'), { recursive: true });
    const bytes = 'accepted';
    mutation.artifacts = [
      {
        schemaVersion: 1,
        id: `art_${id}`,
        createdAt: timestamp,
        workspaceId: configuration.id,
        jobId: id,
        kind: 'text',
        mimeType: 'text/plain',
        storage: { kind: 'local', path: 'work/artifacts/objects/att/art/kept' },
        digest: sha(bytes),
        sizeBytes: bytes.length,
        media: null,
        provenance: {
          stageId: 's',
          attemptId: 'att',
          inputDigests: [],
          provider: null,
          settingsDigest: digest,
          templateDigest: null,
        },
      },
    ];
    await store.repository.commit(mutation);
    const files = {
      kept: join(directory, 'work/artifacts/objects/att/art/kept'),
      orphan: join(directory, 'work/artifacts/objects/att/art/orphan'),
      staged: join(directory, 'work/artifacts/staging/stale/part'),
      source: join(directory, 'input/sources/s1/original.md'),
      delivery: join(directory, 'output/final.mp4'),
      partial: join(directory, 'output/.op.partial.mp4'),
      current: join(directory, 'output/.current-delivery.json'),
    };
    for (const [name, path] of Object.entries(files)) {
      await writeFile(path, name === 'kept' ? bytes : `${name}-bytes`);
      await utimes(path, OLD, OLD);
    }
    await utimes(join(directory, 'work/artifacts/staging/stale'), OLD, OLD);
    return files;
  };
  await mkdir(join(project, '.tutorialx/cache'), { recursive: true });
  await writeFile(join(project, '.tutorialx/cache/model.bin'), 'cache');
  await utimes(join(project, '.tutorialx/cache/model.bin'), OLD, OLD);
  return { root, project, store, configuration, content, make };
}

const options = (w: Awaited<ReturnType<typeof workspace>>, extra = {}) => ({
  project: w.project,
  contentRoot: w.content,
  repository: w.store.repository,
  maxAgeDays: 30,
  categories: [],
  now: () => NOW,
  ...extra,
});
const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

it('previews cleanup without deleting and never lists inputs, accepted artifacts, deliveries, or active jobs', async () => {
  const w = await workspace();
  const done = await w.make('job_done', 'finished');
  const active = await w.make('job_active', 'running');
  const plan = await previewCleanup(options(w));
  const paths = plan.entries.map((entry) => entry.path);
  expect(paths.some((p) => p.endsWith('job_done-demo/work/artifacts/objects/att/art/orphan'))).toBe(
    true,
  );
  expect(paths.some((p) => p.endsWith('job_done-demo/work/artifacts/staging/stale'))).toBe(true);
  expect(paths.some((p) => p.endsWith('job_done-demo/output/.op.partial.mp4'))).toBe(true);
  expect(paths).toContain('.tutorialx/cache/model.bin');
  const forbidden = [done.kept, done.source, done.delivery, done.current, ...Object.values(active)];
  for (const file of forbidden) expect(paths.some((p) => file.endsWith(p))).toBe(false);
  expect(plan.protectedSummary.some((entry) => /active or paused/.test(entry.reason))).toBe(true);
  expect(plan.protectedSummary.some((entry) => /Accepted artifact/.test(entry.reason))).toBe(true);
  for (const file of Object.values(done)) expect(await exists(file)).toBe(true);
});

it('applies only the reviewed plan, preserves protected content, and refuses a stale confirmation', async () => {
  const w = await workspace();
  const done = await w.make('job_done', 'finished');
  const plan = await previewCleanup(options(w));
  await expect(applyCleanup(options(w), 'f'.repeat(64))).rejects.toThrow(
    /changed since the preview/,
  );
  const result = await applyCleanup(options(w), plan.planDigest);
  expect(result.deleted.length).toBe(plan.entries.length);
  expect(await exists(done.orphan)).toBe(false);
  expect(await exists(done.staged)).toBe(false);
  expect(await exists(done.partial)).toBe(false);
  expect(await exists(join(w.project, '.tutorialx/cache/model.bin'))).toBe(false);
  for (const protectedFile of [done.kept, done.source, done.delivery, done.current])
    expect(await exists(protectedFile)).toBe(true);
  // A new orphan after the preview invalidates a previously reviewed plan.
  await writeFile(done.orphan, 'again');
  await utimes(done.orphan, OLD, OLD);
  const again = await previewCleanup(options(w));
  await writeFile(`${done.orphan}2`, 'late');
  await utimes(`${done.orphan}2`, OLD, OLD);
  await expect(applyCleanup(options(w), again.planDigest)).rejects.toThrow(
    /changed since the preview/,
  );
  expect(await exists(done.orphan)).toBe(true);
});

it('creates a verified consistent metadata backup and restores without deleting the replaced database', async () => {
  const w = await workspace();
  await w.make('job_done', 'finished');
  const backup = await createWorkspaceBackup({
    project: w.project,
    destination: join(w.root, 'backups'),
    workspaceId: w.configuration.id,
    now: () => NOW,
    newId: (prefix) => `${prefix}_one`,
  });
  expect(backup.manifest.metadataSchemaVersion).toBeGreaterThanOrEqual(3);
  await verifyWorkspaceBackup(backup.directory);
  expect(await readdir(backup.directory)).toEqual([
    'backup.json',
    'metadata.sqlite',
    'workspace.json',
  ]);
  await w.store.repository.close();
  const restored = await restoreWorkspaceBackup({
    project: w.project,
    backup: backup.directory,
    now: () => NOW,
  });
  expect(restored.movedAside.length).toBe(1);
  expect(await exists(join(w.project, '.tutorialx', restored.movedAside[0]!))).toBe(true);
  const reopened = await createSqlitePersistence({
    filename: join(w.project, '.tutorialx/metadata.sqlite'),
    workspaceId: w.configuration.id,
    now: () => timestamp,
  });
  await reopened.repository.initialize();
  expect((await reopened.repository.read('job_done'))?.status.lifecycle).toBe('finished');
  await writeFile(join(backup.directory, 'metadata.sqlite'), 'corrupt');
  await expect(verifyWorkspaceBackup(backup.directory)).rejects.toThrow(/corrupt/);
  await reopened.repository.close();
});

it('relocates the content root by copy-verify-switch, retaining every original file', async () => {
  const w = await workspace();
  const done = await w.make('job_done', 'finished');
  await w.store.repository.close();
  const target = join(w.root, 'new-content');
  const preview = await planWorkspaceMigration({
    project: w.project,
    workspace: w.configuration,
    relocateContentRoot: target,
  });
  expect(preview).toMatchObject({ refusal: null, backupRequired: true });
  expect(preview.steps.map((step) => step.id)).toEqual(['relocate-content-root']);
  const backup = await createWorkspaceBackup({
    project: w.project,
    destination: join(w.root, 'backups'),
    workspaceId: w.configuration.id,
    now: () => NOW,
    newId: (prefix) => `${prefix}_two`,
  });
  const result = await applyWorkspaceMigration({
    project: w.project,
    workspace: w.configuration,
    relocateContentRoot: target,
    backup,
    now: () => NOW,
  });
  expect(result.applied[0]).toMatch(/^relocate-content-root:\d+ files$/);
  const config = JSON.parse(await readFile(join(w.project, '.tutorialx/workspace.json'), 'utf8'));
  expect(config).toMatchObject({ contentRoot: target, revision: w.configuration.revision + 1 });
  for (const original of [done.source, done.delivery, done.kept]) {
    expect(await exists(original)).toBe(true);
    const moved = original.replace(w.content, target);
    expect(await readFile(moved, 'utf8')).toBe(await readFile(original, 'utf8'));
  }
  // The destination must be empty and separate from the project.
  expect(
    (
      await planWorkspaceMigration({
        project: w.project,
        workspace: w.configuration,
        relocateContentRoot: target,
      })
    ).refusal,
  ).toMatch(/must not already contain/);
  expect(
    (
      await planWorkspaceMigration({
        project: w.project,
        workspace: w.configuration,
        relocateContentRoot: w.root,
      })
    ).refusal,
  ).toMatch(/separate from the project/);
  // A link to a folder containing the project is the same overlap under another name.
  const alias = join(w.root, 'alias');
  await symlink(w.root, alias, 'junction');
  expect(
    (
      await planWorkspaceMigration({
        project: w.project,
        workspace: w.configuration,
        relocateContentRoot: alias,
      })
    ).refusal,
  ).toMatch(/separate from the project/);
});

it('plans a metadata migration and refuses a schema newer than the engine', async () => {
  const w = await workspace();
  await w.store.repository.close();
  const { DatabaseSync } = await import('node:sqlite');
  const file = join(w.project, '.tutorialx/metadata.sqlite');
  const database = new DatabaseSync(file);
  database.exec('PRAGMA user_version=99');
  database.close();
  expect(
    (
      await planWorkspaceMigration({
        project: w.project,
        workspace: w.configuration,
        relocateContentRoot: null,
      })
    ).refusal,
  ).toMatch(/newer than this engine/);
  const current = new DatabaseSync(file);
  current.exec('PRAGMA user_version=3');
  current.close();
  const plan = await planWorkspaceMigration({
    project: w.project,
    workspace: w.configuration,
    relocateContentRoot: null,
  });
  expect(plan.refusal).toBeNull();
});
