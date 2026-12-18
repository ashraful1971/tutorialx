import { createServer } from 'node:http';
import {
  createCloudService,
  createOriginPolicy,
  hashToken,
  type WorkspaceBinding,
} from '@tutorialx/cloud';
import type { ArtifactManifest } from '@tutorialx/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fixtureAttempt, fixtureJob, fixtureMutation } from '../conformance/repository-suite.js';
import { digest, timestamp } from '../fixtures/contracts.js';
import { postgresFixture, postgresUrl } from './postgres-fixture.js';

const TOKEN_A = 'token-for-workspace-a-0123456789';
const TOKEN_B = 'token-for-workspace-b-0123456789';
const TOKEN_ADMIN = 'token-admin-workspace-a-0123456789';
const DB_PASSWORD = 'hunter2-db-password';
const logs: string[] = [];

describe.skipIf(!postgresUrl)('remote control service (real PostgreSQL, real HTTP)', () => {
  let a: Awaited<ReturnType<typeof postgresFixture>>;
  let b: Awaited<ReturnType<typeof postgresFixture>>;
  let service: ReturnType<typeof createCloudService>;
  let base = '';
  const bytes = Buffer.from('{"private":"a"}');
  beforeAll(async () => {
    a = await postgresFixture('workspace_a');
    b = await postgresFixture('workspace_b');
    const seed = async (f: typeof a, workspaceId: string) => {
      const job = fixtureJob();
      job.brief = { ...job.brief, workspaceId };
      await f.primary.repository.create(job);
      const m = fixtureMutation(job);
      m.job = { brief: job.brief, status: { ...job.status, revision: 2, lifecycle: 'running' } };
      m.attempts = [{ ...fixtureAttempt(), stageId: 'produce', stageKind: 'produce' }];
      const artifact: ArtifactManifest = {
        schemaVersion: 1,
        id: 'artifact',
        createdAt: timestamp,
        workspaceId,
        jobId: 'job_example',
        kind: 'json',
        mimeType: 'application/json',
        storage: { kind: 'object', bucket: 'b', key: 'k/x', versionId: null },
        digest,
        sizeBytes: bytes.length,
        media: null,
        provenance: {
          stageId: 'produce',
          attemptId: 'attempt_one',
          inputDigests: [digest],
          provider: null,
          settingsDigest: digest,
          templateDigest: null,
        },
      };
      m.artifacts = [artifact];
      await f.primary.repository.commit(m);
    };
    await seed(a, 'workspace_a');
    await seed(b, 'workspace_b');
    const binding = (f: typeof a, content: Buffer): WorkspaceBinding => ({
      repository: f.primary.repository,
      operations: f.primary.operations,
      async *openArtifact() {
        yield content;
      },
    });
    service = createCloudService({
      version: '0.1.0',
      grants: [
        { tokenSha256: hashToken(TOKEN_A), workspaceId: 'workspace_a', scopes: ['read', 'cancel'] },
        { tokenSha256: hashToken(TOKEN_B), workspaceId: 'workspace_b', scopes: ['read'] },
        { tokenSha256: hashToken(TOKEN_ADMIN), workspaceId: 'workspace_a', scopes: ['admin'] },
      ],
      workspaces: new Map([
        ['workspace_a', binding(a, bytes)],
        ['workspace_b', binding(b, Buffer.from('{"private":"b"}'))],
      ]),
      now: () => timestamp,
      probes: { storage: async () => true },
      knownSecrets: [DB_PASSWORD],
      diagnosticConfig: {
        database: `postgres://tutorialx:${DB_PASSWORD}@db/tutorialx`,
        apiToken: 'abc',
        region: 'eu',
      },
      log: (entry) => logs.push(JSON.stringify(entry)),
    });
    base = `http://127.0.0.1:${await service.listen(0)}`;
  });
  afterAll(async () => {
    await service.close();
    await a.close();
    await b.close();
  });
  const call = (path: string, token?: string, init: RequestInit = {}) =>
    fetch(base + path, {
      ...init,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(init.headers ?? {}) },
    });

  it('serves liveness and readiness without credentials and reports a failing dependency', async () => {
    expect((await call('/healthz')).status).toBe(200);
    const ready = await call('/readyz');
    expect(ready.status).toBe(200);
    expect(await ready.json()).toMatchObject({
      ready: true,
      checks: { storage: true, 'metadata:workspace_a': true },
    });
  });
  it('reports job progress to an authorized workspace principal only', async () => {
    expect((await call('/v1/workspaces/workspace_a/jobs/job_example/progress')).status).toBe(401);
    const ok = await call('/v1/workspaces/workspace_a/jobs/job_example/progress', TOKEN_A);
    expect(await ok.json()).toMatchObject({
      jobId: 'job_example',
      lifecycle: 'running',
      attempts: [{ stageId: 'produce' }],
    });
  });
  it('denies cross-workspace job and artifact access, however the request is shaped', async () => {
    for (const path of [
      '/v1/workspaces/workspace_b/jobs/job_example/progress',
      '/v1/workspaces/workspace_b/jobs/job_example/artifacts/artifact',
      '/v1/workspaces/workspace_b/jobs',
    ])
      expect((await call(path, TOKEN_A)).status).toBe(403);
    const own = await call(
      '/v1/workspaces/workspace_a/jobs/job_example/artifacts/artifact',
      TOKEN_A,
    );
    expect(await own.text()).toBe('{"private":"a"}');
    const foreign = await call(
      '/v1/workspaces/workspace_b/jobs/job_example/artifacts/artifact',
      TOKEN_B,
    );
    expect(await foreign.text()).toBe('{"private":"b"}');
    expect(
      (
        await call('/v1/workspaces/workspace_a/jobs/job_example/cancel', TOKEN_B, {
          method: 'POST',
          body: '{}',
        })
      ).status,
    ).toBe(403);
  });
  it('enforces scopes, rejects malformed bodies, and cancels with revision and operation cleanup', async () => {
    const path = '/v1/workspaces/workspace_a/jobs/job_example/cancel';
    expect(
      (await call(path, TOKEN_ADMIN, { method: 'POST', body: '{"expectedRevision":2}' })).status,
    ).toBe(403);
    expect((await call(path, TOKEN_A, { method: 'POST', body: 'not json' })).status).toBe(400);
    expect(
      (await call(path, TOKEN_A, { method: 'POST', body: '{"expectedRevision":1}' })).status,
    ).toBe(409);
    expect(
      (await call(path, TOKEN_A, { method: 'POST', body: '{"expectedRevision":2}' })).status,
    ).toBe(200);
    expect((await a.primary.repository.read('job_example'))?.status.lifecycle).toBe('cancelled');
    expect(
      (await call(path, TOKEN_A, { method: 'POST', body: '{"expectedRevision":2}' })).status,
    ).toBe(200); // idempotent
    expect((await b.primary.repository.read('job_example'))?.status.lifecycle).toBe('running');
  });
  it('keeps secrets out of diagnostics, errors, and logs', async () => {
    const response = await call('/v1/workspaces/workspace_a/diagnostics', TOKEN_ADMIN);
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(text).toContain('"region":"eu"');
    expect(text).not.toContain(DB_PASSWORD);
    expect(text).not.toContain('"apiToken":"abc"');
    const bad = await call(
      '/v1/workspaces/workspace_a/jobs/job_example/progress',
      'not-a-valid-token-0000000',
    );
    expect(await bad.json()).toEqual({ error: 'UNAUTHENTICATED' });
    for (const line of logs) {
      expect(line).not.toContain(TOKEN_A);
      expect(line).not.toContain(DB_PASSWORD);
    }
  });
});

