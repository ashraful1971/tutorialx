import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type JsonObject,
  languageSchema,
  type OperationContext,
  type ProviderDescriptor,
  type ProviderReadiness,
  type Voice,
  type VoiceProvider,
  type VoiceRequest,
} from '@tutorialx/contracts';
import {
  applyPronunciations,
  audibleRangeUs,
  commitLocalVoice,
  operationSignal,
  proportionalWords,
  runProcess,
  validateVoiceRequest,
} from './local-common.js';

export const ESPEAK_PROVIDER_ID = 'espeak-ng';
export const ESPEAK_PROVIDER_VERSION = '1.0.0';

/** Replaceable command boundary so tests do not need the real executable. */
export interface EspeakRunner {
  /** Returns the version banner or throws when the executable is unavailable. */
  version(signal: AbortSignal): Promise<string>;
  /** True when espeak-ng accepts the voice identifier. */
  hasVoice(voice: string, signal: AbortSignal): Promise<boolean>;
  /** Writes a mono PCM WAV for the text and returns its bytes. */
  synthesize(
    input: { voice: string; text: string; wordsPerMinute: number },
    signal: AbortSignal,
  ): Promise<Buffer>;
}

export interface EspeakOptions {
  workspaceId: string;
  settingsDigest: string;
  /** Executable name or absolute path. Defaults to `espeak-ng` on PATH. */
  command?: string;
  runner?: EspeakRunner;
  now?(): string;
}

interface EspeakConfiguration {
  languages: string[];
  voices: { id: string; language: string }[];
  baseWordsPerMinute: number;
  maxDurationMs: number;
}

const prefix = 'ESPEAK';

function configuration(value: JsonObject): EspeakConfiguration | null {
  const { languages, voices } = value;
  if (
    Object.keys(value).some(
      (key) => !['languages', 'voices', 'baseWordsPerMinute', 'maxDurationMs'].includes(key),
    ) ||
    !Array.isArray(languages) ||
    languages.length === 0 ||
    languages.length > 100 ||
    !languages.every((entry) => languageSchema.safeParse(entry).success) ||
    !Array.isArray(voices) ||
    voices.length === 0 ||
    voices.length > 200 ||
    !voices.every(
      (entry) =>
        entry !== null &&
        typeof entry === 'object' &&
        !Array.isArray(entry) &&
        Object.keys(entry).every((key) => key === 'id' || key === 'language') &&
        typeof entry.id === 'string' &&
        /^[a-z0-9][a-z0-9_+-]{0,63}$/i.test(entry.id) &&
        typeof entry.language === 'string' &&
        languageSchema.safeParse(entry.language).success &&
        languages.includes(entry.language),
    ) ||
    !Number.isSafeInteger(value.baseWordsPerMinute) ||
    Number(value.baseWordsPerMinute) < 80 ||
    Number(value.baseWordsPerMinute) > 300 ||
    !Number.isSafeInteger(value.maxDurationMs) ||
    Number(value.maxDurationMs) < 1_000 ||
    Number(value.maxDurationMs) > 3_600_000
  )
    return null;
  return {
    languages: [...new Set(languages as string[])],
    voices: (voices as { id: string; language: string }[]).map(({ id, language }) => ({
      id,
      language,
    })),
    baseWordsPerMinute: Number(value.baseWordsPerMinute),
    maxDurationMs: Number(value.maxDurationMs),
  };
}

function descriptor(config: EspeakConfiguration): ProviderDescriptor & { kind: 'voice' } {
  return {
    id: ESPEAK_PROVIDER_ID,
    kind: 'voice',
    version: ESPEAK_PROVIDER_VERSION,
    contractVersion: 1,
    configurationSchema: {
      type: 'object',
      properties: {
        languages: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 100 },
        voices: {
          type: 'array',
          minItems: 1,
          maxItems: 200,
          items: {
            type: 'object',
            properties: { id: { type: 'string' }, language: { type: 'string' } },
            required: ['id', 'language'],
            additionalProperties: false,
          },
        },
        baseWordsPerMinute: { type: 'integer', minimum: 80, maximum: 300 },
        maxDurationMs: { type: 'integer', minimum: 1000, maximum: 3_600_000 },
      },
      required: ['languages', 'voices', 'baseWordsPerMinute', 'maxDurationMs'],
      additionalProperties: false,
    },
    capabilities: {
      languages: config.languages,
      // Word ranges are measured from the generated audio, not provider-native marks.
      features: ['pace', 'pronunciation:respell', 'timing:word', 'timing:measured-proportional'],
      formats: ['audio/wav'],
      modalities: ['audio'],
    },
    runtime: {
      platforms: ['darwin', 'linux', 'win32'],
      dependencies: [{ id: 'espeak-ng', versionRange: '>=1.50', optional: false }],
      memoryMiB: 128,
      gpu: false,
    },
    execution: {
      location: 'local',
      maxDurationMs: config.maxDurationMs,
      cancellation: 'best-effort',
      sideEffect: 'pure',
      idempotency: 'supported',
      permissions: ['subprocess', 'write-work'],
    },
    pricing: 'free',
  };
}

