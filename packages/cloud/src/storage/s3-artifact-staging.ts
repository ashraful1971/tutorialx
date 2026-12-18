import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { chmod, mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import {
  type ArtifactManifest,
  type ArtifactStaging,
  artifactManifestSchema,
  idSchema,
  type MediaMetadata,
  mediaMetadataSchema,
  type OperationContext,
  paginationSchema,
  type RetainedArtifact,
  type StagedArtifact,
  type StorageReference,
  stagedArtifactSchema,
  timestampSchema,
} from '@tutorialx/contracts';
import { assertSafeKey, type ObjectStore, scopedObjectStore } from './object-store.js';

export class ArtifactStagingFailure extends Error {
  readonly code = 'PROVIDER_FAILED';
  constructor(readonly receiptId: string) {
    super(`Artifact staging failed; retained receipt ${receiptId} is not accepted output.`);
  }
}
export class UnreachableReferenceError extends Error {
  readonly code = 'POLICY_DENIED';
}

export interface S3ArtifactStagingOptions {
  store: ObjectStore;
  bucket: string;
  /** Deployment prefix inside the bucket; workspace and job scope are appended automatically. */
  prefix?: string;
  workspaceId: string;
  jobId: string;
  now(): string;
  maxArtifactBytes?: number;
  maxStructuredBytes?: number;
  /** Private directory for staged materialization. Defaults to a fresh directory under os.tmpdir(). */
  scratchDirectory?: string;
  inspectMedia?(
    path: string,
    manifest: ArtifactManifest,
    context: OperationContext,
  ): Promise<MediaMetadata>;
}

export interface RemoteArtifactStaging extends ArtifactStaging {
  /** Download a verified accepted/published object into a read-only local file for a worker. */
  materialize(
    manifest: ArtifactManifest,
    destinationDirectory: string,
    context: OperationContext,
  ): Promise<string>;
  /** The immutable object key this manifest must occupy in the bucket. */
  objectKey(manifest: ArtifactManifest): string;
  /**
   * Previews (default) or applies retention. Accepted objects are never deleted; staged copies
   * are removed only after the immutable object verifies, and orphans only on explicit request.
   */
  sweepRetention(
    policy: {
      olderThan: string;
      isAccepted(manifest: ArtifactManifest): boolean | Promise<boolean>;
      apply?: boolean;
      deleteOrphans?: boolean;
    },
    context: OperationContext,
  ): Promise<{
    removable: readonly { receiptId: string; reason: 'published-copy' | 'abandoned' | 'orphan' }[];
    retained: number;
    applied: boolean;
  }>;
}

/**
 * Remote workers can only read durable, scoped object references. A `local` reference names a
 * file on another machine's disk and is refused instead of being guessed or re-rooted.
 */
export function assertRemoteReadable(
  storage: StorageReference,
  scope: { bucket: string; keyPrefix: string },
): asserts storage is Extract<StorageReference, { kind: 'object' }> {
  if (storage.kind !== 'object')
    throw new UnreachableReferenceError(
      'Local-only artifact references are not readable by a remote worker; publish the artifact to object storage first.',
    );
  if (storage.bucket !== scope.bucket || !storage.key.startsWith(`${scope.keyPrefix}/`))
    throw new UnreachableReferenceError('Artifact reference is outside this worker scope.');
}

export function s3Scope(options: {
  prefix?: string | undefined;
  workspaceId: string;
  jobId: string;
}): string {
  const parts = [
    options.prefix,
    idSchema.parse(options.workspaceId),
    idSchema.parse(options.jobId),
  ];
  return assertSafeKey(parts.filter((part): part is string => !!part).join('/'));
}

export function createS3ArtifactStaging(options: S3ArtifactStagingOptions): RemoteArtifactStaging {
  const jobId = idSchema.parse(options.jobId);
  const workspaceId = idSchema.parse(options.workspaceId);
  if (!options.bucket) throw new Error('Supply an object-storage bucket.');
  const scope = s3Scope({ prefix: options.prefix, workspaceId, jobId });
  const store = scopedObjectStore(options.store, scope);
  const maximum = options.maxArtifactBytes ?? 5 * 1024 ** 3; // single PutObject ceiling
  const structuredMaximum = options.maxStructuredBytes ?? 16 * 1024 ** 2;
  for (const limit of [maximum, structuredMaximum])
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new Error('Artifact limits must be positive safe integers.');

  function check(context: OperationContext) {
    idSchema.parse(context.operationId);
    idSchema.parse(context.attemptId);
    if (context.jobId !== jobId) throw new Error('Artifact operation belongs to another job.');
    context.signal.throwIfAborted();
    if (
      Date.parse(timestampSchema.parse(context.deadlineAt)) <=
      Date.parse(timestampSchema.parse(options.now()))
    )
      throw new Error('Artifact operation deadline exceeded.');
  }
  const objectKey = (manifest: ArtifactManifest) =>
    `${scope}/objects/${manifest.provenance.attemptId}/${manifest.id}/${manifest.digest}`;
  const stagingKey = (id: string, name: string) => `${scope}/staging/${idSchema.parse(id)}/${name}`;
  function scoped(manifest: ArtifactManifest) {
    if (
      manifest.jobId !== jobId ||
      manifest.workspaceId !== workspaceId ||
      manifest.storage.kind !== 'object' ||
      manifest.storage.bucket !== options.bucket ||
      manifest.storage.key !== objectKey(manifest)
    )
      throw new UnreachableReferenceError(
        'Artifact manifest is outside its immutable job object scope or is not an object reference.',
      );
  }
  async function readAll(key: string, limit: number, context: OperationContext) {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of store.get(key, undefined, context.signal)) {
      size += chunk.byteLength;
      if (size > limit) throw new Error('Object exceeds its byte limit.');
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks, size);
  }
  /** Hash a stored object without trusting its metadata. */
  async function verifyObject(key: string, manifest: ArtifactManifest, context: OperationContext) {
    const head = await store.head(key);
    if (!head || head.sizeBytes !== manifest.sizeBytes)
      throw new Error('Artifact is missing or has an unexpected size.');
    const digest = createHash('sha256');
    let size = 0;
    for await (const chunk of store.get(key, undefined, context.signal)) {
      check(context);
      size += chunk.byteLength;
      if (size > manifest.sizeBytes) throw new Error('Artifact is larger than its manifest.');
      digest.update(chunk);
    }
    if (size !== manifest.sizeBytes || digest.digest('hex') !== manifest.digest)
      throw new Error('Artifact checksum verification failed.');
  }
  async function receipt(
    id: string,
    context: OperationContext,
    ready: boolean,
  ): Promise<StagedArtifact> {
    check(context);
    const result = stagedArtifactSchema.parse(
      JSON.parse((await readAll(stagingKey(id, 'intent.json'), 1 << 20, context)).toString('utf8')),
    );
    if (result.id !== id) throw new Error('Staging receipt identity differs from its key.');
    scoped(result.manifest);
    if (ready) {
      const marker = stagedArtifactSchema.parse(
        JSON.parse(
          (await readAll(stagingKey(id, 'ready.json'), 1 << 20, context)).toString('utf8'),
        ),
      );
      if (JSON.stringify(marker) !== JSON.stringify(result))
        throw new Error('Staging completion marker does not match its intent.');
    }
    return result;
  }
  async function putJson(key: string, value: unknown, context: OperationContext) {
    const bytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
    const put = await store.put(
      key,
      { bytes },
      {
        sha256Hex: createHash('sha256').update(bytes).digest('hex'),
        contentType: 'application/json',
        ifNoneMatch: true,
      },
      context.signal,
    );
    if (!put.created) throw new Error('Staging record already exists.');
  }
  const scratchRoot = async () => {
    const parent = options.scratchDirectory ?? tmpdir();
    await mkdir(parent, { recursive: true, mode: 0o700 });
    return mkdtemp(join(parent, 'tutorialx-s3-'));
  };

  return {
    objectKey,
    async stage(proposed, bytes, context) {
      check(context);
      const original = artifactManifestSchema.parse(proposed);
      if (
        original.jobId !== jobId ||
        original.workspaceId !== workspaceId ||
        original.provenance.attemptId !== context.attemptId
      )
        throw new Error('Artifact provenance does not match this job/attempt.');
      if (original.sizeBytes > maximum)
        throw new Error('Artifact exceeds the configured byte limit.');
      const manifest = artifactManifestSchema.parse({
        ...original,
        storage: {
          kind: 'object',
          bucket: options.bucket,
          key: objectKey(original),
          versionId: null,
        },
      });
      const result = stagedArtifactSchema.parse({
        schemaVersion: 1,
        id: `staged_${randomUUID()}`,
        createdAt: options.now(),
        manifest,
      });
      await putJson(stagingKey(result.id, 'intent.json'), result, context);
      const scratch = await scratchRoot();
      try {
        const file = join(scratch, 'bytes');
        const out = createWriteStream(file, { flags: 'wx', mode: 0o600 });
        let count = 0;
        const digest = createHash('sha256');
        await pipeline(
          (async function* () {
            for await (const chunk of bytes) {
              check(context);
              if (!(chunk instanceof Uint8Array)) throw new Error('Expected byte chunks.');
              count += chunk.byteLength;
              if (count > manifest.sizeBytes || count > maximum)
                throw new Error('Artifact stream exceeds its declared size.');
              digest.update(chunk);
              yield chunk;
            }
          })(),
          out,
        );
        check(context);
        if (count !== manifest.sizeBytes || digest.digest('hex') !== manifest.digest)
          throw new Error('Artifact stream does not match its manifest.');
        // The object appears atomically with a server-verified SHA-256 or not at all.
        const put = await store.put(
          stagingKey(result.id, 'bytes'),
          { path: file, sizeBytes: manifest.sizeBytes },
          { sha256Hex: manifest.digest, contentType: manifest.mimeType, ifNoneMatch: true },
          context.signal,
        );
        if (!put.created) throw new Error('Staged bytes already exist.');
        await putJson(stagingKey(result.id, 'ready.json'), result, context);
        return result;
      } catch {
        throw new ArtifactStagingFailure(result.id);
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    },
    async describe(id, context) {
      return receipt(id, context, true);
    },
    async publish(id, context) {
      const staged = await receipt(id, context, true);
      const { manifest } = staged;
      if (manifest.provenance.attemptId !== context.attemptId)
        throw new Error('Only the owning attempt can publish staged output.');
      const source = stagingKey(id, 'bytes');
      await verifyObject(source, manifest, context);
      const structured = ['json', 'text', 'html', 'subtitles'].includes(manifest.kind);
      if (structured) {
        if (manifest.sizeBytes > structuredMaximum)
          throw new Error('Structured artifact exceeds its inspection byte limit.');
        let text: string;
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(
            await readAll(source, structuredMaximum, context),
          );
        } catch {
          throw new Error('Structured artifact is not valid UTF-8.');
        }
        if (manifest.kind === 'json') {
          try {
            JSON.parse(text);
          } catch {
            throw new Error('Structured artifact is not valid JSON.');
          }
        }
      }
      if (['audio', 'video', 'image'].includes(manifest.kind)) {
        if (!options.inspectMedia)
          throw new Error(
            'A selected media inspector is required before accepting media artifacts.',
          );
        const scratch = await scratchRoot();
        try {
          const path = await materializeKey(source, manifest, scratch, context);
          let actual: MediaMetadata;
          try {
            actual = mediaMetadataSchema.parse(
              await options.inspectMedia(path, structuredClone(manifest), context),
            );
          } catch {
            throw new Error('Selected media inspector could not verify the staged artifact.');
          }
          const expected = manifest.media!;
          for (const key of Object.keys(expected) as (keyof MediaMetadata)[]) {
            if (key === 'frameRate' && actual.frameRate && expected.frameRate) {
              if (
                BigInt(actual.frameRate.numerator) * BigInt(expected.frameRate.denominator) !==
                BigInt(expected.frameRate.numerator) * BigInt(actual.frameRate.denominator)
              )
                throw new Error('Measured frame rate differs from the declared artifact.');
            } else if (JSON.stringify(actual[key]) !== JSON.stringify(expected[key]))
              throw new Error('Measured media metadata differs from the declared artifact.');
          }
        } finally {
          await rm(scratch, { recursive: true, force: true });
        }
      }
      check(context);
      const destination = objectKey(manifest);
      // Content-addressed key + create-only copy: an existing different object is never replaced.
      await store.copy(source, destination, { ifNoneMatch: true });
      await verifyObject(destination, manifest, context);
      return manifest;
    },
    async verify(input, context) {
      check(context);
      const manifest = artifactManifestSchema.parse(input);
      scoped(manifest);
      await verifyObject(objectKey(manifest), manifest, context);
    },
    async retained(input, context) {
      check(context);
      const page = paginationSchema.parse(input);
      const listed = await store.list(`${scope}/staging/`, {
        delimiter: '/',
        token: page.cursor === null ? null : Buffer.from(page.cursor, 'base64url').toString('utf8'),
        limit: page.limit,
      });
      const items: RetainedArtifact[] = [];
      for (const prefix of listed.prefixes) {
        const id = prefix.slice(`${scope}/staging/`.length).replace(/\/$/, '');
        if (!idSchema.safeParse(id).success) continue;
        check(context);
        try {
          const value = await receipt(id, context, false);
          let phase: RetainedArtifact['phase'] = 'partial';
          try {
            await receipt(id, context, true);
            if ((await store.head(stagingKey(id, 'bytes')))?.sizeBytes === value.manifest.sizeBytes)
              phase = 'staged';
          } catch {
            // Missing ready marker or bytes: still a partial retained receipt.
          }
          if (phase === 'staged') {
            const published = await store.head(objectKey(value.manifest));
            if (published?.sizeBytes === value.manifest.sizeBytes) phase = 'published';
          }
          items.push({
            receiptId: id,
            phase,
            createdAt: value.createdAt,
            manifest: value.manifest,
          });
        } catch {
          items.push({ receiptId: id, phase: 'unreadable', createdAt: null, manifest: null });
        }
      }
      return {
        items,
        nextCursor: listed.nextToken ? Buffer.from(listed.nextToken).toString('base64url') : null,
      };
    },
    async sweepRetention(policy, context) {
      check(context);
      const cutoff = Date.parse(timestampSchema.parse(policy.olderThan));
      const newest = new Map<string, number>();
      let token: string | null = null;
      do {
        const page: Awaited<ReturnType<typeof store.list>> = await store.list(`${scope}/staging/`, {
          delimiter: null,
          token,
          limit: 1000,
        });
        for (const entry of page.objects) {
          const id = entry.key.slice(`${scope}/staging/`.length).split('/')[0] ?? '';
          if (!idSchema.safeParse(id).success) continue;
          newest.set(id, Math.max(newest.get(id) ?? 0, Date.parse(entry.lastModified)));
        }
        token = page.nextToken;
      } while (token);
      const removable: { receiptId: string; reason: 'published-copy' | 'abandoned' | 'orphan' }[] =
        [];
      let retained = 0;
      for (const [id, modified] of newest) {
        check(context);
        if (modified >= cutoff) {
          retained += 1;
          continue;
        }
        let manifest: ArtifactManifest | null = null;
        try {
          manifest = (await receipt(id, context, false)).manifest;
        } catch {
          manifest = null;
        }
        if (!manifest) {
          removable.push({ receiptId: id, reason: 'abandoned' });
          continue;
        }
        const published = await store.head(objectKey(manifest));
        if (published) {
          let verified = true;
          try {
            await verifyObject(objectKey(manifest), manifest, context);
          } catch {
            verified = false;
          }
          if (verified && (await policy.isAccepted(manifest))) {
            removable.push({ receiptId: id, reason: 'published-copy' });
          } else if (policy.deleteOrphans === true)
            removable.push({ receiptId: id, reason: 'orphan' });
          else retained += 1;
        } else removable.push({ receiptId: id, reason: 'abandoned' });
      }
      if (policy.apply === true)
        for (const entry of removable) {
          let cursor: string | null = null;
          do {
            const page: Awaited<ReturnType<typeof store.list>> = await store.list(
              `${scope}/staging/${entry.receiptId}/`,
              { delimiter: null, token: cursor, limit: 100 },
            );
            for (const object of page.objects) await store.remove(object.key);
            cursor = page.nextToken;
          } while (cursor);
        }
      return { removable, retained, applied: policy.apply === true };
    },
    async materialize(input, destinationDirectory, context) {
      check(context);
      const manifest = artifactManifestSchema.parse(input);
      assertRemoteReadable(manifest.storage, { bucket: options.bucket, keyPrefix: scope });
      scoped(manifest);
      return materializeKey(objectKey(manifest), manifest, destinationDirectory, context);
    },
  };

  async function materializeKey(
    key: string,
    manifest: ArtifactManifest,
    directory: string,
    context: OperationContext,
  ): Promise<string> {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const target = join(directory, manifest.id);
    const partial = `${target}.partial`;
    const digest = createHash('sha256');
    let size = 0;
    try {
      await pipeline(
        (async function* () {
          for await (const chunk of store.get(key, undefined, context.signal)) {
            check(context);
            size += chunk.byteLength;
            if (size > manifest.sizeBytes) throw new Error('Object is larger than its manifest.');
            digest.update(chunk);
            yield chunk;
          }
        })(),
        createWriteStream(partial, { flags: 'wx', mode: 0o600 }),
      );
      if (size !== manifest.sizeBytes || digest.digest('hex') !== manifest.digest)
        throw new Error('Downloaded artifact does not match its manifest.');
      await chmod(partial, 0o400);
      await rename(partial, target);
      if ((await stat(target)).size !== manifest.sizeBytes)
        throw new Error('Materialization failed.');
      return target;
    } catch (error) {
      await rm(partial, { force: true });
      throw error;
    }
  }
}
