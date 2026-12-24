import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createLocalWorkspaceLayout,
  createSqlitePersistence,
  exportJobBundle,
  importJobBundle,
  inspectJobBundle,
  sha256Of,
} from '@tutorialx/adapters';
import {
  type ApprovalRecord,
  type ArtifactManifest,
  type PlanRevision,
  type SourceManifest,
} from '@tutorialx/contracts';
import {
  approvalDigests,
  BundlePolicyError,
  initializeWorkspace,
  portableSourceReference,
  resolveSourceReference,
} from '@tutorialx/core';
import { afterEach, describe, expect, it } from 'vitest';
import { fixtureJob, fixtureMutation } from '../conformance/repository-suite.js';
import { digest, sampleApproval, samplePlan, timestamp } from '../fixtures/contracts.js';

const roots: string[] = [];
const stores: Awaited<ReturnType<typeof createSqlitePersistence>>[] = [];
afterEach(async () => {
  // Windows cannot delete a database file that is still open.
  for (const store of stores.splice(0)) await store.repository.close();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const newId = (prefix: string) => `${prefix}_${randomUUID().replaceAll('-', '')}`;
const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const VIDEO = Buffer.from('accepted-video-bytes');

function artifact(id: string, path: string, bytes: Buffer): ArtifactManifest {
  return {
    schemaVersion: 1,
    id,
    createdAt: timestamp,
    workspaceId: 'workspace_example',
    jobId: 'job_example',
    kind: 'text',
    mimeType: 'text/plain',
    storage: { kind: 'local', path },
    digest: sha(bytes),
    sizeBytes: bytes.length,
    media: null,
    provenance: {
      stageId: 'assets',
      attemptId: 'attempt_assets',
      inputDigests: [],
      provider: null,
      settingsDigest: digest,
      templateDigest: null,
    },
  };
}

/** Source device: a real SQLite store, job directory, accepted artifact, approval, and in-flight operation. */
async function sourceDevice(options: { secret?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'tutorialx-bundle-a-'));
  roots.push(root);
  const sources = join(root, 'docs');
  await mkdir(sources);
  await writeFile(join(sources, 'guide.md'), '# Guide\n');
  const jobDirectory = join(root, 'job');
  await mkdir(join(jobDirectory, 'work/artifacts/objects/attempt_assets/art_video'), {
    recursive: true,
  });
  await mkdir(join(jobDirectory, '.tutorialx/sessions'), { recursive: true });
  await writeFile(join(jobDirectory, 'work/artifacts/objects/attempt_assets/art_video/obj'), VIDEO);
  await writeFile(join(jobDirectory, '.tutorialx/sessions/state.json'), '{"cookie":"secret"}');
  const store = await createSqlitePersistence({
    filename: join(root, 'state.sqlite'),
    workspaceId: 'workspace_example',
    now: () => timestamp,
  });
  stores.push(store);
  await store.repository.initialize();
  const created = fixtureJob();
  created.status.lifecycle = 'running';
  await store.repository.create(created);
  const source: SourceManifest = {
    schemaVersion: 1,
    id: 'source_guide',
    createdAt: timestamp,
    jobId: 'job_example',
    input: { kind: 'file', path: join(sources, 'guide.md'), copy: false },
    contentHash: sha('# Guide\n'),
    sourceRevision: null,
    status: 'available',
    snapshotArtifactId: null,
    reason: null,
    attribution: { origin: 'tests', license: null, requiredText: null, usage: 'permitted' },
  };
  const external: SourceManifest = {
    ...source,
    id: 'source_elsewhere',
    input: { kind: 'file', path: '/Users/someone/private/notes.md', copy: false },
  };
  const first = fixtureMutation(created);
  first.job.status.lifecycle = 'running';
  await store.research.commitResearch(first, { sources: [source, external], evidence: [] });
  const second = fixtureMutation((await store.repository.read('job_example'))!);
  const plan: PlanRevision = { ...samplePlan(), basedOnJobRevision: 2 };
  if (options.secret)
    plan.effective.settings.providers.renderer.config = { apiKey: 'sk-live-0123456789abcdef0123' };
  const approval: ApprovalRecord = {
    ...sampleApproval(),
    ...approvalDigests(plan, plan.evidenceDigest, sha256Of),
  };
  second.plans = [plan];
  second.approvals = [approval];
  second.artifacts = [
    artifact('art_video', 'work/artifacts/objects/attempt_assets/art_video/obj', VIDEO),
    artifact('art_session', '.tutorialx/sessions/state.json', Buffer.from('{"cookie":"secret"}')),
  ];
  second.operations = [
    {
      schemaVersion: 1,
      id: 'op_paid',
      createdAt: timestamp,
      jobId: 'job_example',
      attemptId: 'attempt_voice',
      idempotencyKey: digest,
      providerId: 'speech',
      providerRequestId: 'remote-1',
      sideEffect: 'reconcilable',
      status: 'in-flight',
      reservedUsdMicros: 5000,
      actualUsdMicros: null,
      diagnostic: null,
    },
  ];
  await store.repository.commit(second);
  return { root, store, jobDirectory, sources, plan, approval } as const;
}

async function exportFrom(device: Awaited<ReturnType<typeof sourceDevice>>) {
  return exportJobBundle({
    repository: device.store.repository,
    research: device.store.research,
    revisions: device.store.revisions,
    workflow: device.store.workflow,
    jobId: 'job_example',
    jobDirectory: device.jobDirectory,
    destination: join(device.root, 'out'),
    sourceRoots: [device.sources],
    engineVersion: '0.1.0',
    now: () => timestamp,
    newId,
  });
}

async function destination() {
  const root = await mkdtemp(join(tmpdir(), 'tutorialx-bundle-b-'));
  roots.push(root);
  const project = join(root, 'app');
  await mkdir(project);
  const layout = createLocalWorkspaceLayout(project);
  const { configuration } = await initializeWorkspace(layout, {
    newId: (prefix) => `${prefix}_other`,
    now: () => timestamp,
  });
  const store = await createSqlitePersistence({
    filename: join(project, '.tutorialx/metadata.sqlite'),
    workspaceId: configuration.id,
    now: () => timestamp,
  });
  stores.push(store);
  await store.repository.initialize();
  const docs = join(root, 'new-docs');
  await mkdir(docs);
  await writeFile(join(docs, 'guide.md'), '# Guide\n');
  return {
    root,
    project,
    layout,
    store,
    docs,
    jobsRoot: join(project, configuration.contentRoot, 'jobs'),
    configuration,
  };
}

function importOptions(
  bundlePath: string,
  target: Awaited<ReturnType<typeof destination>>,
  overrides: Partial<Parameters<typeof importJobBundle>[0]> = {},
) {
  return {
    bundlePath,
    repository: target.store.repository,
    research: target.store.research,
    workflow: target.store.workflow,
    layout: target.layout,
    jobsRoot: target.jobsRoot,
    sourceRootMap: { '0': target.docs },
    trustedApprovalOrigins: [],
    attestation: null,
    dryRun: false,
    now: () => timestamp,
    newId,
    ...overrides,
  };
}

describe('job bundles', () => {
  it('exports a closed checked bundle without credentials, sessions, events, leases, or device paths', async () => {
    const device = await sourceDevice();
    const { path, manifest } = await exportFrom(device);
    const inspected = await inspectJobBundle(path);
    expect(inspected.manifest.checksum).toBe(manifest.checksum);
    expect(manifest.exclusions).toMatchObject({ credentials: true, browserSessions: true });
    expect(manifest.skippedPayloads).toEqual([
      { artifactId: 'art_session', reason: 'excluded-path' },
    ]);
    expect(manifest.payloads.map((payload) => payload.artifactId)).toEqual(['art_video']);
    expect(manifest.planHistory).toEqual([
      { revision: 1, planId: 'plan_example', digest: sha256Of(device.plan) },
    ]);
    expect(manifest.sourceReferences).toEqual([
      {
        sourceId: 'source_guide',
        kind: 'file',
        token: 'tutorialx-source-root:0/guide.md',
        portable: true,
      },
      {
        sourceId: 'source_elsewhere',
        kind: 'file',
        token: 'tutorialx-external:notes.md',
        portable: false,
      },
    ]);
    const everything = (
      await Promise.all(
        (
          await readdir(path, { recursive: true })
        ).map((entry) => readFile(join(path, entry)).catch(() => Buffer.alloc(0))),
      )
    ).join('\n');
    expect(everything).not.toContain(device.root);
    expect(everything).not.toContain('/Users/someone');
    expect(everything).not.toContain('"cookie"');
    expect(inspected.records.attempts).toEqual([]);
    expect(
      (await readdir(path, { recursive: true })).some((name) => /sqlite|sessions/.test(name)),
    ).toBe(false);
  });

  it('fails closed when a record contains a credential instead of rewriting history', async () => {
    const device = await sourceDevice({ secret: true });
    await expect(exportFrom(device)).rejects.toMatchObject({ code: 'BUNDLE_SECRET_DETECTED' });
    expect(await readdir(join(device.root, 'out')).catch(() => [])).toEqual([]);
  });

  it('imports across devices with path remapping, preserved history, and cleared execution state', async () => {
    const device = await sourceDevice();
    const { path } = await exportFrom(device);
    const target = await destination();
    const preview = await importJobBundle(importOptions(path, target, { dryRun: true }));
    expect(preview).toMatchObject({
      dryRun: true,
      directory: null,
      remappedSources: ['source_guide'],
    });
    expect(await target.store.repository.read('job_example')).toBeNull();

    const report = await importJobBundle(importOptions(path, target));
    expect(report.unresolvedSources).toEqual(['source_elsewhere']);
    expect(report.clearedLifecycle).toBe('running');
    expect(report.uncertainOperations).toEqual(['op_paid']);
    const job = (await target.store.repository.read('job_example'))!;
    expect(job.brief.workspaceId).toBe(target.configuration.id);
    expect(job.status).toMatchObject({ lifecycle: 'paused', revision: 4, delivery: null });
    expect(
      (await target.store.revisions.revisions('job_example')).map((r) => r.status.revision),
    ).toEqual([1, 2, 3, 4]);
    expect(await target.store.repository.plans('job_example')).toEqual([device.plan]);
    const sources = await target.store.research.sources('job_example');
    expect(sources.find((s) => s.id === 'source_guide')?.input).toMatchObject({
      path: join(target.docs, 'guide.md'),
    });
    expect(sources.find((s) => s.id === 'source_elsewhere')).toMatchObject({ status: 'missing' });
    expect((await target.store.repository.operations('job_example'))[0]).toMatchObject({
      status: 'uncertain',
      diagnostic: { code: 'BUNDLE_IMPORT_UNCERTAIN' },
    });
    expect(await target.store.repository.attempts('job_example')).toEqual([]);
    expect(await target.store.repository.pendingDispatch(10)).toEqual([]);
    expect(
      await readFile(
        join(report.directory!, 'work/artifacts/objects/attempt_assets/art_video/obj'),
      ),
    ).toEqual(VIDEO);
    const arts = (await target.store.repository.artifacts('job_example', null, 10)).artifacts;
    expect(arts.every((a) => a.workspaceId === target.configuration.id)).toBe(true);
    await expect(stat(join(report.directory!, '.tutorialx'))).rejects.toThrow();
    await expect(importJobBundle(importOptions(path, target))).rejects.toMatchObject({
      code: 'BUNDLE_JOB_EXISTS',
    });
  });

  it('keeps imported approvals only from operator-trusted origins with matching plan digests', async () => {
    const device = await sourceDevice();
    const { path } = await exportFrom(device);
    const untrusted = await destination();
    const first = await importJobBundle(importOptions(path, untrusted));
    expect(first.approvals).toEqual([
      expect.objectContaining({ approvalId: 'approval_example', accepted: false }),
    ]);
    expect(await untrusted.store.repository.approvals('job_example')).toEqual([]);

    const trusted = await destination();
    const second = await importJobBundle(
      importOptions(path, trusted, {
        trustedApprovalOrigins: ['local-cli'],
        attestation: { actorId: 'operator', requestId: 'request_import' },
      }),
    );
    expect(second.attestedApprovals).toEqual(['approval_example']);
    expect((await trusted.store.repository.approvals('job_example')).map((a) => a.id)).toEqual([
      'approval_example',
    ]);
    const events = await trusted.store.repository.events('job_example', 0, 10);
    expect(
      events.some((e) => e.data.kind === 'operator-approval' && e.data.origin === 'local-cli'),
    ).toBe(true);

    const other = await destination();
    const third = await importJobBundle(
      importOptions(path, other, { trustedApprovalOrigins: ['remote-bot'] }),
    );
    expect(third.approvals[0]).toMatchObject({ accepted: false });
  });

  it('rejects tampering, missing assets, undeclared files, and forged approvals', async () => {
    const device = await sourceDevice();
    const { path, manifest } = await exportFrom(device);
    // Corrupt payload.
    const payload = join(path, manifest.payloads[0]!.path);
    const original = await readFile(payload);
    await writeFile(payload, 'tampered');
    await expect(inspectJobBundle(path)).rejects.toMatchObject({ code: 'BUNDLE_FILE_CORRUPT' });
    // Missing payload.
    await rm(payload);
    await expect(inspectJobBundle(path)).rejects.toMatchObject({ code: 'BUNDLE_FILE_MISSING' });
    await writeFile(payload, original);
    await expect(inspectJobBundle(path)).resolves.toBeDefined();
    // Undeclared file.
    await writeFile(join(path, 'extra.sh'), 'echo');
    await expect(inspectJobBundle(path)).rejects.toMatchObject({ code: 'BUNDLE_UNEXPECTED_FILE' });
    await rm(join(path, 'extra.sh'));
    // Manifest edits break the checksum even when records are re-hashed by an attacker.
    const edited = JSON.parse(await readFile(join(path, 'bundle.json'), 'utf8'));
    edited.approvalOrigins = ['local-cli', 'attacker'];
    await writeFile(join(path, 'bundle.json'), JSON.stringify(edited));
    await expect(inspectJobBundle(path)).rejects.toBeInstanceOf(BundlePolicyError);
    // A failed import writes nothing.
    const target = await destination();
    await expect(importJobBundle(importOptions(path, target))).rejects.toBeDefined();
    expect(await target.store.repository.read('job_example')).toBeNull();
    expect(await readdir(target.jobsRoot)).toEqual([]);
  });

  it('refuses an approval whose digests do not bind the imported plan even from a trusted origin', async () => {
    const device = await sourceDevice();
    const forged: ApprovalRecord = {
      ...device.approval,
      id: 'approval_forged',
      planDigest: 'b'.repeat(64),
    };
    const second = fixtureMutation((await device.store.repository.read('job_example'))!);
    second.approvals = [forged];
    await device.store.repository.commit(second);
    const { path } = await exportFrom(device);
    const target = await destination();
    const report = await importJobBundle(
      importOptions(path, target, { trustedApprovalOrigins: ['local-cli'] }),
    );
    expect(report.approvals.find((a) => a.approvalId === 'approval_forged')).toMatchObject({
      accepted: false,
    });
    expect(report.approvals.find((a) => a.approvalId === 'approval_example')).toMatchObject({
      accepted: true,
    });
  });

  it('maps source tokens through explicit roots and never lets them escape', () => {
    const roots = ['/work/docs', '/work/code'];
    expect(
      portableSourceReference({ kind: 'file', path: '/work/code/a/b.ts', copy: false }, roots)
        .token,
    ).toBe('tutorialx-source-root:1/a/b.ts');
    expect(
      resolveSourceReference('tutorialx-source-root:1/a/b.ts', { '1': '/home/me/code/' }),
    ).toBe('/home/me/code/a/b.ts');
    expect(
      resolveSourceReference('tutorialx-source-root:1/../x', { '1': '/home/me/code' }),
    ).toBeNull();
    expect(resolveSourceReference('tutorialx-source-root:1/..\\x', { '1': 'C:\\code' })).toBeNull();
    expect(resolveSourceReference('tutorialx-external:notes.md', { '1': '/x' })).toBeNull();
  });
});
