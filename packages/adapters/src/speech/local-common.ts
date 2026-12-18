import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type ArtifactManifest,
  artifactManifestSchema,
  canonicalJson,
  idSchema,
  type JsonObject,
  type OperationContext,
  type TimedWord,
  timestampSchema,
  type VoiceRequest,
  type VoiceResult,
  voiceResultSchema,
} from '@tutorialx/contracts';
import { waveMetadata } from '../research/media.js';

export const maxLocalAudioBytes = 200 * 1024 * 1024;

export interface ProcessResult {
  stdout: Buffer;
  code: number;
}

/**
 * Runs one bounded child process with an explicit environment. The command is never run through a
 * shell, stdout is capped, and aborting the signal kills the child.
 */
export function runProcess(
  command: string,
  args: readonly string[],
  options: {
    input?: string;
    signal: AbortSignal;
    environment?: Readonly<Record<string, string>>;
    cwd?: string;
    maxStdoutBytes?: number;
    errorPrefix: string;
  },
): Promise<ProcessResult> {
  return new Promise((accept, reject) => {
    options.signal.throwIfAborted();
    const child = spawn(command, [...args], {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      env: {
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        ...(process.env.LANG ? { LANG: process.env.LANG } : {}),
        ...options.environment,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let length = 0;
    let settled = false;
    const limit = options.maxStdoutBytes ?? 10 * 1024 * 1024;
    const finish = (error?: Error, value?: ProcessResult) => {
      if (settled) return;
      settled = true;
      options.signal.removeEventListener('abort', abort);
      if (error) reject(error);
      else accept(value!);
    };
    const abort = () => {
      child.kill('SIGKILL');
      finish(
        options.signal.reason instanceof Error
          ? options.signal.reason
          : new Error(`${options.errorPrefix}_CANCELLED`),
      );
    };
    options.signal.addEventListener('abort', abort, { once: true });
    child.once('error', () => finish(new Error(`${options.errorPrefix}_UNAVAILABLE`)));
    child.stdout.on('data', (chunk: Buffer) => {
      length += chunk.length;
      if (length > limit) {
        child.kill('SIGKILL');
        finish(new Error(`${options.errorPrefix}_OUTPUT_TOO_LARGE`));
      } else chunks.push(chunk);
    });
    child.stderr.resume();
    child.stdin.on('error', () => undefined);
    child.once('close', (code) =>
      finish(undefined, { stdout: Buffer.concat(chunks), code: code ?? -1 }),
    );
    child.stdin.end(options.input ?? '');
  });
}

export function operationSignal(
  context: OperationContext,
  maximumMs: number,
  prefix: string,
): AbortSignal {
  timestampSchema.parse(context.deadlineAt);
  const remaining = Date.parse(context.deadlineAt) - Date.now();
  if (remaining <= 0) throw new Error(`${prefix}_DEADLINE_EXCEEDED`);
  return AbortSignal.any([context.signal, AbortSignal.timeout(Math.min(remaining, maximumMs))]);
}

/** Respell exact whole-word matches. Longer written forms win so overlapping entries stay stable. */
export function applyPronunciations(
  text: string,
  pronunciations: Readonly<Record<string, string>>,
  prefix: string,
): string {
  const entries = Object.entries(pronunciations);
  for (const [written, spoken] of entries)
    if (!written || !spoken || written.length > 200 || spoken.length > 200)
      throw new Error(`${prefix}_PRONUNCIATION_INVALID`);
  if (entries.length === 0) return text;
  const escaped = entries
    .map(([written]) => written)
    .sort((left, right) => right.length - left.length)
    .map((written) => written.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}_])(?:${escaped.join('|')})(?![\\p{L}\\p{N}_])`,
    'gu',
  );
  return text.replace(pattern, (match) => pronunciations[match] ?? match);
}

export function validateVoiceRequest(
  request: VoiceRequest,
  context: OperationContext,
  prefix: string,
): void {
  idSchema.parse(request.sceneId);
  idSchema.parse(context.operationId);
  idSchema.parse(context.jobId);
  idSchema.parse(context.attemptId);
  if (!request.text.trim() || request.text.length > 20_000)
    throw new Error(`${prefix}_TEXT_INVALID`);
  if (!Number.isFinite(request.pace) || request.pace < 0.5 || request.pace > 2)
    throw new Error(`${prefix}_PACE_UNSUPPORTED`);
  if (request.tone !== '') throw new Error(`${prefix}_TONE_UNSUPPORTED`);
}

export interface PcmInfo {
  sampleRate: number;
  channels: number;
  bits: number;
  dataOffset: number;
  dataBytes: number;
}

export function pcmInfo(bytes: Buffer): PcmInfo | null {
  if (bytes.length < 12 || bytes.toString('ascii', 0, 4) !== 'RIFF') return null;
  let offset = 12;
  let sampleRate = 0;
  let channels = 0;
  let bits = 0;
  while (offset + 8 <= bytes.length) {
    const kind = bytes.toString('ascii', offset, offset + 4);
    const length = bytes.readUInt32LE(offset + 4);
    offset += 8;
    if (kind === 'fmt ') {
      channels = bytes.readUInt16LE(offset + 2);
      sampleRate = bytes.readUInt32LE(offset + 4);
      bits = bytes.readUInt16LE(offset + 14);
    }
    if (kind === 'data')
      return {
        sampleRate,
        channels,
        bits,
        dataOffset: offset,
        dataBytes: Math.min(length, bytes.length - offset),
      };
    offset += length + (length % 2);
  }
  return null;
}

/** Locate the audible region of 16-bit PCM so leading/trailing synthesizer silence is not captioned. */
export function audibleRangeUs(
  bytes: Buffer,
  threshold = 400,
): { startUs: number; endUs: number } | null {
  const info = pcmInfo(bytes);
  if (!info || info.bits !== 16 || !info.channels || !info.sampleRate) return null;
  const frameBytes = 2 * info.channels;
  const frames = Math.floor(info.dataBytes / frameBytes);
  const loud = (frame: number) => {
    for (let channel = 0; channel < info.channels; channel++)
      if (
        Math.abs(bytes.readInt16LE(info.dataOffset + frame * frameBytes + channel * 2)) >= threshold
      )
        return true;
    return false;
  };
  let first = 0;
  while (first < frames && !loud(first)) first++;
  if (first === frames) return null;
  let last = frames - 1;
  while (last > first && !loud(last)) last--;
  const us = (frame: number) => Math.round((frame * 1_000_000) / info.sampleRate);
  return { startUs: us(first), endUs: Math.min(us(last + 1), us(frames)) };
}

/** Distribute measured per-word weights over the measured audible range as contiguous half-open ranges. */
export function proportionalWords(
  words: readonly string[],
  weights: readonly number[],
  range: { startUs: number; endUs: number },
): TimedWord[] | null {
  const total = weights.reduce((sum, value) => sum + value, 0);
  const span = range.endUs - range.startUs;
  if (words.length === 0 || words.length !== weights.length || total <= 0 || span < words.length)
    return null;
  const result: TimedWord[] = [];
  let cursor = 0;
  let startUs = range.startUs;
  for (const [index, word] of words.entries()) {
    cursor += weights[index]!;
    const endUs =
      index === words.length - 1
        ? range.endUs
        : Math.max(startUs + 1, Math.round(range.startUs + (span * cursor) / total));
    result.push({ text: word, range: { startUs, endUs } });
    startUs = endUs;
  }
  return result;
}

export async function commitLocalVoice(input: {
  bytes: Buffer;
  words: TimedWord[] | null;
  request: VoiceRequest;
  context: OperationContext;
  workspaceId: string;
  settingsDigest: string;
  provider: { id: string; version: string };
  now: string;
  prefix: string;
}): Promise<VoiceResult> {
  const { bytes, context, request, prefix } = input;
  if (!bytes.length || bytes.length > maxLocalAudioBytes)
    throw new Error(`${prefix}_AUDIO_INVALID`);
  const measured = waveMetadata(bytes);
  if (!measured || measured.kind !== 'audio' || measured.durationUs === null)
    throw new Error(`${prefix}_AUDIO_INVALID`);
  const durationUs = measured.durationUs;
  if (input.words?.some((word) => word.range.endUs > durationUs))
    throw new Error(`${prefix}_TIMING_INVALID`);
  await mkdir(context.outputDirectory, { recursive: true });
  const filename = `${context.operationId}.wav`;
  const destination = join(context.outputDirectory, filename);
  const output = await open(destination, 'wx');
  try {
    await output.writeFile(bytes, { signal: context.signal });
    await output.close();
    const inputDigest = createHash('sha256')
      .update(canonicalJson(JSON.parse(JSON.stringify(request)) as JsonObject))
      .digest('hex');
    const audio: ArtifactManifest = artifactManifestSchema.parse({
      schemaVersion: 1,
      id: context.operationId,
      createdAt: input.now,
      workspaceId: input.workspaceId,
      jobId: context.jobId,
      kind: 'audio',
      mimeType: 'audio/wav',
      storage: { kind: 'local', path: filename },
      digest: createHash('sha256').update(bytes).digest('hex'),
      sizeBytes: bytes.length,
      media: {
        durationUs,
        width: null,
        height: null,
        frameRate: null,
        videoCodec: null,
        audioCodec: measured.codecs[0] ?? 'pcm_s16le',
        sampleRate: measured.sampleRate,
        channels: measured.channels,
      },
      provenance: {
        stageId: `voice_${request.sceneId}`,
        attemptId: context.attemptId,
        inputDigests: [inputDigest],
        provider: input.provider,
        settingsDigest: input.settingsDigest,
        templateDigest: null,
      },
    });
    return voiceResultSchema.parse({
      audio,
      words: input.words,
      providerRequestId: null,
      actualUsdMicros: 0,
    });
  } catch (error) {
    await output.close().catch(() => undefined);
    await unlink(destination).catch(() => undefined);
    throw error;
  }
}
