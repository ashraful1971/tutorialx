import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rename,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  type BackupManifest,
  backupManifestSchema,
  type CleanupCategory,
  canonicalJson,
  type JobRepository,
  type WorkspaceConfig,
  workspaceConfigSchema,
} from '@tutorialx/contracts';
import { createSqlitePersistence } from '../persistence/sqlite/index.js';
import { canonicalPath, hasCode, isWithin } from './files.js';

const DAY = 86_400_000;
const ACTIVE = new Set(['queued', 'running', 'waiting', 'paused']);

const digestOf = (value: unknown) =>
  createHash('sha256')
    .update(canonicalJson(JSON.parse(JSON.stringify(value))))
    .digest('hex');

async function fileHash(path: string) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    size += chunk.byteLength;
  }
  return { sha256: hash.digest('hex'), sizeBytes: size };
}

// ---------------------------------------------------------------------------------------------
// Cleanup and retention
// ---------------------------------------------------------------------------------------------

export interface CleanupEntry {
  path: string;
  category: CleanupCategory;
  sizeBytes: number;
  mtimeMs: number;
  reason: string;
}
export interface CleanupPlan {
  schemaVersion: 1;
  evaluatedAt: string;
  maxAgeDays: number;
  categories: CleanupCategory[];
  entries: CleanupEntry[];
  protectedSummary: { reason: string; count: number }[];
  totalBytes: number;
  planDigest: string;
}
export interface CleanupOptions {
  /** Absolute project directory; `.tutorialx/` lives directly below it. */
  project: string;
  /** Absolute canonical content root. */
  contentRoot: string;
  repository: JobRepository;
  maxAgeDays: number;
  categories: readonly CleanupCategory[];
  now(): string;
}
const ALL_CATEGORIES: CleanupCategory[] = [
  'cache',
  'abandoned-staging',
  'partial-output',
  'orphan-artifact-object',
  'old-backup',
];

async function entriesOf(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory)).sort();
  } catch (error) {
    if (hasCode(error, 'ENOENT') || hasCode(error, 'ENOTDIR')) return [];
    throw error;
  }
}

async function treeSize(path: string): Promise<{ sizeBytes: number; mtimeMs: number }> {
  const info = await lstat(path);
  if (info.isSymbolicLink()) throw new Error('Cleanup never follows symlinks.');
  if (!info.isDirectory()) return { sizeBytes: info.size, mtimeMs: info.mtimeMs };
  let sizeBytes = 0;
  let mtimeMs = info.mtimeMs;
  for (const name of await entriesOf(path)) {
    const child = await treeSize(join(path, name));
    sizeBytes += child.sizeBytes;
    mtimeMs = Math.max(mtimeMs, child.mtimeMs);
  }
  return { sizeBytes, mtimeMs };
}

async function jobs(repository: JobRepository) {
  const result = [];
  let cursor: string | null = null;
  do {
    const page = await repository.list(cursor, 100);
    result.push(...page.jobs);
    cursor = page.nextCursor;
  } while (cursor);
  return result;
}

/**
 * Lists exactly what a cleanup would delete. Candidates come only from allowlisted disposable
 * locations; source inputs, plans, accepted artifacts, deliveries, and active jobs are never listed.
 */
