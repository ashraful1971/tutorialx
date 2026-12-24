import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import type {
  IsolatedExecution,
  IsolationProvider,
  OperationContext,
  StorageReference,
} from '@tutorialx/contracts';
import type { ContainerRuntime } from './runtime.js';

export class IsolationError extends Error {
  constructor(
    readonly code: 'POLICY_DENIED' | 'DEADLINE_EXCEEDED' | 'RESOURCE_EXHAUSTED' | 'PROVIDER_FAILED',
    message: string,
  ) {
    super(message);
  }
}

export interface ContainerIsolationOptions {
  runtime: ContainerRuntime;
  /** Exact image references (prefer `name@sha256:...`) this deployment trusts for custom code. */
  allowedImages: readonly string[];
  maxInputBytes?: number;
  maxInputFiles?: number;
  maxOutputBytes?: number;
  maxOutputFiles?: number;
  maxLogBytes?: number;
  /** Container uid:gid. Must not be root. */
  user?: string;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Copy inputs into a fresh read-only root. Links, devices, and oversized trees are refused. */
async function stageInputs(
  source: string,
  target: string,
  limits: { bytes: number; files: number },
) {
  const root = resolve(source);
  let bytes = 0;
  let files = 0;
  async function walk(directory: string) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const from = join(directory, entry.name);
      const to = join(target, relative(root, from));
      const info = await lstat(from);
      if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory()))
        throw new IsolationError('POLICY_DENIED', 'Input contains a link or special file.');
      if (info.isFile() && info.nlink > 1)
        throw new IsolationError('POLICY_DENIED', 'Input contains a hard-linked file.');
      if (info.isDirectory()) {
        await mkdir(to, { mode: 0o755 });
        await walk(from);
        await chmod(to, 0o555);
      } else {
        files += 1;
        bytes += info.size;
        if (files > limits.files || bytes > limits.bytes)
          throw new IsolationError('RESOURCE_EXHAUSTED', 'Input exceeds its staging limits.');
        await copyFile(from, to);
        await chmod(to, 0o444);
      }
    }
  }
  await mkdir(target, { mode: 0o755 });
  if (!(await lstat(root)).isDirectory())
    throw new IsolationError('POLICY_DENIED', 'Input root is not a directory.');
  await walk(root);
  await chmod(target, 0o555);
}

/** Staged directories are read-only, so a non-root owner must regain write access to delete them. */
async function removeStaged(target: string) {
  async function unlock(directory: string) {
    await chmod(directory, 0o700);
    for (const entry of await readdir(directory, { withFileTypes: true }))
      if (entry.isDirectory()) await unlock(join(directory, entry.name));
  }
  if ((await lstat(target).catch(() => null))?.isDirectory()) await unlock(target);
  await rm(target, { recursive: true, force: true });
}

/** Only plain files below the output root count as results; anything else fails the run. */
async function collectOutputs(root: string, limits: { bytes: number; files: number }) {
  const found: string[] = [];
  let bytes = 0;
  async function walk(directory: string) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const info = await lstat(path);
      if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory()))
        throw new IsolationError('POLICY_DENIED', 'Output contains a link or special file.');
      if (info.isDirectory()) await walk(path);
      else {
        bytes += info.size;
        found.push(relative(root, path).split(sep).join('/'));
        if (found.length > limits.files || bytes > limits.bytes)
          throw new IsolationError('RESOURCE_EXHAUSTED', 'Output exceeds its limits.');
      }
    }
  }
  await walk(root);
  return found.sort();
}

/**
 * Executes generated or untrusted compositions in a container with: a staged read-only input copy,
 * a single writable output tree validated afterwards, no environment, no network, dropped
 * capabilities, a read-only root filesystem, and CPU/memory/pid/time limits.
 */
