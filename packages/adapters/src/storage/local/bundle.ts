import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import { dirname, join, normalize, relative, resolve, sep } from 'node:path';
import {
  type ApprovalRecord,
  type ArtifactManifest,
  BUNDLE_FORMAT,
  type BundleManifest,
  canonicalJson,
  type EvidenceRecord,
  type JobRecord,
  type JobRepository,
  type JobRevisionRepository,
  type OperationRecord,
  type PlanRevision,
  type ResearchRepository,
  type SourceManifest,
  type StageAttempt,
  stageAttemptSchema,
  type WorkflowRepository,
  type WorkflowSnapshot,
  type WorkspaceLayout,
} from '@tutorialx/contracts';
import {
  type BundleImportPreparation,
  BundlePolicyError,
  findBundleSecrets,
  isExcludedBundlePath,
  portableSourceReference,
  prepareBundleImport,
  resolveSourceReference,
  sealBundleManifest,
  verifyBundleManifest,
} from '@tutorialx/core';

export class BundleError extends Error {
  constructor(
    readonly code:
      | 'BUNDLE_FILE_MISSING'
      | 'BUNDLE_FILE_CORRUPT'
      | 'BUNDLE_UNEXPECTED_FILE'
      | 'BUNDLE_JOB_EXISTS'
      | 'BUNDLE_PATH_ESCAPE'
      | 'BUNDLE_IMPORT_INCOMPLETE',
    message: string,
  ) {
    super(message);
  }
}

export const sha256Of = (value: unknown) =>
  createHash('sha256')
    .update(canonicalJson(JSON.parse(JSON.stringify(value))))
    .digest('hex');

async function hashFile(path: string) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    size += chunk.byteLength;
  }
  return { sha256: hash.digest('hex'), sizeBytes: size };
}