export async function previewCleanup(options: CleanupOptions): Promise<CleanupPlan> {
  const evaluatedAt = new Date(options.now()).toISOString();
  const cutoff = Date.parse(evaluatedAt) - options.maxAgeDays * DAY;
  const categories = [
    ...new Set(options.categories.length ? options.categories : ALL_CATEGORIES),
  ].sort();
  const entries: CleanupEntry[] = [];
  const protectedCounts = new Map<string, number>();
  const protect = (reason: string, count = 1) =>
    protectedCounts.set(reason, (protectedCounts.get(reason) ?? 0) + count);
  const candidate = async (path: string, category: CleanupCategory, reason: string) => {
    const { sizeBytes, mtimeMs } = await treeSize(path);
    if (mtimeMs > cutoff) return protect('Newer than the retention window.');
    entries.push({
      path: relative(options.project, path).split(sep).join('/'),
      category,
      sizeBytes,
      mtimeMs: Math.round(mtimeMs),
      reason,
    });
  };

  if (categories.includes('cache'))
    for (const name of await entriesOf(join(options.project, '.tutorialx', 'cache')))
      if (name !== '.gitignore')
        await candidate(
          join(options.project, '.tutorialx', 'cache', name),
          'cache',
          'Rebuildable cache.',
        );

  if (categories.includes('old-backup')) {
    const backups = join(options.project, '.tutorialx', 'backups');
    const names = await entriesOf(backups);
    const dated = [];
    for (const name of names) dated.push({ name, ...(await treeSize(join(backups, name))) });
    dated.sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (dated.length) protect('Most recent backup is always retained.');
    for (const old of dated.slice(1))
      await candidate(join(backups, old.name), 'old-backup', 'Superseded workspace backup.');
  }

  const needsJobs = categories.some((value) =>
    ['abandoned-staging', 'partial-output', 'orphan-artifact-object'].includes(value),
  );
  if (needsJobs) {
    const records = await jobs(options.repository);
    const jobsRoot = join(options.contentRoot, 'jobs');
    for (const record of records) {
      const id = record.brief.id;
      const directory = (await entriesOf(jobsRoot)).find((name) => name.startsWith(`${id}-`));
      if (!directory) continue;
      const base = join(jobsRoot, directory);
      if (ACTIVE.has(record.status.lifecycle)) {
        protect('Job is active or paused; its work files may still be needed.');
        continue;
      }
      if (categories.includes('abandoned-staging')) {
        for (const name of await entriesOf(join(base, 'work/artifacts/staging')))
          await candidate(
            join(base, 'work/artifacts/staging', name),
            'abandoned-staging',
            'Unaccepted staged bytes of a finished job.',
          );
        for (const name of await entriesOf(join(base, 'output')))
          if (/^\.(?:hyperframes|remotion)-/.test(name))
            await candidate(
              join(base, 'output', name),
              'abandoned-staging',
              'Attempt-scoped renderer staging directory.',
            );
      }
      if (categories.includes('partial-output'))
        for (const name of await entriesOf(join(base, 'output')))
          if (/^\..*\.partial(?:\..*)?$/.test(name) || /^\.tutorialx-.*\.tmp$/.test(name))
            await candidate(
              join(base, 'output', name),
              'partial-output',
              'Partial render output never accepted.',
            );
      if (categories.includes('orphan-artifact-object')) {
        const accepted = new Set<string>();
        let cursor: string | null = null;
        do {
          const page = await options.repository.artifacts(id, cursor, 100);
          for (const artifact of page.artifacts)
            if (artifact.storage.kind === 'local') accepted.add(artifact.storage.path);
          cursor = page.nextCursor;
        } while (cursor);
        protect('Accepted artifact payload.', accepted.size);
        const objects = join(base, 'work/artifacts/objects');
        for (const attempt of await entriesOf(objects))
          for (const artifactId of await entriesOf(join(objects, attempt)))
            for (const object of await entriesOf(join(objects, attempt, artifactId))) {
              const path = join(objects, attempt, artifactId, object);
              const key = relative(base, path).split(sep).join('/');
              if (accepted.has(key)) continue;
              await candidate(
                path,
                'orphan-artifact-object',
                'Object not referenced by any accepted artifact.',
              );
            }
      }
    }
  }
  entries.sort((a, b) => a.path.localeCompare(b.path));
  const protectedSummary = [...protectedCounts]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => a.reason.localeCompare(b.reason));
  return {
    schemaVersion: 1,
    evaluatedAt,
    maxAgeDays: options.maxAgeDays,
    categories,
    entries,
    protectedSummary,
    totalBytes: entries.reduce((sum, entry) => sum + entry.sizeBytes, 0),
    // Stable inputs only, so apply can verify that nothing but time has changed.
    planDigest: digestOf({ categories, maxAgeDays: options.maxAgeDays, entries }),
  };
}

/** Applies exactly a previously reviewed plan. A changed workspace requires a fresh preview. */
export async function applyCleanup(
  options: CleanupOptions,
  confirmedDigest: string,
): Promise<{ deleted: string[]; freedBytes: number }> {
  const current = await previewCleanup(options);
  if (current.planDigest !== confirmedDigest)
    throw new Error('The workspace changed since the preview; review a new cleanup plan.');
  const deleted: string[] = [];
  let freedBytes = 0;
  const project = await realpath(options.project);
  for (const entry of current.entries) {
    const path = resolve(project, entry.path);
    if (!isWithin(project, path)) throw new Error('Cleanup target escapes the project.');
    const info = await lstat(path).catch(() => null);
    if (!info || info.isSymbolicLink()) continue;
    await rm(path, { recursive: true, force: true });
    deleted.push(entry.path);
    freedBytes += entry.sizeBytes;
  }
  return { deleted, freedBytes };
}

// ---------------------------------------------------------------------------------------------
// Backups
// ---------------------------------------------------------------------------------------------

export interface BackupOptions {
  project: string;
  destination: string;
  workspaceId: string;
  now(): string;
  newId(prefix: string): string;
}

