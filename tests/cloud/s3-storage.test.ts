import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertRemoteReadable,
  createAwsObjectStore,
  createS3ArtifactStaging,
  type ObjectStore,
  type RemoteArtifactStaging,
  s3Scope,
  scopedObjectStore,
} from '@tutorialx/cloud';
import type { ArtifactManifest, OperationContext, WorkflowGraph } from '@tutorialx/contracts';
import { acceptStageArtifacts, verifyAcceptedArtifacts } from '@tutorialx/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fixtureAttempt, fixtureJob, fixtureMutation } from '../conformance/repository-suite.js';
import { digest, timestamp } from '../fixtures/contracts.js';
import { FakeS3 } from './fake-s3.js';
import { postgresFixture, postgresUrl } from './postgres-fixture.js';

const hash = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
async function* bytes(value: Uint8Array) {
  yield value;
}
const fake = new FakeS3('tutorialx');
let endpoint = '';
let scratch = '';
beforeAll(async () => {
  endpoint = await fake.start();
  scratch = await mkdtemp(join(tmpdir(), 'tutorialx-s3-test-'));
});
afterAll(async () => {
  await fake.stop();
  await rm(scratch, { recursive: true, force: true });
});

const credentials = { accessKeyId: 'AKIAWORKER', secretAccessKey: 'secret-value-never-logged' };
async function store(): Promise<ObjectStore> {
  return createAwsObjectStore({ bucket: 'tutorialx', endpoint, credentials, forcePathStyle: true });
}
const context = (attemptId = 'attempt_one', jobId = 'job_example'): OperationContext => ({
  operationId: 'operation',
  attemptId,
  jobId,
  outputDirectory: scratch,
  deadlineAt: '2099-01-01T00:00:00Z',
  reservationId: null,
  signal: new AbortController().signal,
});
function manifest(value: Uint8Array, id = 'artifact', jobId = 'job_example'): ArtifactManifest {
  return {
    schemaVersion: 1,
    id,
    createdAt: timestamp,
    workspaceId: 'workspace_example',
    jobId,
    kind: 'json',
    mimeType: 'application/json',
    storage: { kind: 'local', path: 'provider/result.json' },
    digest: hash(value),
    sizeBytes: value.byteLength,
    media: null,
    provenance: {
      stageId: 'produce',
      attemptId: 'attempt_one',
      inputDigests: [digest],
      provider: { id: 'fixture-media', version: '1' },
      settingsDigest: digest,
      templateDigest: null,
    },
  };
}
async function staging(jobId = 'job_example', prefix = 'tx'): Promise<RemoteArtifactStaging> {
  return createS3ArtifactStaging({
    store: await store(),
    bucket: 'tutorialx',
    prefix,
    workspaceId: 'workspace_example',
    jobId,
    now: () => timestamp,
    scratchDirectory: scratch,
  });
}

