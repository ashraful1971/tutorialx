import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type ChatterboxRunner,
  createChatterboxSpeechProvider,
  createEspeakSpeechProvider,
  createKokoroSpeechProvider,
  type EspeakRunner,
  type KokoroRunner,
} from '@tutorialx/adapters';
import {
  inspectProviderConformance,
  type JsonObject,
  type OperationContext,
  voiceResultSchema,
} from '@tutorialx/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { digest } from '../fixtures/contracts.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** Mono 16-bit PCM: `leadMs` of silence, a tone of `toneMs`, then 50 ms of silence. */
function wav(toneMs: number, leadMs = 100, sampleRate = 16_000): Buffer {
  const samples = Math.round(((leadMs + toneMs + 50) * sampleRate) / 1000);
  const bytes = Buffer.alloc(44 + samples * 2);
  bytes.write('RIFF');
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(samples * 2, 40);
  const start = Math.round((leadMs * sampleRate) / 1000);
  const end = start + Math.round((toneMs * sampleRate) / 1000);
  for (let index = start; index < end; index++)
    bytes.writeInt16LE(Math.round(8_000 * Math.sin(index / 5)), 44 + index * 2);
  return bytes;
}

async function context(): Promise<{ root: string; context: OperationContext }> {
  const root = await mkdtemp(join(tmpdir(), 'tutorialx-local-speech-'));
  roots.push(root);
  return {
    root,
    context: {
      operationId: 'operation_local',
      jobId: 'job_local',
      attemptId: 'attempt_local',
      reservationId: null,
      outputDirectory: join(root, 'output'),
      deadlineAt: '2099-01-01T00:00:00Z',
      signal: new AbortController().signal,
    },
  };
}

const request = {
  sceneId: 'scene_local',
  text: 'TutorialX works well',
  language: 'en-US',
  voiceId: 'en-us',
  pace: 1,
  tone: '',
  pronunciations: { TutorialX: 'Tutorial X' },
};

describe('espeak-ng local provider', () => {
  const config: JsonObject = {
    languages: ['en-US'],
    voices: [{ id: 'en-us', language: 'en-US' }],
    baseWordsPerMinute: 165,
    maxDurationMs: 60_000,
  };
  const spoken: string[] = [];
  const runner: EspeakRunner = {
    version: async () => 'eSpeak NG text-to-speech: fixture',
    hasVoice: async (voice) => voice === 'en-us',
    synthesize: async ({ text, wordsPerMinute }) => {
      spoken.push(`${wordsPerMinute}:${text}`);
      // Duration proportional to character count so measured weights are predictable.
      return wav(text.replace(/\s/g, '').length * 50);
    },
  };
  const provider = () =>
    createEspeakSpeechProvider(config, {
      workspaceId: 'workspace_local',
      settingsDigest: digest,
      runner,
      now: () => '2026-12-01T00:00:00.000Z',
    });

  it('passes common provider conformance with a real zero estimate', async () => {
    const { context: ctx } = await context();
    expect(
      await inspectProviderConformance(provider(), {
        kind: 'voice',
        validConfiguration: config,
        invalidConfiguration: { ...config, unknown: true },
        estimateOperation: 'synthesize',
        estimateInput: { text: 'Hello' },
        context: ctx,
      }),
    ).toEqual([]);
    const instance = provider();
    expect(await instance.readiness()).toEqual({ ready: true, diagnostics: [] });
    expect(await instance.voices(ctx)).toEqual([
      {
        id: 'en-us',
        name: 'espeak-ng en-us',
        language: 'en-US',
        controls: ['pace', 'pronunciations'],
      },
    ]);
    expect(instance.descriptor).toMatchObject({
      pricing: 'free',
      execution: { location: 'local' },
    });
    expect(await instance.estimate('synthesize', { text: 'Hello' }, ctx)).toMatchObject({
      expectedUsdMicros: 0,
      upperBoundUsdMicros: 0,
    });
  });

  it('respells pronunciations, applies pace, and measures contiguous word timing', async () => {
    const { context: ctx } = await context();
    spoken.length = 0;
    const result = voiceResultSchema.parse(
      await provider().synthesize({ ...request, pace: 1.2 }, ctx),
    );
    expect(spoken[0]).toBe('198:Tutorial X works well');
    expect(result.actualUsdMicros).toBe(0);
    expect(result.audio.media?.sampleRate).toBe(16_000);
    const words = result.words!;
    expect(words.map((word) => word.text)).toEqual(['TutorialX', 'works', 'well']);
    expect(words[0]!.range.startUs).toBe(100_000);
    expect(words.at(-1)!.range.endUs).toBeLessThanOrEqual(result.audio.media!.durationUs!);
    for (const [index, word] of words.entries()) {
      expect(word.range.endUs).toBeGreaterThan(word.range.startUs);
      if (index) expect(word.range.startUs).toBe(words[index - 1]!.range.endUs);
    }
    expect(await readFile(join(ctx.outputDirectory, 'operation_local.wav'))).toHaveLength(
      result.audio.sizeBytes,
    );
  });

  it('reports a missing runtime or voice and rejects unsupported requests', async () => {
    const { context: ctx } = await context();
    const missing = createEspeakSpeechProvider(config, {
      workspaceId: 'workspace_local',
      settingsDigest: digest,
      runner: {
        ...runner,
        version: async () => {
          throw new Error('ESPEAK_UNAVAILABLE');
        },
      },
    });
    expect(await missing.readiness()).toMatchObject({
      ready: false,
      diagnostics: [{ code: 'ESPEAK_RUNTIME_UNAVAILABLE' }],
    });
    const noVoice = createEspeakSpeechProvider(config, {
      workspaceId: 'workspace_local',
      settingsDigest: digest,
      runner: { ...runner, hasVoice: async () => false },
    });
    expect(await noVoice.readiness()).toMatchObject({
      diagnostics: [{ code: 'ESPEAK_VOICE_MISSING' }],
    });
    const instance = provider();
    await expect(instance.synthesize({ ...request, tone: 'warm' }, ctx)).rejects.toThrow(
      'TONE_UNSUPPORTED',
    );
    await expect(instance.synthesize({ ...request, language: 'fr-FR' }, ctx)).rejects.toThrow(
      'LANGUAGE_UNSUPPORTED',
    );
    await expect(instance.synthesize({ ...request, voiceId: 'other' }, ctx)).rejects.toThrow(
      'VOICE_UNSUPPORTED',
    );
    await expect(instance.synthesize({ ...request, pace: 5 }, ctx)).rejects.toThrow(
      'PACE_UNSUPPORTED',
    );
    const abort = new AbortController();
    abort.abort(new Error('cancelled espeak fixture'));
    await expect(instance.synthesize(request, { ...ctx, signal: abort.signal })).rejects.toThrow(
      'cancelled',
    );
    await expect(
      instance.synthesize(request, { ...ctx, deadlineAt: '2000-01-01T00:00:00Z' }),
    ).rejects.toThrow('DEADLINE_EXCEEDED');
  });
});

