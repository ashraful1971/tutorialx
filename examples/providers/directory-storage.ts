import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, lstat, mkdir, open, readdir, realpath, stat, unlink } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  type JsonObject,
  type OperationContext,
  type ProviderDescriptor,
  type ProviderReadiness,
  relativeArtifactPathSchema,
  type StorageProvider,
  type StorageReference,
  type StoredObject,
} from '@tutorialx/contracts';

/** A complete small storage backend: content-addressed-checked, atomic, contained, no dependencies. */
export const directoryStorageDescriptor: ProviderDescriptor & { kind: 'storage' } = {
  id: 'example-directory-storage',
  kind: 'storage',
  version: '1.0.0',
  contractVersion: 1,
  configurationSchema: {
    type: 'object',
    properties: { maxObjectBytes: { type: 'integer', minimum: 1 } },
    required: ['maxObjectBytes'],
    additionalProperties: false,
  },
  capabilities: {
    languages: [],
    features: ['atomic-put', 'ranged-read'],
    formats: [],
    modalities: [],
  },
  runtime: { platforms: ['linux', 'darwin', 'win32'], dependencies: [], memoryMiB: 16, gpu: false },
  execution: {
    location: 'local',
    maxDurationMs: 60_000,
    cancellation: 'cooperative',
    sideEffect: 'idempotent',
    idempotency: 'supported',
    permissions: ['read-assets', 'write-work'],
  },
  pricing: 'free',
};

function validConfiguration(config: JsonObject) {
  return (
    Object.keys(config).length === 1 &&
    Number.isSafeInteger(config.maxObjectBytes) &&
    Number(config.maxObjectBytes) >= 1
  );
}

/** `root` is a trusted directory chosen by the composition root. Keys are untrusted. */
export function createDirectoryStorage(config: JsonObject, root: string): StorageProvider {
  const limit = Number(config.maxObjectBytes);
  const base = resolve(root);
  const contained = (key: string) => {
    relativeArtifactPathSchema.parse(key);
    const target = resolve(base, key);
    const rel = relative(base, target);
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`))
      throw new Error('KEY_ESCAPES_ROOT');
    return target;
  };
  const pathOf = (reference: StorageReference) => {
    if (reference.kind !== 'local') throw new Error('UNSUPPORTED_REFERENCE');
    return contained(reference.path);
  };
  const live = (context: OperationContext) => {
    context.signal.throwIfAborted();
    if (Date.parse(context.deadlineAt) <= Date.now()) throw new Error('DEADLINE_EXCEEDED');
  };
  async function describe(path: string, key: string): Promise<StoredObject | null> {
    const info = await lstat(path).catch(() => null);
    if (!info?.isFile() || info.isSymbolicLink()) return null;
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return {
      reference: { kind: 'local', path: key },
      digest: hash.digest('hex'),
      sizeBytes: info.size,
    };
  }
  return {
    descriptor: directoryStorageDescriptor,
    validateConfiguration: (value): ProviderReadiness =>
      validConfiguration(value)
        ? { ready: true, diagnostics: [] }
        : {
            ready: false,
            diagnostics: [
              {
                code: 'STORAGE_CONFIGURATION_INVALID',
                message: 'Set maxObjectBytes to a positive integer.',
                classification: 'permanent',
                retryable: false,
              },
            ],
          },
    async readiness() {
      const ok = (await stat(base).catch(() => null))?.isDirectory() === true;
      return ok
        ? { ready: true, diagnostics: [] }
        : {
            ready: false,
            diagnostics: [
              {
                code: 'STORAGE_ROOT_MISSING',
                message: 'The storage root is not a directory.',
                classification: 'permanent',
                retryable: false,
              },
            ],
          };
    },
    async estimate() {
      return { expectedUsdMicros: 0, upperBoundUsdMicros: 0, validUntil: null, uncertainty: [] };
    },
    async put(key, content, context) {
      live(context);
      const destination = contained(key);
      await mkdir(dirname(destination), { recursive: true });
      const partial = join(dirname(destination), `.${randomUUID()}.partial`);
      const hash = createHash('sha256');
      let size = 0;
      const output = await open(partial, 'wx', 0o600);
      try {
        for await (const chunk of content) {
          live(context);
          size += chunk.byteLength;
          if (size > limit) throw new Error('OBJECT_TOO_LARGE');
          hash.update(chunk);
          await output.write(chunk);
        }
        await output.sync();
      } catch (error) {
        await output.close();
        await unlink(partial).catch(() => undefined);
        throw error;
      }
      await output.close();
      const digest = hash.digest('hex');
      try {
        // Link, never rename over: an existing object with other bytes is a conflict, not an overwrite.
        await link(partial, destination);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const existing = await describe(destination, key);
        if (existing?.digest !== digest) throw new Error('OBJECT_CONFLICT');
      } finally {
        await unlink(partial).catch(() => undefined);
      }
      return { reference: { kind: 'local', path: key }, digest, sizeBytes: size };
    },
    async *read(reference, context, range) {
      live(context);
      const path = pathOf(reference);
      const real = await realpath(path);
      if (relative(await realpath(base), real).startsWith('..'))
        throw new Error('KEY_ESCAPES_ROOT');
      const options = range ? { start: range.start, end: range.endExclusive - 1 } : {};
      for await (const chunk of createReadStream(real, options)) {
        live(context);
        yield chunk as Uint8Array;
      }
    },
    async stat(reference, context) {
      live(context);
      return describe(pathOf(reference), (reference as { path: string }).path);
    },
    async remove(reference, context) {
      live(context);
      await unlink(pathOf(reference)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
    },
    async list(prefix, cursor, limitCount, context) {
      live(context);
      const found: string[] = [];
      const walk = async (directory: string) => {
        for (const name of (await readdir(directory).catch(() => [])).sort()) {
          const path = join(directory, name);
          const info = await lstat(path);
          if (info.isDirectory() && !info.isSymbolicLink()) await walk(path);
          else if (info.isFile() && !name.startsWith('.'))
            found.push(relative(base, path).split(sep).join('/'));
        }
      };
      await walk(base);
      const keys = found.filter(
        (key) => key.startsWith(prefix) && (cursor === null || key > cursor),
      );
      const page = keys.slice(0, limitCount);
      const objects: StoredObject[] = [];
      for (const key of page) {
        const object = await describe(contained(key), key);
        if (object) objects.push(object);
      }
      return { objects, nextCursor: keys.length > limitCount ? (page.at(-1) ?? null) : null };
    },
  };
}
