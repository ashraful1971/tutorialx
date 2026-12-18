import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const redisAvailable = spawnSync('redis-server', ['--version']).status === 0;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

/** A real, private redis-server child process that tests can stop and restart (an outage). */
export async function startRedis() {
  const dir = await mkdtemp(join(tmpdir(), 'tutorialx-redis-'));
  const port = await freePort();
  let child: ChildProcess | null = null;
  async function start() {
    child = spawn(
      'redis-server',
      [
        '--port',
        String(port),
        '--bind',
        '127.0.0.1',
        '--save',
        '',
        '--appendonly',
        'no',
        '--dir',
        dir,
      ],
      { stdio: 'ignore' },
    );
    for (let i = 0; i < 100; i++) {
      if (
        spawnSync('redis-cli', ['-p', String(port), 'ping'])
          .stdout?.toString()
          .trim() === 'PONG'
      )
        return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('redis-server did not start');
  }
  async function stop() {
    const process = child;
    child = null;
    if (!process) return;
    if (process.exitCode !== null || process.signalCode !== null) return;
    const exited = new Promise((resolve) => process.once('exit', resolve));
    process.kill('SIGKILL');
    await exited;
  }
  await start();
  const cli = (...args: string[]) =>
    spawnSync('redis-cli', ['-p', String(port), '--raw', ...args]).stdout.toString();
  return {
    url: `redis://127.0.0.1:${port}`,
    port,
    start,
    stop,
    cli,
    /** Every key and value currently held, as text, to assert what a Redis dump would reveal. */
    dump() {
      const keys = cli('--scan').split('\n').filter(Boolean);
      return keys.map((key) => {
        const type = cli('TYPE', key).trim();
        const value =
          type === 'hash'
            ? cli('HGETALL', key)
            : type === 'string'
              ? cli('GET', key)
              : type === 'list'
                ? cli('LRANGE', key, '0', '-1')
                : type === 'zset'
                  ? cli('ZRANGE', key, '0', '-1')
                  : type === 'set'
                    ? cli('SMEMBERS', key)
                    : '';
        return { key, type, value };
      });
    },
    async close() {
      await stop();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
