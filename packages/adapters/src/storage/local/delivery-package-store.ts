import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { type ArtifactManifest, idSchema, relativeArtifactPathSchema } from '@tutorialx/contracts';
import {
  type DeliveryPackageStore,
  type DeliveryPackageTarget,
  deliveryPackageDirectory,
  type MeasuredPackageFile,
} from '@tutorialx/core';
import { hasCode, isWithin, managedDirectory } from '../../workspace/files.js';
import { artifactPath, syncDirectory } from './bytes.js';

async function measure(path: string): Promise<MeasuredPackageFile> {
  const digest = createHash('sha256');
  let sizeBytes = 0;
  for await (const chunk of createReadStream(path)) {
    digest.update(chunk as Buffer);
    sizeBytes += (chunk as Buffer).byteLength;
  }
  return { digest: digest.digest('hex'), sizeBytes };
}

async function walk(root: string, current = root): Promise<string[]> {
  const result: string[] = [];
  for (const entry of (await readdir(current, { withFileTypes: true })).sort((a, b) =>
    a.name < b.name ? -1 : 1,
  )) {
    const path = join(current, entry.name);
    if (entry.isSymbolicLink()) throw new Error('DELIVERY_PACKAGE_SYMLINK');
    if (entry.isDirectory()) result.push(...(await walk(root, path)));
    else if (entry.isFile()) result.push(path);
    else throw new Error('DELIVERY_PACKAGE_UNSUPPORTED_ENTRY');
  }
  return result;
}

/**
 * Local `output/<variant>/<package>/` destination. Bytes are staged under `output/.packages` and one
 * rename exposes the finished directory; a failed or aborted package is never visible as delivery.
 * There is deliberately no upload or publish operation.
 */
export async function createLocalDeliveryPackageStore(options: {
  jobDirectory: string;
}): Promise<DeliveryPackageStore> {
  if ((await lstat(options.jobDirectory)).isSymbolicLink())
    throw new Error('Delivery root must not be redirected.');
  const root = await realpath(options.jobDirectory);
  const output = await managedDirectory(root, resolve(root, 'output'));
  const staging = await managedDirectory(root, resolve(output, '.packages'));

  const finalDirectory = (target: DeliveryPackageTarget) =>
    resolve(root, deliveryPackageDirectory(target));

  return {
    async begin(target) {
      const destination = finalDirectory(target);
      if (!isWithin(output, destination)) throw new Error('DELIVERY_PACKAGE_PATH_ESCAPE');
      try {
        await lstat(destination);
        throw new Error('DELIVERY_PACKAGE_EXISTS');
      } catch (error) {
        if (!hasCode(error, 'ENOENT')) throw error;
      }
      const area = resolve(staging, `${idSchema.parse(target.packageId)}-${randomUUID()}`);
      await mkdir(area, { mode: 0o700 });
      let sealed = false;
      const place = (path: string) => {
        relativeArtifactPathSchema.parse(path);
        const file = resolve(area, path);
        if (!isWithin(area, file)) throw new Error('DELIVERY_PACKAGE_PATH_ESCAPE');
        return file;
      };
      return {
        async copyArtifact(path: string, artifact: ArtifactManifest) {
          if (artifact.storage.kind !== 'local') throw new Error('DELIVERY_ARTIFACT_NOT_LOCAL');
          const source = await artifactPath(root, artifact.storage.path);
          const info = await lstat(source);
          if (!info.isFile() || info.isSymbolicLink()) throw new Error('DELIVERY_SOURCE_INVALID');
          const destination = place(path);
          await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
          const input = createReadStream(source);
          const output = await open(destination, 'wx', 0o644);
          try {
            for await (const chunk of input) await output.write(chunk as Buffer);
            await output.sync();
          } finally {
            await output.close();
          }
          return measure(destination);
        },
        async writeText(path: string, content: string) {
          const destination = place(path);
          await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
          await writeFile(destination, content, { flag: 'wx', mode: 0o644 });
          return measure(destination);
        },
        async seal() {
          if (sealed) throw new Error('DELIVERY_PACKAGE_EXISTS');
          await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
          try {
            await lstat(destination);
            throw new Error('DELIVERY_PACKAGE_EXISTS');
          } catch (error) {
            if (!hasCode(error, 'ENOENT')) throw error;
          }
          await chmod(area, 0o755);
          await syncDirectory(area);
          await rename(area, destination);
          await syncDirectory(dirname(destination));
          sealed = true;
        },
        async abort() {
          if (!sealed) await rm(area, { recursive: true, force: true });
        },
      };
    },
    async inspect(target) {
      const directory = finalDirectory(target);
      let files: string[];
      try {
        files = await walk(directory);
      } catch (error) {
        if (hasCode(error, 'ENOENT')) return null;
        throw error;
      }
      return {
        files: await Promise.all(
          files.map(async (file) => ({
            path: file
              .slice(directory.length + 1)
              .split('\\')
              .join('/'),
            ...(await measure(file)),
          })),
        ),
      };
    },
    async readText(target, path) {
      relativeArtifactPathSchema.parse(path);
      const directory = finalDirectory(target);
      const file = resolve(directory, path);
      if (!isWithin(directory, file)) throw new Error('DELIVERY_PACKAGE_PATH_ESCAPE');
      const info = await lstat(file);
      if (!info.isFile() || info.isSymbolicLink() || info.size > 4 * 1024 * 1024)
        throw new Error('DELIVERY_PACKAGE_FILE_INVALID');
      return readFile(file, 'utf8');
    },
  };
}