async function metadataVersion(filename: string): Promise<number> {
  const sqlite = await import('node:sqlite');
  const database = new sqlite.DatabaseSync(filename, { readOnly: true });
  try {
    return Number(database.prepare('PRAGMA user_version').get()?.user_version ?? 0);
  } finally {
    database.close();
  }
}

/**
 * Consistent metadata backup: a SQLite snapshot (VACUUM INTO, safe with WAL) plus the workspace
 * configuration. Read-only for the workspace; job content (inputs, deliveries) is not copied or touched.
 */
export async function createWorkspaceBackup(options: BackupOptions) {
  const project = await realpath(options.project);
  const state = join(project, '.tutorialx');
  const database = join(state, 'metadata.sqlite');
  if (!(await lstat(database).catch(() => null))?.isFile())
    throw new Error('Workspace metadata database not found.');
  const id = options.newId('backup');
  const directory = join(resolve(options.destination), id);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const sqlite = await import('node:sqlite');
  const source = new sqlite.DatabaseSync(database, { readOnly: false });
  try {
    source.exec('PRAGMA busy_timeout=5000');
    source.prepare('VACUUM INTO ?').run(join(directory, 'metadata.sqlite'));
  } finally {
    source.close();
  }
  await copyFile(join(state, 'workspace.json'), join(directory, 'workspace.json'));
  const files = [];
  for (const name of ['metadata.sqlite', 'workspace.json'])
    files.push({ path: name, ...(await fileHash(join(directory, name))) });
  const draft = {
    schemaVersion: 1 as const,
    id,
    createdAt: new Date(options.now()).toISOString(),
    workspaceId: options.workspaceId,
    metadataSchemaVersion: await metadataVersion(join(directory, 'metadata.sqlite')),
    files,
  };
  const manifest = backupManifestSchema.parse({ ...draft, checksum: digestOf(draft) });
  const handle = await open(join(directory, 'backup.json'), 'wx', 0o600);
  await handle.writeFile(`${JSON.stringify(manifest, null, 2)}\n`);
  await handle.close();
  return { directory, manifest };
}

export async function verifyWorkspaceBackup(directory: string): Promise<BackupManifest> {
  const root = resolve(directory);
  const { readFile } = await import('node:fs/promises');
  const manifest = backupManifestSchema.parse(
    JSON.parse(await readFile(join(root, 'backup.json'), 'utf8')),
  );
  const { checksum: _checksum, ...body } = manifest;
  if (digestOf(body) !== manifest.checksum) throw new Error('Backup manifest checksum mismatch.');
  for (const file of manifest.files) {
    const measured = await fileHash(resolve(root, file.path)).catch(() => null);
    if (!measured || measured.sha256 !== file.sha256 || measured.sizeBytes !== file.sizeBytes)
      throw new Error(`Backup file ${file.path} is missing or corrupt.`);
  }
  return manifest;
}

/**
 * Restores metadata after verification. An existing database is moved aside, never deleted, so a
 * failed rollback can itself be undone. The restored schema version is reported, not rewritten.
 */
export async function restoreWorkspaceBackup(options: {
  project: string;
  backup: string;
  now(): string;
}) {
  const manifest = await verifyWorkspaceBackup(options.backup);
  const state = join(await realpath(options.project), '.tutorialx');
  await mkdir(state, { recursive: true, mode: 0o700 });
  const stamp = new Date(options.now()).toISOString().replace(/[^0-9]/g, '');
  const movedAside: string[] = [];
  for (const name of ['metadata.sqlite', 'metadata.sqlite-wal', 'metadata.sqlite-shm']) {
    const existing = join(state, name);
    if (await lstat(existing).catch(() => null)) {
      await rename(existing, `${existing}.replaced-${stamp}`);
      movedAside.push(`${name}.replaced-${stamp}`);
    }
  }
  await copyFile(join(resolve(options.backup), 'metadata.sqlite'), join(state, 'metadata.sqlite'));
  return { manifest, movedAside };
}

// ---------------------------------------------------------------------------------------------
// Migrations
// ---------------------------------------------------------------------------------------------

export interface MigrationStep {
  id: 'metadata-schema' | 'relocate-content-root';
  description: string;
  from: string | number;
  to: string | number;
  reversible: boolean;
}
export interface MigrationPlan {
  workspaceId: string;
  steps: MigrationStep[];
  backupRequired: boolean;
  refusal: string | null;
}

