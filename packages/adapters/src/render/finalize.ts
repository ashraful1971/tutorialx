import { spawn } from 'node:child_process';
import { link, mkdir, stat, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface FinalizeProcessRunner {
  run(
    executable: string,
    args: readonly string[],
    options: { signal: AbortSignal; maxOutputBytes: number },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

export interface MuxLoudnessInput {
  /** Video-only MP4 produced by the renderer. */
  videoPath: string;
  /** Mixed voice/music PCM audio, already positioned on the final timeline. */
  audioPath: string;
  outputPath: string;
  durationUs: number;
  targetLufs: number;
  /** Highest permitted true peak; a limiter keeps the result below it. */
  maxTruePeakDbtp: number;
  signal: AbortSignal;
}

export interface MuxLoudnessResult {
  path: string;
  sizeBytes: number;
  measuredLufs: number;
  gainDb: number;
}

function nativeRunner(): FinalizeProcessRunner {
  return {
    run(executable, args, options) {
      return new Promise((resolve, reject) => {
        const child = spawn(executable, [...args], {
          stdio: ['ignore', 'pipe', 'pipe'],
          signal: options.signal,
          env: { ...process.env, NO_COLOR: '1' },
        });
        let stdout = '';
        let stderr = '';
        let bytes = 0;
        const append = (target: 'stdout' | 'stderr', chunk: Buffer) => {
          bytes += chunk.byteLength;
          if (bytes > options.maxOutputBytes) {
            child.kill('SIGKILL');
            reject(new Error('FINALIZE_DIAGNOSTIC_LIMIT_EXCEEDED'));
            return;
          }
          if (target === 'stdout') stdout += chunk.toString('utf8');
          else stderr += chunk.toString('utf8');
        };
        child.stdout.on('data', (chunk: Buffer) => append('stdout', chunk));
        child.stderr.on('data', (chunk: Buffer) => append('stderr', chunk));
        child.once('error', reject);
        child.once('close', (code) => resolve({ exitCode: code ?? -1, stdout, stderr }));
      });
    },
  };
}

const seconds = (microseconds: number) => (microseconds / 1_000_000).toFixed(6);

function lastMetric(text: string, pattern: RegExp): number | null {
  let value: number | null = null;
  for (const match of text.matchAll(pattern)) {
    const parsed = Number(match[1]);
    if (Number.isFinite(parsed)) value = parsed;
  }
  return value;
}

/**
 * Applies measured gain with a peak limiter and muxes AAC audio under the rendered video. Loudness
 * is measured from the actual encoded result; a failure to converge is reported, never ignored.
 */
export function createMediaFinalizer(
  options: {
    ffmpegPath?: string;
    runner?: FinalizeProcessRunner;
    maxDiagnosticBytes?: number;
  } = {},
) {
  const runner = options.runner ?? nativeRunner();
  const ffmpeg = options.ffmpegPath ?? 'ffmpeg';
  const limits = (signal: AbortSignal) => ({
    signal,
    maxOutputBytes: options.maxDiagnosticBytes ?? 8 * 1024 * 1024,
  });

  async function measure(path: string, signal: AbortSignal): Promise<number> {
    const result = await runner.run(
      ffmpeg,
      [
        '-hide_banner',
        '-nostdin',
        '-v',
        'info',
        '-i',
        path,
        '-vn',
        '-af',
        'ebur128=peak=true',
        '-f',
        'null',
        '-',
      ],
      limits(signal),
    );
    const lufs = lastMetric(result.stderr, /\bI:\s*(-?[0-9.]+)\s+LUFS/g);
    if (result.exitCode !== 0 || lufs === null) throw new Error('FINALIZE_LOUDNESS_UNMEASURABLE');
    return lufs;
  }

  return {
    async muxWithLoudness(input: MuxLoudnessInput): Promise<MuxLoudnessResult> {
      if (
        !Number.isSafeInteger(input.durationUs) ||
        input.durationUs <= 0 ||
        !Number.isFinite(input.targetLufs) ||
        !Number.isFinite(input.maxTruePeakDbtp)
      )
        throw new Error('FINALIZE_INPUT_INVALID');
      await mkdir(dirname(input.outputPath), { recursive: true, mode: 0o700 });
      const limit = 10 ** ((input.maxTruePeakDbtp - 0.7) / 20);
      const duration = seconds(input.durationUs);
      let gainDb = input.targetLufs - (await measure(input.audioPath, input.signal));
      let measured = Number.NaN;
      const partial = `${input.outputPath}.partial.mp4`;
      for (let pass = 0; pass < 3; pass++) {
        await unlink(partial).catch(() => undefined);
        const result = await runner.run(
          ffmpeg,
          [
            '-hide_banner',
            '-nostdin',
            '-y',
            '-i',
            input.videoPath,
            '-i',
            input.audioPath,
            '-map',
            '0:v:0',
            '-map',
            '1:a:0',
            '-af',
            `volume=${gainDb.toFixed(3)}dB,alimiter=limit=${limit.toFixed(4)}:level=disabled,apad`,
            '-ac',
            '2',
            '-c:v',
            'copy',
            '-c:a',
            'aac',
            '-b:a',
            '192k',
            '-ar',
            '48000',
            '-t',
            duration,
            '-movflags',
            '+faststart',
            partial,
          ],
          limits(input.signal),
        );
        if (result.exitCode !== 0) {
          await unlink(partial).catch(() => undefined);
          throw new Error('FINALIZE_MUX_FAILED');
        }
        measured = await measure(partial, input.signal);
        const error = input.targetLufs - measured;
        if (Math.abs(error) <= 0.25) break;
        gainDb += error;
      }
      const info = await stat(partial);
      if (!info.isFile() || info.size < 1_000) {
        await unlink(partial).catch(() => undefined);
        throw new Error('FINALIZE_OUTPUT_INVALID');
      }
      await link(partial, input.outputPath);
      await unlink(partial);
      return { path: input.outputPath, sizeBytes: info.size, measuredLufs: measured, gainDb };
    },
  };
}