const hasEspeak = spawnSync('espeak-ng', ['--version']).status === 0;
describe.skipIf(!hasEspeak)('real espeak-ng synthesis smoke', () => {
  it('produces measured WAV audio with ordered word timing and no credentials', async () => {
    const { context: ctx } = await context();
    const provider = createEspeakSpeechProvider(
      {
        languages: ['en-US'],
        voices: [{ id: 'en-us', language: 'en-US' }],
        baseWordsPerMinute: 165,
        maxDurationMs: 60_000,
      },
      { workspaceId: 'workspace_local', settingsDigest: digest },
    );
    expect(await provider.readiness()).toEqual({ ready: true, diagnostics: [] });
    const result = await provider.synthesize(
      { ...request, text: 'Welcome to TutorialX. This demo runs entirely offline.' },
      ctx,
    );
    const bytes = await readFile(join(ctx.outputDirectory, 'operation_local.wav'));
    expect(bytes.toString('ascii', 0, 4)).toBe('RIFF');
    expect(result.audio.digest).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(result.audio.media!.durationUs).toBeGreaterThan(1_000_000);
    expect(result.words).toHaveLength(8);
    for (const [index, word] of result.words!.entries()) {
      expect(word.range.endUs).toBeGreaterThan(word.range.startUs);
      if (index)
        expect(word.range.startUs).toBeGreaterThanOrEqual(result.words![index - 1]!.range.endUs);
    }
    expect(result.words!.at(-1)!.range.endUs).toBeLessThanOrEqual(result.audio.media!.durationUs!);
  });
});