async function engineMetadataVersion(): Promise<number> {
  const directory = await mkdtemp(join(tmpdir(), 'tutorialx-schema-probe-'));
  try {
    const filename = join(directory, 'probe.sqlite');
    const store = await createSqlitePersistence({
      filename,
      workspaceId: 'probe',
      now: () => new Date().toISOString(),
    });
    await store.repository.initialize();
    await store.repository.close();
    return await metadataVersion(filename);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function planWorkspaceMigration(options: {
  project: string;
  workspace: WorkspaceConfig;
  relocateContentRoot: string | null;
}): Promise<MigrationPlan> {
  const project = await realpath(options.project);
  const steps: MigrationStep[] = [];
  let refusal: string | null = null;
  const database = join(project, '.tutorialx', 'metadata.sqlite');
  if ((await lstat(database).catch(() => null))?.isFile()) {
    const current = await metadataVersion(database);
    const latest = await engineMetadataVersion();
    if (current > latest)
      refusal = `Metadata schema ${current} is newer than this engine supports (${latest}); upgrade the engine.`;
    else if (current < latest)
      steps.push({
        id: 'metadata-schema',
        description: 'Apply transactional additive metadata migrations.',
        from: current,
        to: latest,
        reversible: false,
      });
  }
  if (options.relocateContentRoot) {
    const target = await canonicalPath(resolve(project, options.relocateContentRoot));
    const state = join(project, '.tutorialx');
    if (isWithin(target, project) || isWithin(state, target) || isWithin(target, state))
      refusal = 'The new content root must be separate from the project and private state.';
    else if ((await entriesOf(target)).length)
      refusal = 'The new content root must not already contain files.';
    steps.push({
      id: 'relocate-content-root',
      description:
        'Copy content to the new root, verify every checksum, then switch the configuration. The old tree is retained.',
      from: options.workspace.contentRoot,
      to: options.relocateContentRoot,
      reversible: true,
    });
  }
  return {
    workspaceId: options.workspace.id,
    steps,
    backupRequired: steps.some((step) => !step.reversible || step.id === 'relocate-content-root'),
    refusal,
  };
}

async function copyTreeVerified(source: string, target: string): Promise<number> {
  let count = 0;
  await mkdir(target, { recursive: true, mode: 0o700 });
  for (const name of await entriesOf(source)) {
    const from = join(source, name);
    const to = join(target, name);
    const info = await lstat(from);
    if (info.isSymbolicLink())
      throw new Error(`Refusing to copy symlink ${relative(source, from)}.`);
    if (info.isDirectory()) count += await copyTreeVerified(from, to);
    else {
      await mkdir(dirname(to), { recursive: true, mode: 0o700 });
      await copyFile(from, to);
      const [a, b] = await Promise.all([fileHash(from), fileHash(to)]);
      if (a.sha256 !== b.sha256) throw new Error(`Copy verification failed for ${name}.`);
      count++;
    }
  }
  return count;
}

/**
 * Applies a migration only after the caller has made a verified backup. Nothing is deleted: the
 * previous content tree and previous metadata remain available for rollback.
 */
export async function applyWorkspaceMigration(options: {
  project: string;
  workspace: WorkspaceConfig;
  relocateContentRoot: string | null;
  backup: { manifest: BackupManifest };
  now(): string;
}) {
  const plan = await planWorkspaceMigration(options);
  if (plan.refusal) throw new Error(plan.refusal);
  const project = await realpath(options.project);
  const applied: string[] = [];
  const retained: string[] = [];
  for (const step of plan.steps) {
    if (step.id === 'metadata-schema') {
      const store = await createSqlitePersistence({
        filename: join(project, '.tutorialx', 'metadata.sqlite'),
        workspaceId: options.workspace.id,
        now: options.now,
      });
      await store.repository.initialize();
      await store.repository.close();
    } else {
      const from = await realpath(resolve(project, options.workspace.contentRoot));
      const to = await canonicalPath(resolve(project, options.relocateContentRoot!));
      const files = await copyTreeVerified(from, to);
      const updated = workspaceConfigSchema.parse({
        ...options.workspace,
        revision: options.workspace.revision + 1,
        contentRoot: options.relocateContentRoot,
      });
      const temporary = join(project, '.tutorialx', `workspace.json.${process.pid}.tmp`);
      const handle = await open(temporary, 'wx', 0o600);
      await handle.writeFile(`${JSON.stringify(updated, null, 2)}\n`);
      await handle.sync();
      await handle.close();
      await rename(temporary, join(project, '.tutorialx', 'workspace.json'));
      retained.push(from);
      applied.push(`${step.id}:${files} files`);
      continue;
    }
    applied.push(step.id);
  }
  return { applied, retained, backupId: options.backup.manifest.id };
}
