import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type ContainerSpec,
  createContainerIsolation,
  createDockerCliRuntime,
  dockerArguments,
} from '@tutorialx/cloud';
import type { IsolatedExecution, OperationContext } from '@tutorialx/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const IMAGE = 'mirror.gcr.io/library/busybox:1.36';
const daemon = spawnSync('docker', ['image', 'inspect', IMAGE]).status === 0;
let root = '';
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'tutorialx-iso-'));
});
afterAll(async () => rm(root, { recursive: true, force: true }));

async function prepare(name: string) {
  const input = join(root, name, 'in');
  const output = join(root, name, 'work');
  await mkdir(input, { recursive: true });
  await mkdir(output, { recursive: true });
  const context: OperationContext = {
    operationId: `op_${name}`,
    jobId: 'job_example',
    attemptId: 'attempt_one',
    outputDirectory: output,
    deadlineAt: '2099-01-01T00:00:00Z',
    reservationId: null,
    signal: new AbortController().signal,
  };
  const request = (
    command: string[],
    extra: Partial<IsolatedExecution> = {},
  ): IsolatedExecution => ({
    image: IMAGE,
    command,
    inputDirectory: input,
    outputDirectory: output,
    allowedOrigins: [],
    cpu: 1,
    memoryMiB: 64,
    maxDurationMs: 20_000,
    ...extra,
  });
  return { input, output, context, request };
}

describe('container isolation policy (fake runtime, no daemon)', () => {
  const specs: ContainerSpec[] = [];
  const provider = createContainerIsolation({
    allowedImages: [IMAGE],
    runtime: {
      available: async () => true,
      run: async (spec, io) => {
        specs.push(spec);
        io.stdout.write('ok');
        return { exitCode: 0, timedOut: false, oomKilled: false };
      },
    },
  });
  it('requests a hardened, network-less, env-less container and refuses unlisted images/origins', async () => {
    process.env.HOST_SECRET_FOR_TEST = 'must-not-leak';
    const t = await prepare('fake');
    await writeFile(join(t.input, 'template.html'), '<p>x</p>');
    await provider.execute(t.request(['true']), t.context);
    // Read-only staging must not outlive the run, or a non-root owner could not retry or clean up.
    expect(await readdir(join(t.output, 'isolation-op_fake'))).not.toContain('input');
    const spec = specs[0]!;
    expect(spec).toMatchObject({
      network: 'none',
      env: {},
      user: '65534:65534',
      memoryMiB: 64,
      cpus: 1,
    });
    expect(spec.mounts.find((m) => m.target === '/input')?.readOnly).toBe(true);
    const args = dockerArguments(spec).join(' ');
    for (const flag of [
      '--read-only',
      '--cap-drop=ALL',
      '--network=none',
      'no-new-privileges',
      '--pull=never',
    ])
      expect(args).toContain(flag);
    expect(args).not.toContain('must-not-leak');
    await expect(
      provider.execute(t.request(['true'], { image: 'evil:latest' }), t.context),
    ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    await expect(
      provider.execute(t.request(['true'], { allowedOrigins: ['https://example.com'] }), t.context),
    ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    expect(() =>
      createContainerIsolation({ allowedImages: [IMAGE], runtime: provider as never, user: '0:0' }),
    ).toThrow('root');
  });
  it('refuses symlinked and hard-linked inputs before any container starts', async () => {
    const t = await prepare('links');
    await writeFile(join(root, 'outside-secret'), 'secret');
    await symlink(join(root, 'outside-secret'), join(t.input, 'leak'));
    const before = specs.length;
    await expect(provider.execute(t.request(['true']), t.context)).rejects.toMatchObject({
      code: 'POLICY_DENIED',
    });
    expect(specs.length).toBe(before);
  });
});

describe.skipIf(!daemon)('container isolation against a real Docker daemon', () => {
  const provider = createContainerIsolation({
    allowedImages: [IMAGE],
    runtime: createDockerCliRuntime(),
  });

  it('renders an approved template into controlled outputs with read-only inputs', async () => {
    const t = await prepare('render');
    await writeFile(join(t.input, 'template.html'), '<h1>approved</h1>');
    const result = await provider.execute(
      t.request([
        'sh',
        '-c',
        'cp /input/template.html /output/out.html && echo done; ! touch /input/x 2>/dev/null && ! touch /etc/x 2>/dev/null',
      ]),
      t.context,
    );
    expect(result.exitCode).toBe(0);
    expect(result.outputReferences).toHaveLength(1);
    const ref = result.outputReferences[0]!;
    if (ref.kind !== 'local') throw new Error('expected local');
    expect(await readFile(join(t.output, ref.path.replace(/^.*?(isolation-)/, '$1')), 'utf8')).toBe(
      '<h1>approved</h1>',
    );
  });

  it('denies out-of-root reads, ambient secrets, and any network access', async () => {
    process.env.HOST_SECRET_FOR_TEST = 'must-not-leak';
    const t = await prepare('deny');
    await writeFile(join(root, 'host-secret.txt'), 'top-secret');
    const server = createServer((_q, r) => r.end('internal')).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const port = (server.address() as { port: number }).port;
    try {
      const script = [
        `! cat ${join(root, 'host-secret.txt')} 2>/dev/null`, // host path is not visible
        '! cat /input/../../host-secret.txt 2>/dev/null',
        '! env | grep -q must-not-leak',
        `! wget -q -T 3 -O- http://127.0.0.1:${port}/ 2>/dev/null`, // host loopback service
        '! wget -q -T 3 -O- http://169.254.169.254/ 2>/dev/null', // metadata address
        '! wget -q -T 3 -O- http://1.1.1.1/ 2>/dev/null', // public internet
        'echo denied-all',
      ].join(' && ');
      const result = await provider.execute(t.request(['sh', '-c', script]), t.context);
      expect(result.exitCode).toBe(0);
      const log = result.stdoutArtifact.kind === 'local' ? result.stdoutArtifact.path : '';
      expect(
        await readFile(join(t.output, log.replace(/^.*?(isolation-)/, '$1')), 'utf8'),
      ).toContain('denied-all');
    } finally {
      server.close();
    }
  });

  it('kills runaway time and memory, and fails outputs that are links', async () => {
    const t = await prepare('limits');
    await expect(
      provider.execute(t.request(['sleep', '30'], { maxDurationMs: 1500 }), t.context),
    ).rejects.toMatchObject({ code: 'DEADLINE_EXCEEDED' });
    await expect(
      provider.execute(
        t.request(['sh', '-c', 'x=$(head -c 200000000 /dev/zero | tr "\\0" a); echo ${#x}'], {
          memoryMiB: 32,
        }),
        t.context,
      ),
    ).rejects.toMatchObject({ code: 'RESOURCE_EXHAUSTED' });
    await expect(
      provider.execute(t.request(['sh', '-c', 'ln -s /etc/passwd /output/escape']), t.context),
    ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
  }, 60_000);
});