export function createContainerIsolation(options: ContainerIsolationOptions): IsolationProvider {
  const limits = {
    inputBytes: options.maxInputBytes ?? 1024 ** 3,
    inputFiles: options.maxInputFiles ?? 10_000,
    outputBytes: options.maxOutputBytes ?? 4 * 1024 ** 3,
    outputFiles: options.maxOutputFiles ?? 10_000,
    logBytes: options.maxLogBytes ?? 4 * 1024 ** 2,
  };
  const user = options.user ?? '65534:65534';
  if (/^0(:|$)/.test(user) || user.startsWith('root'))
    throw new Error('Isolation must not run as root.');
  return {
    descriptor: {
      id: 'container-isolation',
      kind: 'isolation',
      version: '1.0.0',
      contractVersion: 1,
      configurationSchema: {
        type: 'object',
        properties: { allowedImages: { type: 'array', items: { type: 'string' } } },
        required: ['allowedImages'],
        additionalProperties: false,
      },
      capabilities: {
        features: ['isolation:container', 'network:none'],
        languages: [],
        formats: [],
        modalities: [],
      },
      runtime: {
        platforms: ['linux', 'darwin', 'win32'],
        dependencies: [
          { id: 'container-runtime', versionRange: 'Docker-compatible daemon', optional: false },
        ],
        memoryMiB: 128,
        gpu: false,
      },
      execution: {
        location: 'local',
        maxDurationMs: 3_600_000,
        cancellation: 'cooperative',
        sideEffect: 'idempotent',
        idempotency: 'supported',
        permissions: ['write-work'],
      },
      pricing: 'free',
    },
    validateConfiguration: (config) => ({
      ready: Array.isArray(config.allowedImages) && config.allowedImages.length > 0,
      diagnostics: [],
    }),
    readiness: async () => {
      const ready = await options.runtime.available();
      return {
        ready,
        diagnostics: ready
          ? []
          : [
              {
                code: 'CONTAINER_RUNTIME_UNAVAILABLE',
                classification: 'permanent',
                retryable: false,
                message:
                  'No container runtime is reachable. Custom compositions are refused rather than run unisolated.',
              },
            ],
      };
    },
    estimate: async (_o, _i, context) => {
      context.signal.throwIfAborted();
      return { expectedUsdMicros: 0, upperBoundUsdMicros: 0, validUntil: null, uncertainty: [] };
    },
    async execute(request: IsolatedExecution, context: OperationContext) {
      context.signal.throwIfAborted();
      if (!options.allowedImages.includes(request.image))
        throw new IsolationError('POLICY_DENIED', 'Image is not on this deployment allowlist.');
      if (request.allowedOrigins.length > 0)
        throw new IsolationError(
          'POLICY_DENIED',
          'This provider runs containers with no network. Render with host-fetched, staged assets instead.',
        );
      if (
        !(request.cpu > 0 && request.cpu <= 64) ||
        !Number.isInteger(request.memoryMiB) ||
        request.memoryMiB < 16 ||
        request.memoryMiB > 262_144 ||
        !Number.isInteger(request.maxDurationMs) ||
        request.maxDurationMs < 1
      )
        throw new IsolationError('POLICY_DENIED', 'Invalid resource limits.');
      const remaining = Date.parse(context.deadlineAt) - Date.now();
      if (remaining <= 0)
        throw new IsolationError('DEADLINE_EXCEEDED', 'Operation deadline exceeded.');
      const base = resolve(
        context.outputDirectory,
        `isolation-${NAME.test(context.operationId) ? context.operationId : randomUUID()}`,
      );
      const staged = join(base, 'input');
      const out = join(base, 'out');
      const logs = join(base, 'logs');
      await removeStaged(staged);
      await rm(base, { recursive: true, force: true });
      await mkdir(base, { recursive: true, mode: 0o700 });
      try {
        await stageInputs(request.inputDirectory, staged, {
          bytes: limits.inputBytes,
          files: limits.inputFiles,
        });
        await mkdir(out, { mode: 0o777 });
        await chmod(out, 0o777);
        await mkdir(logs, { mode: 0o700 });
        const stdout = createWriteStream(join(logs, 'stdout.log'), { mode: 0o600 });
        const stderr = createWriteStream(join(logs, 'stderr.log'), { mode: 0o600 });
        const cap = (stream: typeof stdout) => {
          let written = 0;
          const write = stream.write.bind(stream);
          stream.write = ((chunk: Buffer, ...rest: never[]) => {
            written += chunk.length;
            return written > limits.logBytes ? true : write(chunk, ...rest);
          }) as typeof stream.write;
        };
        cap(stdout);
        cap(stderr);
        const result = await options.runtime.run(
          {
            name: `tutorialx-${randomUUID()}`,
            image: request.image,
            command: request.command,
            env: {},
            mounts: [
              { source: staged, target: '/input', readOnly: true },
              { source: out, target: '/output', readOnly: false },
            ],
            network: 'none',
            cpus: request.cpu,
            memoryMiB: request.memoryMiB,
            pidsLimit: 256,
            user,
            workdir: '/output',
          },
          {
            stdout,
            stderr,
            timeoutMs: Math.min(request.maxDurationMs, remaining),
            signal: context.signal,
          },
        );
        await Promise.all([new Promise((r) => stdout.end(r)), new Promise((r) => stderr.end(r))]);
        if (result.timedOut)
          throw new IsolationError(
            'DEADLINE_EXCEEDED',
            'Isolated execution timed out and was killed.',
          );
        if (result.oomKilled)
          throw new IsolationError(
            'RESOURCE_EXHAUSTED',
            'Isolated execution exceeded its memory limit.',
          );
        const outputs = await collectOutputs(out, {
          bytes: limits.outputBytes,
          files: limits.outputFiles,
        });
        const rel = (path: string): StorageReference => ({
          kind: 'local',
          path: relative(resolve(context.outputDirectory), join(base, path)).split(sep).join('/'),
        });
        return {
          exitCode: result.exitCode ?? -1,
          stdoutArtifact: rel('logs/stdout.log'),
          stderrArtifact: rel('logs/stderr.log'),
          outputReferences: result.exitCode === 0 ? outputs.map((name) => rel(`out/${name}`)) : [],
        };
      } catch (error) {
        if (error instanceof IsolationError) throw error;
        throw new IsolationError(
          'PROVIDER_FAILED',
          'Isolated execution failed before producing results.',
        );
      } finally {
        // The input copy has no use after the run; a retry removes whatever could not be deleted.
        await removeStaged(staged).catch(() => {});
      }
    },
  };
}