describe('kokoro local provider', () => {
  const weights = Buffer.from('fixture weights');
  async function model(files = true) {
    const { root, context: ctx } = await context();
    const modelDir = join(root, 'Kokoro-82M');
    await mkdir(join(modelDir, 'voices'), { recursive: true });
    if (files) {
      await writeFile(join(modelDir, 'kokoro-v1_0.pth'), weights);
      await writeFile(join(modelDir, 'config.json'), '{}');
      for (const voice of ['af_heart', 'bf_emma', 'ef_dora'])
        await writeFile(join(modelDir, 'voices', `${voice}.pt`), 'voice');
    }
    const config: JsonObject = {
      languages: ['en-US', 'en-GB'],
      modelDir,
      weightsSha256: createHash('sha256').update(weights).digest('hex'),
      device: 'cpu',
      maxDurationMs: 120_000,
    };
    return { config, ctx, modelDir };
  }
  const seen: Parameters<KokoroRunner['synthesize']>[0][] = [];
  const runner: KokoroRunner = {
    capabilities: async () => ({
      kokoroVersion: '0.9.4',
      pythonVersion: '3.12.3',
      devices: ['cpu'],
    }),
    synthesize: async (input) => {
      seen.push(input);
      await writeFile(input.outputPath, wav(900, 0, 24_000));
      return {
        tokens: [
          { text: 'Tutorial', startSeconds: 0.0, endSeconds: 0.3 },
          { text: 'X', startSeconds: 0.3, endSeconds: 0.4 },
          { text: 'works', startSeconds: 0.45, endSeconds: 0.7 },
          { text: 'well', startSeconds: 0.7, endSeconds: 0.9 },
        ],
      };
    },
  };
  const build = (config: JsonObject, override: Partial<KokoroRunner> = {}) =>
    createKokoroSpeechProvider(config, {
      workspaceId: 'workspace_local',
      settingsDigest: digest,
      pythonPath: '/runtime/python',
      workerPath: '/runtime/worker.py',
      runner: { ...runner, ...override },
      now: () => '2026-12-01T00:00:00.000Z',
    });

  it('passes conformance, discovers only installed configured-language voices, and is ready', async () => {
    const { config, ctx } = await model();
    const provider = build(config);
    expect(
      await inspectProviderConformance(provider, {
        kind: 'voice',
        validConfiguration: config,
        invalidConfiguration: { ...config, unknown: true },
        estimateOperation: 'synthesize',
        estimateInput: { text: 'Hello' },
        context: ctx,
      }),
    ).toEqual([]);
    expect((await provider.voices(ctx)).map(({ id, language }) => `${id}:${language}`)).toEqual([
      'af_heart:en-US',
      'bf_emma:en-GB',
    ]);
    expect(await provider.readiness()).toEqual({ ready: true, diagnostics: [] });
    expect(provider.descriptor.pricing).toBe('free');
  });

  it('diagnoses missing models, mismatched weights, and an unavailable or wrong runtime without downloading', async () => {
    const empty = await model(false);
    expect(await build(empty.config).readiness()).toMatchObject({
      diagnostics: [{ code: 'KOKORO_MODEL_MISSING' }],
    });
    const { config } = await model();
    expect(await build({ ...config, weightsSha256: 'a'.repeat(64) }).readiness()).toMatchObject({
      diagnostics: [{ code: 'KOKORO_MODEL_DIGEST_MISMATCH' }],
    });
    expect(
      await build(config, {
        capabilities: async () => {
          throw new Error('no python');
        },
      }).readiness(),
    ).toMatchObject({ diagnostics: [{ code: 'KOKORO_RUNTIME_UNAVAILABLE' }] });
    expect(
      await build(config, {
        capabilities: async () => ({
          kokoroVersion: '0.0.1',
          pythonVersion: '3.12',
          devices: ['cpu'],
        }),
      }).readiness(),
    ).toMatchObject({ diagnostics: [{ code: 'KOKORO_RUNTIME_INCOMPATIBLE' }] });
    expect(await build({ ...config, device: 'cuda' }).readiness()).toMatchObject({
      diagnostics: [{ code: 'KOKORO_RUNTIME_INCOMPATIBLE' }],
    });
    expect(() => build({ ...config, modelDir: 'relative/path' })).toThrow('Invalid Kokoro');
  });

  it('synthesizes with native token timing mapped to approved words', async () => {
    const { config, ctx, modelDir } = await model();
    seen.length = 0;
    const result = voiceResultSchema.parse(
      await build(config).synthesize({ ...request, voiceId: 'af_heart', pace: 1.1 }, ctx),
    );
    expect(seen[0]).toMatchObject({
      languageCode: 'a',
      speed: 1.1,
      text: 'Tutorial X works well',
      voicePath: join(modelDir, 'voices', 'af_heart.pt'),
    });
    expect(result.words).toEqual([
      { text: 'TutorialX', range: { startUs: 0, endUs: 400_000 } },
      { text: 'works', range: { startUs: 450_000, endUs: 700_000 } },
      { text: 'well', range: { startUs: 700_000, endUs: 900_000 } },
    ]);
    expect(result.audio.media).toMatchObject({ sampleRate: 24_000, channels: 1 });
  });

  it('reports null word timing instead of inventing it when tokens do not match', async () => {
    const { config, ctx } = await model();
    const result = await build(config, {
      synthesize: async (input) => {
        await writeFile(input.outputPath, wav(900, 0, 24_000));
        return { tokens: null };
      },
    }).synthesize({ ...request, voiceId: 'af_heart' }, ctx);
    expect(result.words).toBeNull();
    await expect(
      build(config).synthesize({ ...request, voiceId: 'ef_dora', language: 'es' }, ctx),
    ).rejects.toThrow('LANGUAGE_UNSUPPORTED');
    await expect(build(config).synthesize({ ...request, voiceId: 'bf_emma' }, ctx)).rejects.toThrow(
      'VOICE_UNSUPPORTED',
    );
  });
});

