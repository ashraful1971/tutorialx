import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectProviderConformance, type OperationContext } from '@tutorialx/contracts';
import { selectProvider, wireProviders } from '@tutorialx/core';
import { afterEach, expect, it } from 'vitest';
import {
  createDirectoryStorage,
  directoryStorageDescriptor,
} from '../../examples/providers/directory-storage.js';
import { digest, timestamp } from '../fixtures/contracts.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const context = (): OperationContext => ({
  operationId: 'operation_storage',
  jobId: 'job_example',
  attemptId: 'attempt_storage',
  reservationId: null,
  outputDirectory: '/unused',
  deadlineAt: '2099-01-01T00:00:00Z',
  signal: new AbortController().signal,
});
async function* bytes(text: string) {
  yield Buffer.from(text.slice(0, 3));
  yield Buffer.from(text.slice(3));
}
async function drain(iterable: AsyncIterable<Uint8Array>) {
  const parts: Uint8Array[] = [];
  for await (const part of iterable) parts.push(part);
  return parts;
}
const collect = async (iterable: AsyncIterable<Uint8Array>) =>
  Buffer.concat(await drain(iterable)).toString();

it('adds a storage backend without editing core: wiring, negotiation, and the common harness', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tutorialx-storage-example-'));
  roots.push(root);
  const config = { maxObjectBytes: 1024 };
  const wiring = wireProviders([
    {
      descriptor: directoryStorageDescriptor,
      create: (selection) => createDirectoryStorage(selection.config, root),
    },
  ]);
  const selected = {
    selection: { id: 'example-directory-storage', version: '1.0.0', config, credentialRef: null },
    voiceId: null,
    visualIdentity: null,
  };
  const negotiated = await selectProvider(wiring, {
    kind: 'storage',
    selected,
    requirements: {
      languages: [],
      features: ['atomic-put'],
      formats: [],
      modalities: [],
      customScenes: [],
    },
    fallback: { schemaVersion: 1, candidates: [], maxCostUsdMicros: 0 },
    planDigest: digest,
    authorization: null,
    platform: 'linux',
    localOnly: true,
    remainingBudgetUsdMicros: 0,
    operation: 'put',
    estimateInput: {},
    context: context(),
    now: () => Date.parse(timestamp),
  });
  expect(negotiated.status).toBe('selected');
  const provider = createDirectoryStorage(config, root);
  expect(
    await inspectProviderConformance(provider, {
      kind: 'storage',
      validConfiguration: config,
      invalidConfiguration: { maxObjectBytes: 0 },
      estimateOperation: 'put',
      estimateInput: {},
      context: context(),
    }),
  ).toEqual([]);
});

it('stores atomically with checksums, reads ranges, lists pages, and rejects unsafe or conflicting writes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tutorialx-storage-example-'));
  roots.push(root);
  const provider = createDirectoryStorage({ maxObjectBytes: 16 }, root);
  const stored = await provider.put('a/one.txt', bytes('hello world'), context());
  expect(stored).toEqual({
    reference: { kind: 'local', path: 'a/one.txt' },
    digest: createHash('sha256').update('hello world').digest('hex'),
    sizeBytes: 11,
  });
  expect(await provider.put('a/one.txt', bytes('hello world'), context())).toEqual(stored);
  await expect(provider.put('a/one.txt', bytes('different'), context())).rejects.toThrow(
    'OBJECT_CONFLICT',
  );
  await expect(provider.put('a/big.txt', bytes('x'.repeat(40)), context())).rejects.toThrow(
    'OBJECT_TOO_LARGE',
  );
  expect(await provider.stat({ kind: 'local', path: 'a/big.txt' }, context())).toBeNull();
  await expect(provider.put('../escape', bytes('abc'), context())).rejects.toThrow();
  expect(
    await collect(provider.read(stored.reference, context(), { start: 6, endExclusive: 11 })),
  ).toBe('world');
  await provider.put('b/two.txt', bytes('2222'), context());
  const first = await provider.list('', null, 1, context());
  expect(first.objects.map((o) => o.reference)).toEqual([{ kind: 'local', path: 'a/one.txt' }]);
  const second = await provider.list('', first.nextCursor, 5, context());
  expect(second.objects.map((o) => o.reference)).toEqual([{ kind: 'local', path: 'b/two.txt' }]);
  await mkdir(join(root, 'link'));
  const outside = join(root, '..', 'outside.txt');
  await writeFile(outside, 'secret');
  await symlink(outside, join(root, 'link', 'out.txt'));
  await expect(
    collect(provider.read({ kind: 'local', path: 'link/out.txt' }, context())),
  ).rejects.toThrow();
  await provider.remove(stored.reference, context());
  expect(await provider.stat(stored.reference, context())).toBeNull();
  expect(await readFile(outside, 'utf8')).toBe('secret');
  await rm(outside);
});