function contained(root: string, path: string) {
  const target = resolve(root, path);
  const rel = relative(resolve(root), target);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`))
    throw new BundleError('BUNDLE_PATH_ESCAPE', 'A bundle path escapes its root.');
  return target;
}

async function copyVerified(source: string, destination: string) {
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  const hash = createHash('sha256');
  let size = 0;
  const output = await open(destination, 'wx', 0o600);
  try {
    for await (const chunk of createReadStream(source)) {
      hash.update(chunk);
      size += chunk.byteLength;
      await output.write(chunk);
    }
    await output.sync();
  } finally {
    await output.close();
  }
  return { sha256: hash.digest('hex'), sizeBytes: size };
}

async function walk(root: string, current = root): Promise<string[]> {
  const result: string[] = [];
  for (const entry of (await readdir(current)).sort()) {
    const path = join(current, entry);
    const info = await lstat(path);
    if (info.isSymbolicLink())
      throw new BundleError('BUNDLE_PATH_ESCAPE', 'Bundles contain no symlinks.');
    if (info.isDirectory()) result.push(...(await walk(root, path)));
    else if (info.isFile()) result.push(relative(root, path).split(sep).join('/'));
  }
  return result;
}

async function allArtifacts(repository: JobRepository, jobId: string) {
  const result: ArtifactManifest[] = [];
  let cursor: string | null = null;
  do {
    const page = await repository.artifacts(jobId, cursor, 100);
    result.push(...page.artifacts);
    cursor = page.nextCursor;
  } while (cursor);
  return result;
}

export interface ExportJobBundleOptions {
  repository: JobRepository;
  research: ResearchRepository;
  revisions: JobRevisionRepository;
  workflow: WorkflowRepository;
  jobId: string;
  /** Absolute job directory; artifact storage paths are relative to it. */
  jobDirectory: string;
  /** Parent directory for the bundle. */
  destination: string;
  /** Absolute workspace source roots, in configured order. */
  sourceRoots: readonly string[];
  engineVersion: string;
  now(): string;
  newId(prefix: string): string;
  knownSecrets?: readonly string[];
  maxPayloadBytes?: number;
}

/** Writes a closed bundle directory. Credentials, sessions, live DB files, events, and leases never leave. */
export async function exportJobBundle(options: ExportJobBundleOptions) {
  const job = await options.repository.read(options.jobId);
  if (!job) throw new Error('Job not found.');
  const revisions = await options.revisions.revisions(options.jobId);
  const plans = await options.repository.plans(options.jobId);
  const approvals = await options.repository.approvals(options.jobId);
  const artifacts = await allArtifacts(options.repository, options.jobId);
  const sourcesRaw = await options.research.sources(options.jobId);
  const evidence = await options.research.evidence(options.jobId);
  const operations = await options.repository.operations(options.jobId);
  const attemptsRaw = await options.repository.attempts(options.jobId);
  const workflows: WorkflowSnapshot[] = [];
  for (const revision of revisions) {
    const snapshot = await options.workflow.readWorkflow(options.jobId, revision.status.revision);
    if (snapshot) workflows.push(snapshot);
  }

  const references: BundleManifest['sourceReferences'] = [];
  const sources: SourceManifest[] = sourcesRaw.map((source) => {
    const portable = portableSourceReference(source.input, options.sourceRoots);
    references.push({
      sourceId: source.id,
      kind: source.input.kind,
      token: portable.token,
      portable: portable.portable,
    });
    return { ...source, input: portable.input };
  });
  // A running attempt cannot run anywhere else: archive it without its fencing lease.
  const attempts: StageAttempt[] = attemptsRaw.map((attempt) =>
    stageAttemptSchema.parse({
      ...attempt,
      lease: null,
      status: attempt.status === 'running' ? 'waiting' : attempt.status,
      waitReason: attempt.status === 'running' ? 'uncertain-outcome' : attempt.waitReason,
    }),
  );

  const named = {
    job,
    revisions,
    plans,
    approvals,
    artifacts,
    sources,
    evidence,
    workflows,
    operations,
    attempts,
  };
  for (const [name, value] of Object.entries(named)) {
    const found = findBundleSecrets(value, options.knownSecrets ?? []);
    if (found.length)
      throw new BundlePolicyError(
        'BUNDLE_SECRET_DETECTED',
        `Credential-like content in ${name} (${found.slice(0, 3).join(', ')}); remove it before exporting.`,
      );
  }

  const bundleId = options.newId('bundle');
  const root = resolve(options.destination);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const finalPath = join(root, `${bundleId}.tutorialx-bundle`);
  const temporary = join(root, `.${bundleId}.partial`);
  await mkdir(temporary, { mode: 0o700 });
  try {
    const jobRoot = await realpath(options.jobDirectory);
    const payloads: BundleManifest['payloads'] = [];
    const skipped: BundleManifest['skippedPayloads'] = [];
    const maximum = options.maxPayloadBytes ?? 8 * 1024 ** 3;
    for (const artifact of artifacts) {
      if (artifact.storage.kind !== 'local') {
        skipped.push({ artifactId: artifact.id, reason: 'remote-reference' });
        continue;
      }
      if (isExcludedBundlePath(artifact.storage.path)) {
        skipped.push({ artifactId: artifact.id, reason: 'excluded-path' });
        continue;
      }
      const source = contained(jobRoot, artifact.storage.path);
      const info = await lstat(source).catch(() => null);
      if (!info?.isFile() || info.isSymbolicLink()) {
        skipped.push({ artifactId: artifact.id, reason: 'not-present' });
        continue;
      }
      if (info.size > maximum) {
        skipped.push({ artifactId: artifact.id, reason: 'too-large' });
        continue;
      }
      const path = `files/artifacts/${artifact.id}`;
      const copied = await copyVerified(source, contained(temporary, path));
      if (copied.sha256 !== artifact.digest)
        throw new BundleError(
          'BUNDLE_FILE_CORRUPT',
          `Artifact ${artifact.id} bytes no longer match its accepted digest.`,
        );
      payloads.push({
        artifactId: artifact.id,
        path,
        storagePath: artifact.storage.path,
        ...copied,
      });
    }
    const sourceFiles: BundleManifest['sourceFiles'] = [];
    for (const source of sourcesRaw) {
      if (!('path' in source.input) || !source.input.copy) continue;
      const base = `input/sources/${source.id}/files`;
      const directory = join(jobRoot, base);
      if (!(await stat(directory).catch(() => null))?.isDirectory()) continue;
      for (const file of await walk(directory)) {
        const storagePath = `${base}/${file}`;
        if (isExcludedBundlePath(storagePath)) continue;
        const path = `files/sources/${source.id}/${file}`;
        const copied = await copyVerified(join(directory, file), contained(temporary, path));
        sourceFiles.push({ sourceId: source.id, path, storagePath, ...copied });
      }
    }
    const records = {} as Record<
      keyof typeof named,
      { path: string; sha256: string; sizeBytes: number }
    >;
    for (const [name, value] of Object.entries(named)) {
      const text = `${JSON.stringify(value, null, 2)}\n`;
      const path = `records/${name}.json`;
      await mkdir(join(temporary, 'records'), { recursive: true });
      const file = await open(join(temporary, path), 'wx', 0o600);
      await file.writeFile(text);
      await file.close();
      records[name as keyof typeof named] = {
        path,
        sha256: createHash('sha256').update(text).digest('hex'),
        sizeBytes: Buffer.byteLength(text),
      };
    }
    const manifest = sealBundleManifest(
      {
        schemaVersion: 1,
        format: BUNDLE_FORMAT,
        id: bundleId,
        createdAt: options.now(),
        engineVersion: options.engineVersion,
        sourceWorkspaceId: job.brief.workspaceId,
        jobId: options.jobId,
        records,
        payloads,
        skippedPayloads: skipped,
        sourceFiles,
        sourceReferences: references,
        planHistory: plans.map((plan) => ({
          revision: plan.revision,
          planId: plan.id,
          digest: sha256Of(plan),
        })),
        approvalOrigins: [...new Set(approvals.map((approval) => approval.actor.origin))].sort(),
        exclusions: {
          credentials: true,
          browserSessions: true,
          liveDatabaseFiles: true,
          executionEvents: true,
          leasesAndDispatch: true,
        },
      },
      sha256Of,
    );
    const manifestFile = await open(join(temporary, 'bundle.json'), 'wx', 0o600);
    await manifestFile.writeFile(`${JSON.stringify(manifest, null, 2)}\n`);
    await manifestFile.close();
    await rename(temporary, finalPath);
    return { path: finalPath, manifest };
  } catch (error) {
    await rm(temporary, { recursive: true, force: true });
    throw error;
  }
}

export interface InspectedBundle {
  manifest: BundleManifest;
  root: string;
  records: {
    job: JobRecord;
    revisions: JobRecord[];
    plans: PlanRevision[];
    approvals: ApprovalRecord[];
    artifacts: ArtifactManifest[];
    sources: SourceManifest[];
    evidence: EvidenceRecord[];
    workflows: WorkflowSnapshot[];
    operations: OperationRecord[];
    attempts: StageAttempt[];
  };
}

/** Verifies the closed bundle: manifest checksum, every file hash, no extras, no escapes. */
export async function inspectJobBundle(bundlePath: string): Promise<InspectedBundle> {
  const root = resolve(bundlePath);
  const info = await lstat(root).catch(() => null);
  if (!info?.isDirectory() || info.isSymbolicLink())
    throw new BundleError('BUNDLE_FILE_MISSING', 'The bundle directory does not exist.');
  const manifestPath = join(root, 'bundle.json');
  if (!(await lstat(manifestPath).catch(() => null))?.isFile())
    throw new BundleError('BUNDLE_FILE_MISSING', 'bundle.json is missing.');
  const manifest = verifyBundleManifest(JSON.parse(await readFile(manifestPath, 'utf8')), sha256Of);
  const expected = new Map<string, { sha256: string; sizeBytes: number }>();
  for (const record of Object.values(manifest.records)) expected.set(record.path, record);
  for (const payload of manifest.payloads) expected.set(payload.path, payload);
  for (const file of manifest.sourceFiles) expected.set(file.path, file);
  for (const [path, entry] of expected) {
    const target = contained(root, path);
    const state = await lstat(target).catch(() => null);
    if (!state?.isFile() || state.isSymbolicLink())
      throw new BundleError('BUNDLE_FILE_MISSING', `Bundle file ${path} is missing.`);
    const measured = await hashFile(target);
    if (measured.sha256 !== entry.sha256 || measured.sizeBytes !== entry.sizeBytes)
      throw new BundleError(
        'BUNDLE_FILE_CORRUPT',
        `Bundle file ${path} does not match its checksum.`,
      );
  }
  for (const present of await walk(root))
    if (present !== 'bundle.json' && !expected.has(present))
      throw new BundleError(
        'BUNDLE_UNEXPECTED_FILE',
        `Bundle contains an undeclared file: ${present}.`,
      );
  const read = async <T>(name: keyof InspectedBundle['records']) =>
    JSON.parse(await readFile(join(root, manifest.records[name].path), 'utf8')) as T;
  return {
    manifest,
    root,
    records: {
      job: await read('job'),
      revisions: await read('revisions'),
      plans: await read('plans'),
      approvals: await read('approvals'),
      artifacts: await read('artifacts'),
      sources: await read('sources'),
      evidence: await read('evidence'),
      workflows: await read('workflows'),
      operations: await read('operations'),
      attempts: await read('attempts'),
    },
  };
}

export interface ImportJobBundleOptions {
  bundlePath: string;
  repository: JobRepository;
  research: ResearchRepository;
  workflow: WorkflowRepository;
  layout: WorkspaceLayout;
  /** Absolute `<content root>/jobs` directory of the destination workspace. */
  jobsRoot: string;
  /** Maps token indexes to directories here; destination `sourceRoots` supply defaults. */
  sourceRootMap: Readonly<Record<string, string>>;
  trustedApprovalOrigins: readonly string[];
  attestation: { actorId: string; requestId: string } | null;
  dryRun: boolean;
  now(): string;
  newId(prefix: string): string;
}

export type ImportReport = BundleImportPreparation['report'] & {
  dryRun: boolean;
  bundleId: string;
  directory: string | null;
  skippedPayloads: BundleManifest['skippedPayloads'];
  clearedAttempts: number;
};

export async function importJobBundle(options: ImportJobBundleOptions): Promise<ImportReport> {
  const bundle = await inspectJobBundle(options.bundlePath);
  const workspace = await options.layout.readConfiguration();
  if (!workspace) throw new Error('Initialize the destination workspace before importing.');
  if (await options.repository.read(bundle.manifest.jobId))
    throw new BundleError('BUNDLE_JOB_EXISTS', 'A job with this identity already exists here.');
  const resolved = new Map<string, string | null>();
  for (const source of bundle.records.sources) {
    if (!('path' in source.input)) continue;
    const mapped = resolveSourceReference(source.input.path, options.sourceRootMap);
    resolved.set(
      source.input.path,
      mapped && (await stat(mapped).catch(() => null)) ? normalize(mapped) : null,
    );
  }
  const prepared = prepareBundleImport({
    records: bundle.records,
    destinationWorkspaceId: workspace.id,
    now: options.now(),
    newId: options.newId,
    fingerprint: sha256Of,
    trustedApprovalOrigins: options.trustedApprovalOrigins,
    attestation: options.attestation,
    resolveSource: (path) => resolved.get(path) ?? null,
  });
  const base: ImportReport = {
    ...prepared.report,
    dryRun: options.dryRun,
    bundleId: bundle.manifest.id,
    directory: null,
    skippedPayloads: bundle.manifest.skippedPayloads,
    clearedAttempts: bundle.records.attempts.length,
  };
  if (options.dryRun) return base;

  const brief = prepared.create.brief;
  const slug =
    brief.title
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 64)
      .replace(/-$/, '') || 'video';
  const relativeDirectory = await options.layout.createJobDirectory(brief, `${brief.id}-${slug}`);
  const directory = resolve(options.jobsRoot, '..', relativeDirectory);
  try {
    const place = async (from: string, storagePath: string) => {
      const destination = contained(directory, storagePath);
      await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      try {
        await link(from, destination);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST')
          throw new BundleError('BUNDLE_FILE_CORRUPT', `Refusing to overwrite ${storagePath}.`);
        await copyVerified(from, destination);
      }
    };
    for (const payload of bundle.manifest.payloads)
      await place(join(bundle.root, payload.path), payload.storagePath);
    for (const file of bundle.manifest.sourceFiles)
      await place(join(bundle.root, file.path), file.storagePath);
    const archive = join(directory, 'work', 'imports', bundle.manifest.id);
    await mkdir(archive, { recursive: true, mode: 0o700 });
    for (const [name, value] of Object.entries({
      'bundle.json': bundle.manifest,
      'attempts.json': bundle.records.attempts,
      'approvals.json': bundle.records.approvals,
      'report.json': prepared.report,
    })) {
      const file = await open(join(archive, name), 'wx', 0o600);
      await file.writeFile(`${JSON.stringify(value, null, 2)}\n`);
      await file.close();
    }
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  try {
    await options.repository.create(prepared.create);
    for (const step of prepared.steps) {
      if (step.workflow)
        await options.workflow.commitWorkflow(step.mutation, step.workflow, {
          sources: step.sources,
          evidence: step.evidence,
        });
      else if (step.sources.length || step.evidence.length)
        await options.research.commitResearch(step.mutation, {
          sources: step.sources,
          evidence: step.evidence,
        });
      else await options.repository.commit(step.mutation);
    }
  } catch (error) {
    throw new BundleError(
      'BUNDLE_IMPORT_INCOMPLETE',
      `Metadata import stopped part-way for ${brief.id}; inspect the job before retrying. ${error instanceof Error ? error.message : ''}`,
    );
  }
  return { ...base, directory };
}
