import { spawn } from 'node:child_process';
import type { Writable } from 'node:stream';

export interface ContainerSpec {
  name: string;
  image: string;
  command: readonly string[];
  /** Only these variables exist inside the container; nothing is inherited from the host. */
  env: Readonly<Record<string, string>>;
  mounts: readonly { source: string; target: string; readOnly: boolean }[];
  /** `none` is the only mode this provider requests. */
  network: 'none';
  cpus: number;
  memoryMiB: number;
  pidsLimit: number;
  user: string;
  workdir: string;
}
export interface ContainerResult {
  exitCode: number | null;
  timedOut: boolean;
  oomKilled: boolean;
}
/** Injectable so the provider's policy can be tested without a daemon, and run for real with one. */
export interface ContainerRuntime {
  available(): Promise<boolean>;
  run(
    spec: ContainerSpec,
    io: { stdout: Writable; stderr: Writable; timeoutMs: number; signal: AbortSignal },
  ): Promise<ContainerResult>;
}

/** Hardened `docker run` argument vector. Never builds a shell string. */
export function dockerArguments(spec: ContainerSpec): string[] {
  return [
    'run',
    '--name',
    spec.name,
    '--pull=never',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    `--network=${spec.network}`,
    `--memory=${spec.memoryMiB}m`,
    `--memory-swap=${spec.memoryMiB}m`,
    `--cpus=${spec.cpus}`,
    `--pids-limit=${spec.pidsLimit}`,
    '--tmpfs=/tmp:rw,noexec,nosuid,size=64m',
    `--user=${spec.user}`,
    `--workdir=${spec.workdir}`,
    ...Object.entries(spec.env).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
    ...spec.mounts.flatMap((mount) => [
      '--mount',
      `type=bind,source=${mount.source},target=${mount.target}${mount.readOnly ? ',readonly' : ''}`,
    ]),
    spec.image,
    ...spec.command,
  ];
}

function docker(args: string[], timeoutMs = 20_000): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', () => resolve({ code: null, out }));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

export function createDockerCliRuntime(): ContainerRuntime {
  return {
    async available() {
      return (await docker(['version', '--format', '{{.Server.Version}}'])).code === 0;
    },
    async run(spec, io) {
      const child = spawn('docker', dockerArguments(spec), {
        // Host environment is not forwarded to the client process either, except what docker needs.
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          DOCKER_HOST: process.env.DOCKER_HOST ?? '',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.pipe(io.stdout, { end: false });
      child.stderr.pipe(io.stderr, { end: false });
      let timedOut = false;
      const kill = () => void docker(['kill', spec.name]);
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, io.timeoutMs);
      io.signal.addEventListener('abort', kill, { once: true });
      const code = await new Promise<number | null>((resolve) => {
        child.on('error', () => resolve(null));
        child.on('close', resolve);
      });
      clearTimeout(timer);
      io.signal.removeEventListener('abort', kill);
      const inspected = await docker(['inspect', '--format', '{{.State.OOMKilled}}', spec.name]);
      await docker(['rm', '-f', spec.name]);
      return { exitCode: code, timedOut, oomKilled: inspected.out.trim() === 'true' };
    },
  };
}