describe('S3-compatible immutable artifact storage (real AWS SDK against an in-process S3 fake)', () => {
  it('stages, publishes immutably, verifies checksums, and materializes read-only verified inputs', async () => {
    const s3 = await staging();
    const content = Buffer.from('{"ready":true}');
    const staged = await s3.stage(manifest(content), bytes(content), context());
    expect(staged.manifest.storage).toMatchObject({ kind: 'object', bucket: 'tutorialx' });
    expect(fake.keys('tx/workspace_example/job_example/staging/')).toHaveLength(3);
    const published = await s3.publish(staged.id, context());
    await s3.verify(published, context());
    const target = await s3.materialize(published, join(scratch, 'inputs'), context());
    expect(await readFile(target)).toEqual(content);
    expect((await stat(target)).mode & 0o222).toBe(0);
    // Publishing again is idempotent and never replaces the content-addressed object.
    await s3.publish(staged.id, context());
    // Tampering with stored bytes is detected by hashing, not by trusting metadata.
    const key = s3.objectKey(published);
    const stored = fake.objects.get(key)!;
    fake.objects.set(key, { ...stored, body: Buffer.from('{"ready":fals}') });
    await expect(s3.verify(published, context())).rejects.toThrow('checksum');
    await expect(s3.materialize(published, join(scratch, 'inputs2'), context())).rejects.toThrow();
  });

  it('never exposes an interrupted upload as staged or published output', async () => {
    const s3 = await staging();
    const content = Buffer.alloc(256 * 1024, 7);
    const m = manifest(content, 'interrupted');
    fake.interrupt = { after: 1024, keyEndsWith: '/bytes', times: 10 }; // connection destroyed mid-body
    await expect(s3.stage(m, bytes(content), context())).rejects.toMatchObject({
      code: 'PROVIDER_FAILED',
    });
    expect(fake.keys().some((key) => key.endsWith('/bytes') && key.includes(m.id))).toBe(false);
    const page = await s3.retained({ cursor: null, limit: 50 }, context());
    const partial = page.items.filter((item) => item.manifest?.id === 'interrupted');
    expect(partial.map((item) => item.phase)).toEqual(['partial']);
    await expect(s3.publish(partial[0]!.receiptId, context())).rejects.toThrow();
    expect(
      fake.keys().some((key) => key.includes('/objects/') && key.includes('interrupted')),
    ).toBe(false);
    // A short or mismatching stream also fails before any upload.
    const truncated = Buffer.from('abc');
    await expect(
      s3.stage({ ...manifest(Buffer.from('abcd'), 'short') }, bytes(truncated), context()),
    ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
    expect(fake.keys().some((key) => key.includes('short') && key.endsWith('/bytes'))).toBe(false);
  });

  it('rejects server-detected corruption and invalid structured content at publication', async () => {
    const s3 = await staging();
    const bad = Buffer.from('not json');
    const staged = await s3.stage(manifest(bad, 'bad-json'), bytes(bad), context());
    await expect(s3.publish(staged.id, context())).rejects.toThrow('JSON');
    expect(fake.keys().some((key) => key.includes('/objects/'))).toBe(
      fake.keys().some((key) => key.includes('/objects/') && !key.includes('bad-json')),
    );
  });

  it('refuses laptop-only references and objects outside the worker scope', async () => {
    const s3 = await staging();
    const content = Buffer.from('{"a":1}');
    expect(() =>
      assertRemoteReadable(
        { kind: 'local', path: 'work/artifacts/objects/a/b/c' },
        {
          bucket: 'tutorialx',
          keyPrefix: s3Scope({
            prefix: 'tx',
            workspaceId: 'workspace_example',
            jobId: 'job_example',
          }),
        },
      ),
    ).toThrow('Local-only');
    await expect(s3.materialize(manifest(content), join(scratch, 'x'), context())).rejects.toThrow(
      'Local-only',
    );
    const other = await staging('job_other');
    const staged = await other.stage(
      manifest(content, 'foreign', 'job_other'),
      bytes(content),
      context('attempt_one', 'job_other'),
    );
    const foreign = await other.publish(staged.id, context('attempt_one', 'job_other'));
    // The job-one adapter will not touch another job's key, even with a valid manifest.
    await expect(s3.verify(foreign, context())).rejects.toThrow();
    await expect(
      scopedObjectStore(await store(), 'tx/workspace_example/job_example').head(
        'tx/workspace_example/job_other/objects/x',
      ),
    ).rejects.toThrow('outside the authorized scope');
    await expect(
      scopedObjectStore(await store(), 'tx/workspace_example/job_example').head(
        'tx/workspace_example/job_example/../job_other/x',
      ),
    ).rejects.toThrow();
  });

  it('scoped credentials cannot read another workspace even when keys are guessed', async () => {
    fake.policy.set('AKIASCOPED', ['tx/workspace_example/']);
    const scoped = await createAwsObjectStore({
      bucket: 'tutorialx',
      endpoint,
      credentials: { accessKeyId: 'AKIASCOPED', secretAccessKey: 'x' },
    });
    expect(await scoped.head('tx/workspace_example/job_example/missing')).toBeNull();
    await expect(scoped.head('tx/workspace_other/job/anything')).rejects.toThrow();
  });

  it('previews and applies retention without deleting accepted immutable objects', async () => {
    const s3 = await staging('job_retention');
    const content = Buffer.from('{"keep":true}');
    const ctx = context('attempt_one', 'job_retention');
    const staged = await s3.stage(manifest(content, 'keep', 'job_retention'), bytes(content), ctx);
    const published = await s3.publish(staged.id, ctx);
    const policy = { olderThan: '2099-01-01T00:00:00Z', isAccepted: () => true };
    const preview = await s3.sweepRetention(policy, ctx);
    expect(preview).toMatchObject({ applied: false });
    expect(preview.removable).toContainEqual({ receiptId: staged.id, reason: 'published-copy' });
    expect(fake.keys(`tx/workspace_example/job_retention/staging/${staged.id}/`)).toHaveLength(3);
    await s3.sweepRetention({ ...policy, apply: true }, ctx);
    expect(fake.keys(`tx/workspace_example/job_retention/staging/${staged.id}/`)).toHaveLength(0);
    await s3.verify(published, ctx);
    // Not accepted: the staged copy is retained unless orphan deletion is explicit.
    const second = await s3.stage(
      manifest(content, 'orphan', 'job_retention'),
      bytes(content),
      ctx,
    );
    await s3.publish(second.id, ctx);
    const kept = await s3.sweepRetention({ ...policy, isAccepted: () => false, apply: true }, ctx);
    expect(kept.removable).toEqual([]);
    expect(fake.keys(`tx/workspace_example/job_retention/staging/${second.id}/`)).toHaveLength(3);
  });
});

describe.skipIf(!postgresUrl)('acceptance through PostgreSQL metadata', () => {
  it('only accepts verified published bytes; interrupted uploads leave no accepted output', async () => {
    const pg = await postgresFixture();
    try {
      const job = fixtureJob();
      await pg.primary.repository.create(job);
      const attempt = {
        ...fixtureAttempt(),
        stageId: 'produce',
        stageKind: 'produce',
        lease: { workerId: 'worker', token: 1, expiresAt: '2030-01-01T00:00:00Z' },
      };
      const mutation = fixtureMutation(job);
      mutation.job.status.lifecycle = 'running';
      mutation.job.status.totalStages = 1;
      mutation.attempts = [attempt];
      await pg.primary.repository.commit(mutation);
      const s3 = await staging();
      const graph: WorkflowGraph = {
        schemaVersion: 1,
        stages: [
          {
            id: 'produce',
            kind: 'produce',
            phase: 'production',
            inputDigest: digest,
            dependencies: [],
            requiredArtifactIds: [],
            required: true,
          },
        ],
      };
      const lineage = {
        inputDigest: digest,
        inputDigests: [digest],
        settingsDigest: digest,
        templateDigest: null,
        provider: { id: 'fixture-media', version: '1' },
      };
      const ctx = context(attempt.id);
      const accept = (ids: string[]) =>
        acceptStageArtifacts({
          repository: pg.primary.repository,
          staging: s3,
          graph,
          expectedRevision: 2,
          receiptIds: ids,
          lineage,
          availableArtifactIds: [],
          fence: { workerId: 'worker', token: 1 },
          context: ctx,
          now: () => timestamp,
        });
      const content = Buffer.alloc(64 * 1024, 3);
      fake.interrupt = { after: 100, keyEndsWith: '/bytes', times: 10 };
      await expect(s3.stage(manifest(content, 'artifact'), bytes(content), ctx)).rejects.toThrow();
      const retained = await s3.retained({ cursor: null, limit: 100 }, ctx);
      const partial = retained.items.find((item) => item.manifest?.id === 'artifact');
      await expect(accept([partial!.receiptId])).rejects.toThrow();
      expect(await pg.primary.repository.artifacts('job_example', null, 100)).toEqual({
        artifacts: [],
        nextCursor: null,
      });
      const good = Buffer.from('{"ok":1}');
      const staged = await s3.stage(manifest(good, 'artifact'), bytes(good), ctx);
      const result = await accept([staged.id]);
      expect(result.job.status.completedStages).toBe(1);
      const verified = await verifyAcceptedArtifacts(pg.primary.repository, s3, ['artifact'], ctx);
      expect(verified[0]!.storage.kind).toBe('object');
    } finally {
      await pg.close();
    }
  });
});