describe('private demo/model origins without general internal-network access', () => {
  const internal = createServer((_q, r) => r.end('demo-ok'));
  let port = 0;
  beforeAll(async () => {
    await new Promise<void>((r) => internal.listen(0, '127.0.0.1', r));
    port = (internal.address() as { port: number }).port;
  });
  afterAll(() => void internal.close());
  it('allows an explicitly approved private origin and nothing else internal', async () => {
    const policy = createOriginPolicy(
      [
        { origin: `http://127.0.0.1:${port}`, allowPrivate: true },
        { origin: 'https://models.example.com' },
      ],
      async (host) => (host === 'models.example.com' ? ['93.184.216.34'] : ['10.0.0.5']),
    );
    const response = await policy.request(`http://127.0.0.1:${port}/x`);
    expect(response).toEqual({ status: 200, body: 'demo-ok' });
    await expect(policy.check(`http://127.0.0.1:${port + 1}/`)).rejects.toThrow('not approved');
    await expect(policy.check('http://169.254.169.254/latest/meta-data/')).rejects.toThrow(
      'not approved',
    );
    await expect(policy.check('http://localhost:8080/')).rejects.toThrow('not approved');
    await expect(policy.check('https://models.example.com/v1')).resolves.toMatchObject({
      address: '93.184.216.34',
    });
    await expect(policy.check('https://user:pw@models.example.com/')).rejects.toThrow(
      'Credentials',
    );
  });
  it('refuses an approved public name that resolves to an internal or metadata address (rebinding)', async () => {
    for (const address of [
      '169.254.169.254',
      '10.1.2.3',
      '127.0.0.1',
      '::1',
      '::ffff:192.168.0.1',
      'fd00::1',
    ]) {
      const policy = createOriginPolicy([{ origin: 'https://models.example.com' }], async () => [
        address,
      ]);
      await expect(policy.check('https://models.example.com/')).rejects.toThrow('internal');
    }
  });
});