describe('chatterbox local provider', () => {
  const weights = Buffer.from('fixture weights');
  async function model(files = true) {
    const { root, context: ctx } = await context();
    const modelDir = join(root, 'chatterbox');
    await mkdir(modelDir, { recursive: true });
    if (files)
      for (const file of [
        've.safetensors',
        't3_cfg.safetensors',
        's3gen.safetensors',
        'tokenizer.json',
        'conds.pt',
      ])
        await writeFile(join(modelDir, file), file === 't3_cfg.safetensors' ? weights : file);
    const config: JsonObject = {
      languages: ['en-US'],
      modelDir,
      weightsSha256: createHash('sha256').update(weights).digest('hex'),
      device: 'cpu',
      exaggeration: 0.6,
      cfgWeight: 0.4,
      maxDurationMs: 120_000,
    };
    return { config, ctx };
  }
  const seen: Parameters<ChatterboxRunner['synthesize']>[0][] = [];
  const runner: ChatterboxRunner = {
    capabilities: async () => ({
      chatterboxVersion: '0.1.7',
      pythonVersion: '3.12.3',
      devices: ['cpu'],
    }),
    synthesize: async (input) => {
      seen.push(input);
      await writeFile(input.outputPath, wav(900, 0, 24_000));
    },
  };
  const build = (config: JsonObject, override: Partial<ChatterboxRunner> = {}) =>
    createChatterboxSpeechProvider(config, {
      workspaceId: 'workspace_local',
      settingsDigest: digest,
      pythonPath: '/runtime/python',
      workerPath: '/runtime/worker.py',
      runner: { ...runner, ...override },
      now: () => '2026-12-01T00:00:00.000Z',
    });

  it('passes conformance, lists its one built-in voice, and is ready', async () => {
    const { config, ctx } = await model();
    const provider = build(config);
    expect(
      await inspectProviderConformance(provider, {
        kind: 'voice',
        validConfiguration: config,
        invalidConfiguration: { ...config, unknown: true },
        estimateOperation: 'synthesize',
        estimateInput: { text: 'Hello' },
        context: ctx,
      }),
    ).toEqual([]);
    expect((await provider.voices(ctx)).map(({ id, language }) => `${id}:${language}`)).toEqual([
      'default:en-US',
    ]);
    expect(await provider.readiness()).toEqual({ ready: true, diagnostics: [] });
    expect(provider.descriptor.pricing).toBe('free');
  });

  it('rejects out-of-range expression settings and non-English languages', async () => {
    const { config } = await model();
    expect(() => build({ ...config, exaggeration: 3 })).toThrow('Invalid Chatterbox');
    expect(() => build({ ...config, cfgWeight: -0.1 })).toThrow('Invalid Chatterbox');
    expect(() => build({ ...config, languages: ['fr-FR'] })).toThrow('Invalid Chatterbox');
    expect(() => build({ ...config, modelDir: 'relative/path' })).toThrow('Invalid Chatterbox');
  });

  it('diagnoses missing models, mismatched weights, and an unavailable or wrong runtime without downloading', async () => {
    const empty = await model(false);
    expect(await build(empty.config).readiness()).toMatchObject({
      diagnostics: [{ code: 'CHATTERBOX_MODEL_MISSING' }],
    });
    const { config } = await model();
    expect(await build({ ...config, weightsSha256: 'a'.repeat(64) }).readiness()).toMatchObject({
      diagnostics: [{ code: 'CHATTERBOX_MODEL_DIGEST_MISMATCH' }],
    });
    expect(
      await build(config, {
        capabilities: async () => {
          throw new Error('no python');
        },
      }).readiness(),
    ).toMatchObject({ diagnostics: [{ code: 'CHATTERBOX_RUNTIME_UNAVAILABLE' }] });
    expect(
      await build(config, {
        capabilities: async () => ({
          chatterboxVersion: '0.0.1',
          pythonVersion: '3.12',
          devices: ['cpu'],
        }),
      }).readiness(),
    ).toMatchObject({ diagnostics: [{ code: 'CHATTERBOX_RUNTIME_INCOMPATIBLE' }] });
    expect(await build({ ...config, device: 'cuda' }).readiness()).toMatchObject({
      diagnostics: [{ code: 'CHATTERBOX_RUNTIME_INCOMPATIBLE' }],
    });
  });

  it('synthesizes respelled text with configured expression, a stable seed, and no invented word timing', async () => {
    const { config, ctx } = await model();
    seen.length = 0;
    const result = voiceResultSchema.parse(
      await build(config).synthesize({ ...request, voiceId: 'default' }, ctx),
    );
    expect(seen[0]).toMatchObject({
      text: 'Tutorial X works well',
      exaggeration: 0.6,
      cfgWeight: 0.4,
      device: 'cpu',
    });
    await build(config).synthesize(
      { ...request, voiceId: 'default' },
      {
        ...ctx,
        operationId: 'operation_again',
      },
    );
    expect(seen[1]!.seed).toBe(seen[0]!.seed);
    expect(result.words).toBeNull();
    expect(result.actualUsdMicros).toBe(0);
    expect(result.audio.media).toMatchObject({ sampleRate: 24_000, channels: 1 });
  });

  it('clones the configured voice sample and refuses a missing, changed, or malformed one', async () => {
    const { config, ctx } = await model();
    const path = join(String(config.modelDir), 'me.wav');
    await writeFile(path, wav(6_000));
    const sha256 = createHash('sha256').update(wav(6_000)).digest('hex');
    const cloned = { ...config, voiceSample: { path, sha256 } };
    const provider = build(cloned);
    expect(await provider.readiness()).toEqual({ ready: true, diagnostics: [] });
    expect((await provider.voices(ctx)).map(({ id }) => id)).toEqual(['cloned']);
    seen.length = 0;
    await provider.synthesize({ ...request, voiceId: 'cloned' }, ctx);
    expect(seen[0]!.voiceSample).toBe(path);
    expect(seen[0]!.accentBlend).toBe(0);
    await build({ ...cloned, accentBlend: 0.35 }).synthesize(
      { ...request, voiceId: 'cloned' },
      { ...ctx, operationId: 'operation_blend' },
    );
    expect(seen[1]!.accentBlend).toBe(0.35);
    await expect(provider.synthesize({ ...request, voiceId: 'default' }, ctx)).rejects.toThrow(
      'VOICE_UNSUPPORTED',
    );
    await writeFile(path, wav(7_000));
    expect(await provider.readiness()).toMatchObject({
      diagnostics: [{ code: 'CHATTERBOX_VOICE_SAMPLE_CHANGED' }],
    });
    await rm(path);
    expect(await provider.readiness()).toMatchObject({
      diagnostics: [{ code: 'CHATTERBOX_VOICE_SAMPLE_MISSING' }],
    });
    expect(() => build({ ...config, voiceSample: { path: 'me.wav', sha256 } })).toThrow(
      'Invalid Chatterbox',
    );
    expect(() => build({ ...config, voiceSample: { path } })).toThrow('Invalid Chatterbox');
    // An accent blend only means something for a cloned voice.
    expect(() => build({ ...config, accentBlend: 0.35 })).toThrow('Invalid Chatterbox');
    expect(() => build({ ...cloned, accentBlend: 2 })).toThrow('Invalid Chatterbox');
  });

  it('refuses controls it cannot honor instead of ignoring them', async () => {
    const { config, ctx } = await model();
    const provider = build(config);
    const base = { ...request, voiceId: 'default' };
    await expect(provider.synthesize({ ...base, pace: 1.2 }, ctx)).rejects.toThrow(
      'PACE_UNSUPPORTED',
    );
    await expect(provider.synthesize({ ...base, tone: 'cheerful' }, ctx)).rejects.toThrow(
      'TONE_UNSUPPORTED',
    );
    await expect(provider.synthesize({ ...base, language: 'es' }, ctx)).rejects.toThrow(
      'LANGUAGE_UNSUPPORTED',
    );
    await expect(provider.synthesize({ ...base, voiceId: 'af_heart' }, ctx)).rejects.toThrow(
      'VOICE_UNSUPPORTED',
    );
  });
});
