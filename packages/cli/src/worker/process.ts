import { spawn } from 'node:child_process';

export interface ProcessOutcome {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Run one bounded child process with an argument array (never a shell). Aborting the signal kills
 * the child so cancellation and lease loss stop external media work promptly.
 */
export function runProcess(
  executable: string,
  args: readonly string[],
  options: { cwd?: string; signal: AbortSignal; maxOutputBytes?: number; env?: NodeJS.ProcessEnv },
): Promise<ProcessOutcome> {
  return new Promise((resolve, reject) => {
    if (options.signal.aborted) {
      reject(options.signal.reason ?? new Error('ABORTED'));
      return;
    }
    const limit = options.maxOutputBytes ?? 8 * 1024 * 1024;
    const child = spawn(executable, [...args], {
      cwd: options.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Own process group: cancellation must reach npx's grandchildren (node, browsers).
      // Windows has no process groups; there the whole tree is ended by taskkill instead.
      detached: process.platform !== 'win32',
      windowsHide: true,
      env: { ...process.env, NO_COLOR: '1', ...options.env },
    });
    let stdout = '';
    let stderr = '';
    const append = (current: string, chunk: Buffer) =>
      current.length >= limit ? current : `${current}${chunk.toString('utf8')}`.slice(0, limit);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout = append(stdout, chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = append(stderr, chunk);
    });
    const signalGroup = (name: NodeJS.Signals) => {
      if (process.platform === 'win32') {
        if (child.pid && child.exitCode === null)
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
          }).once('error', () => child.kill());
        return;
      }
      try {
        if (child.pid) process.kill(-child.pid, name);
      } catch {
        child.kill(name);
      }
    };
    const abort = () => {
      signalGroup('SIGTERM');
      setTimeout(() => signalGroup('SIGKILL'), 3000).unref();
    };
    options.signal.addEventListener('abort', abort, { once: true });
    child.once('error', (error) => {
      options.signal.removeEventListener('abort', abort);
      reject(error);
    });
    child.once('close', (code) => {
      options.signal.removeEventListener('abort', abort);
      if (options.signal.aborted) reject(options.signal.reason ?? new Error('ABORTED'));
      else resolve({ exitCode: code ?? -1, stdout, stderr });
    });
  });
}