export function createEspeakRunner(command = 'espeak-ng'): EspeakRunner {
  return {
    async version(signal) {
      const result = await runProcess(command, ['--version'], { signal, errorPrefix: prefix });
      const banner = result.stdout.toString('utf8');
      if (result.code !== 0 || !/eSpeak NG/i.test(banner)) throw new Error(`${prefix}_UNAVAILABLE`);
      return banner.trim().slice(0, 500);
    },
    async hasVoice(voice, signal) {
      const result = await runProcess(command, ['-q', '-v', voice, 'a'], {
        signal,
        errorPrefix: prefix,
      });
      return result.code === 0;
    },
    async synthesize(input, signal) {
      const directory = await mkdtemp(join(tmpdir(), 'tutorialx-espeak-'));
      try {
        const target = join(directory, 'speech.wav');
        const result = await runProcess(
          command,
          ['-v', input.voice, '-s', String(input.wordsPerMinute), '-w', target, '--stdin'],
          { input: input.text, signal, errorPrefix: prefix },
        );
        if (result.code !== 0) throw new Error(`${prefix}_FAILED`);
        return await readFile(target);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  };
}

/**
 * Dependency-light local voice provider backed by the espeak-ng executable. It is intelligible but
 * robotic; its purpose is a zero-credential, zero-download fallback so an end-to-end render can run.
 * Word timing is measured: each word is rendered alone and the measured durations are scaled across
 * the audible region of the full segment.
 */
export function createEspeakSpeechProvider(
  configValue: JsonObject,
  options: EspeakOptions,
): VoiceProvider {
  const config = configuration(configValue);
  if (!config) throw new Error('Invalid espeak-ng configuration.');
  const runner = options.runner ?? createEspeakRunner(options.command);
  const now = options.now ?? (() => new Date().toISOString());
  const voiceFor = (id: string, language: string) =>
    config.voices.find((voice) => voice.id === id && voice.language === language);
  const validateConfiguration = (candidate: JsonObject): ProviderReadiness => {
    const valid = configuration(candidate) !== null;
    return {
      ready: valid,
      diagnostics: valid
        ? []
        : [
            {
              code: 'ESPEAK_CONFIG_INVALID',
              message: 'espeak-ng configuration is malformed or contains unknown fields.',
              classification: 'permanent',
              retryable: false,
            },
          ],
    };
  };
  const unavailable = (code: string, message: string): ProviderReadiness => ({
    ready: false,
    diagnostics: [{ code, message, classification: 'permanent', retryable: false }],
  });
  return {
    descriptor: descriptor(config),
    validateConfiguration,
    readiness: async () => {
      const signal = AbortSignal.timeout(10_000);
      try {
        await runner.version(signal);
      } catch {
        return unavailable(
          'ESPEAK_RUNTIME_UNAVAILABLE',
          'Install espeak-ng (for example `apt-get install espeak-ng` or `brew install espeak-ng`) and ensure it is on PATH.',
        );
      }
      for (const voice of config.voices)
        if (!(await runner.hasVoice(voice.id, signal).catch(() => false)))
          return unavailable(
            'ESPEAK_VOICE_MISSING',
            `espeak-ng does not provide the configured voice ${voice.id}.`,
          );
      return { ready: true, diagnostics: [] };
    },
    voices: async (context: OperationContext): Promise<Voice[]> => {
      operationSignal(context, config.maxDurationMs, prefix).throwIfAborted();
      return config.voices.map((voice) => ({
        id: voice.id,
        name: `espeak-ng ${voice.id}`,
        language: voice.language,
        controls: ['pace', 'pronunciations'],
      }));
    },
    estimate: async (_operation, _input, context) => {
      operationSignal(context, config.maxDurationMs, prefix).throwIfAborted();
      return {
        expectedUsdMicros: 0,
        upperBoundUsdMicros: 0,
        validUntil: null,
        uncertainty: [],
      };
    },
    synthesize: async (request: VoiceRequest, context: OperationContext) => {
      validateVoiceRequest(request, context, prefix);
      if (!config.languages.includes(request.language))
        throw new Error(`${prefix}_LANGUAGE_UNSUPPORTED`);
      const voice = voiceFor(request.voiceId, request.language);
      if (!voice) throw new Error(`${prefix}_VOICE_UNSUPPORTED`);
      const signal = operationSignal(context, config.maxDurationMs, prefix);
      const spoken = applyPronunciations(request.text, request.pronunciations, prefix);
      const wordsPerMinute = Math.round(config.baseWordsPerMinute * request.pace);
      const bytes = await runner.synthesize(
        { voice: voice.id, text: spoken, wordsPerMinute },
        signal,
      );
      const written = request.text.match(/\S+/gu) ?? [];
      const spokenWords = written.map((word) =>
        applyPronunciations(word, request.pronunciations, prefix),
      );
      const consistent =
        spokenWords.join(' ').split(/\s+/u).join(' ') ===
        spoken.split(/\s+/u).filter(Boolean).join(' ');
      let words = null;
      const range = audibleRangeUs(bytes);
      if (range && consistent && written.length > 0 && written.length <= 2_000) {
        const weights: number[] = [];
        for (const word of spokenWords) {
          signal.throwIfAborted();
          const single = audibleRangeUs(
            await runner.synthesize({ voice: voice.id, text: word, wordsPerMinute }, signal),
          );
          weights.push(single ? single.endUs - single.startUs : 0);
        }
        // A word with no audible duration (for example bare punctuation) gets a minimal weight.
        const floor = Math.max(1, Math.min(...weights.filter((weight) => weight > 0), 10_000) / 4);
        words = proportionalWords(
          written,
          weights.map((weight) => (weight > 0 ? weight : floor)),
          range,
        );
      }
      return commitLocalVoice({
        bytes,
        words,
        request,
        context,
        workspaceId: options.workspaceId,
        settingsDigest: options.settingsDigest,
        provider: { id: ESPEAK_PROVIDER_ID, version: ESPEAK_PROVIDER_VERSION },
        now: now(),
        prefix,
      });
    },
  };
}
