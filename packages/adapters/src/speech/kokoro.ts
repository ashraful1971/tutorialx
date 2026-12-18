import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import {
  type JsonObject,
  languageSchema,
  type OperationContext,
  type ProviderDescriptor,
  type ProviderReadiness,
  type TimedWord,
  type Voice,
  type VoiceProvider,
  type VoiceRequest,
} from '@tutorialx/contracts';
import { waveMetadata } from '../research/media.js';
import {
  applyPronunciations,
  commitLocalVoice,
  operationSignal,
  runProcess,
  validateVoiceRequest,
} from './local-common.js';

export const KOKORO_PROVIDER_ID = 'kokoro';
export const KOKORO_PROVIDER_VERSION = '1.0.0';
/** Kokoro package version frozen in runtimes/speech/kokoro/uv.lock. */
export const KOKORO_PACKAGE_VERSION = '0.9.4';
/** Files the explicit, user-supplied model directory must contain. */
export const KOKORO_WEIGHTS_FILE = 'kokoro-v1_0.pth';
export const KOKORO_CONFIG_FILE = 'config.json';

export interface KokoroCapabilities {
  kokoroVersion: string;
  pythonVersion: string;
  devices: readonly ('cpu' | 'cuda')[];
}

export interface KokoroToken {
  text: string;
  startSeconds: number | null;
  endSeconds: number | null;
}

export interface KokoroRunner {
  capabilities(signal: AbortSignal): Promise<KokoroCapabilities>;
  synthesize(
    input: {
      modelDir: string;
      voicePath: string;
      languageCode: string;
      text: string;
      speed: number;
      device: 'cpu' | 'cuda';
      outputPath: string;
    },
    signal: AbortSignal,
  ): Promise<{ tokens: readonly KokoroToken[] | null }>;
}

export interface KokoroOptions {
  workspaceId: string;
  settingsDigest: string;
  /** Python interpreter inside the locked Kokoro virtual environment. */
  pythonPath: string;
  /** Absolute path of runtimes/speech/kokoro/worker.py. */
  workerPath: string;
  runner?: KokoroRunner;
  now?(): string;
}

interface KokoroConfiguration {
  languages: string[];
  modelDir: string;
  weightsSha256: string | null;
  device: 'cpu' | 'cuda';
  maxDurationMs: number;
}

const prefix = 'KOKORO';
/** The first letter of a Kokoro voice id selects its language. */
const voiceLanguages: Record<string, { language: string; code: string }> = {
  a: { language: 'en-US', code: 'a' },
  b: { language: 'en-GB', code: 'b' },
  e: { language: 'es', code: 'e' },
  f: { language: 'fr-FR', code: 'f' },
  h: { language: 'hi-IN', code: 'h' },
  i: { language: 'it-IT', code: 'i' },
  j: { language: 'ja-JP', code: 'j' },
  p: { language: 'pt-BR', code: 'p' },
  z: { language: 'zh-CN', code: 'z' },
};

function configuration(value: JsonObject): KokoroConfiguration | null {
  const languages = value.languages;
  if (
    Object.keys(value).some(
      (key) => !['languages', 'modelDir', 'weightsSha256', 'device', 'maxDurationMs'].includes(key),
    ) ||
    !Array.isArray(languages) ||
    languages.length === 0 ||
    languages.length > 20 ||
    !languages.every(
      (language) =>
        languageSchema.safeParse(language).success &&
        Object.values(voiceLanguages).some((entry) => entry.language === language),
    ) ||
    typeof value.modelDir !== 'string' ||
    !isAbsolute(value.modelDir) ||
    value.modelDir.length > 1_000 ||
    !(
      value.weightsSha256 === null ||
      (typeof value.weightsSha256 === 'string' && /^[a-f0-9]{64}$/.test(value.weightsSha256))
    ) ||
    !['cpu', 'cuda'].includes(String(value.device)) ||
    !Number.isSafeInteger(value.maxDurationMs) ||
    Number(value.maxDurationMs) < 1_000 ||
    Number(value.maxDurationMs) > 3_600_000
  )
    return null;
  return {
    languages: [...new Set(languages as string[])],
    modelDir: value.modelDir,
    weightsSha256: value.weightsSha256 as string | null,
    device: value.device as 'cpu' | 'cuda',
    maxDurationMs: Number(value.maxDurationMs),
  };
}

function descriptor(config: KokoroConfiguration): ProviderDescriptor & { kind: 'voice' } {
  return {
    id: KOKORO_PROVIDER_ID,
    kind: 'voice',
    version: KOKORO_PROVIDER_VERSION,
    contractVersion: 1,
    configurationSchema: {
      type: 'object',
      properties: {
        languages: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 20 },
        modelDir: { type: 'string', description: 'Absolute path of the local Kokoro-82M files.' },
        weightsSha256: { type: ['string', 'null'], pattern: '^[a-f0-9]{64}$' },
        device: { enum: ['cpu', 'cuda'] },
        maxDurationMs: { type: 'integer', minimum: 1000, maximum: 3_600_000 },
      },
      required: ['languages', 'modelDir', 'weightsSha256', 'device', 'maxDurationMs'],
      additionalProperties: false,
    },
    capabilities: {
      languages: config.languages,
      features: ['pace', 'pronunciation:respell', 'timing:word', 'timing:native-tokens'],
      formats: ['audio/wav'],
      modalities: ['audio'],
    },
    runtime: {
      platforms: ['darwin', 'linux', 'win32'],
      dependencies: [
        // The locked kokoro package and model files are verified by readiness(), not PATH probing.
        { id: 'python', versionRange: '>=3.10 <3.13', optional: false },
      ],
      memoryMiB: 2048,
      gpu: config.device === 'cuda',
    },
    execution: {
      location: 'local',
      maxDurationMs: config.maxDurationMs,
      cancellation: 'best-effort',
      sideEffect: 'pure',
      idempotency: 'supported',
      permissions: ['read-assets', 'subprocess', 'write-work'],
    },
    pricing: 'free',
  };
}

function subprocessRunner(options: KokoroOptions): KokoroRunner {
  // Model/network lookups are disabled so a missing file fails instead of downloading anything.
  const environment = {
    HF_HUB_OFFLINE: '1',
    TRANSFORMERS_OFFLINE: '1',
    HF_HUB_DISABLE_TELEMETRY: '1',
    PYTHONDONTWRITEBYTECODE: '1',
  };
  const invoke = async (command: string, input: JsonObject, signal: AbortSignal) => {
    const result = await runProcess(options.pythonPath, ['-I', options.workerPath, command], {
      input: JSON.stringify(input),
      signal,
      environment,
      cwd: dirname(options.workerPath),
      errorPrefix: prefix,
    });
    if (result.code !== 0) throw new Error(`${prefix}_WORKER_EXIT_${result.code}`);
    try {
      return JSON.parse(result.stdout.toString('utf8')) as unknown;
    } catch {
      throw new Error(`${prefix}_OUTPUT_INVALID`);
    }
  };
  return {
    capabilities: async (signal) =>
      (await invoke('capabilities', {}, signal)) as KokoroCapabilities,
    synthesize: async (input, signal) =>
      (await invoke('synthesize', input as unknown as JsonObject, signal)) as {
        tokens: KokoroToken[] | null;
      },
  };
}

async function sha256(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** Inspect the explicit model directory without loading Python or the network. */
export async function inspectKokoroModel(
  config: Pick<KokoroConfiguration, 'modelDir' | 'weightsSha256'>,
): Promise<{ voices: string[]; diagnostics: ProviderReadiness['diagnostics'] }> {
  const missing = (code: string, message: string) => ({
    voices: [] as string[],
    diagnostics: [{ code, message, classification: 'permanent' as const, retryable: false }],
  });
  for (const file of [KOKORO_WEIGHTS_FILE, KOKORO_CONFIG_FILE]) {
    const found = await stat(join(config.modelDir, file)).catch(() => null);
    if (!found?.isFile())
      return missing(
        'KOKORO_MODEL_MISSING',
        `Expected ${file} in the configured Kokoro model directory. TutorialX never downloads models; see docs/local-speech.md.`,
      );
  }
  if (
    config.weightsSha256 &&
    (await sha256(join(config.modelDir, KOKORO_WEIGHTS_FILE))) !== config.weightsSha256
  )
    return missing(
      'KOKORO_MODEL_DIGEST_MISMATCH',
      'The Kokoro weights do not match the configured SHA-256 digest.',
    );
  const entries = await readdir(join(config.modelDir, 'voices')).catch(() => []);
  const voices = entries
    .filter((entry) => /^[a-z]{2}_[a-z0-9]+\.pt$/.test(entry))
    .map((entry) => entry.slice(0, -3))
    .sort();
  if (voices.length === 0)
    return missing(
      'KOKORO_VOICES_MISSING',
      'No voices/*.pt files were found in the model directory.',
    );
  return { voices, diagnostics: [] };
}

function groupTokens(
  written: readonly string[],
  spoken: readonly string[],
  tokens: readonly KokoroToken[] | null,
  durationUs: number,
): TimedWord[] | null {
  if (!tokens || written.length !== spoken.length || written.length === 0) return null;
  const normal = (value: string) => value.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const usable = tokens.filter((token) => normal(token.text).length > 0);
  const words: TimedWord[] = [];
  let index = 0;
  let previousEndUs = 0;
  for (const [position, word] of spoken.entries()) {
    const target = normal(word);
    if (!target) return null;
    let collected = '';
    let first: KokoroToken | undefined;
    let last: KokoroToken | undefined;
    while (collected.length < target.length && index < usable.length) {
      const token = usable[index++]!;
      first ??= token;
      last = token;
      collected += normal(token.text);
    }
    if (
      collected !== target ||
      !first ||
      !last ||
      first.startSeconds === null ||
      last.endSeconds === null
    )
      return null;
    const startUs = Math.max(previousEndUs, Math.round(first.startSeconds * 1_000_000));
    const endUs = Math.min(durationUs, Math.round(last.endSeconds * 1_000_000));
    if (!Number.isFinite(startUs) || !Number.isFinite(endUs) || endUs <= startUs) return null;
    words.push({ text: written[position]!, range: { startUs, endUs } });
    previousEndUs = endUs;
  }
  return words;
}

export function createKokoroSpeechProvider(
  configValue: JsonObject,
  options: KokoroOptions,
): VoiceProvider {
  const config = configuration(configValue);
  if (!config) throw new Error('Invalid Kokoro configuration.');
  if (!isAbsolute(options.workerPath) || !isAbsolute(options.pythonPath))
    throw new Error('Kokoro runtime paths must be absolute.');
  const runner = options.runner ?? subprocessRunner(options);
  const now = options.now ?? (() => new Date().toISOString());
  const validateConfiguration = (candidate: JsonObject): ProviderReadiness => {
    const valid = configuration(candidate) !== null;
    return {
      ready: valid,
      diagnostics: valid
        ? []
        : [
            {
              code: 'KOKORO_CONFIG_INVALID',
              message: 'Kokoro configuration is malformed or contains unknown fields.',
              classification: 'permanent',
              retryable: false,
            },
          ],
    };
  };
  const discover = async (): Promise<Voice[]> => {
    const model = await inspectKokoroModel({ ...config, weightsSha256: null });
    return model.voices.flatMap((id) => {
      const mapped = voiceLanguages[id[0]!];
      return mapped && config.languages.includes(mapped.language)
        ? [
            {
              id,
              name: `Kokoro ${id}`,
              language: mapped.language,
              controls: ['pace', 'pronunciations'],
            },
          ]
        : [];
    });
  };
  return {
    descriptor: descriptor(config),
    validateConfiguration,
    readiness: async () => {
      const model = await inspectKokoroModel(config);
      if (model.diagnostics.length) return { ready: false, diagnostics: model.diagnostics };
      try {
        const capabilities = await runner.capabilities(AbortSignal.timeout(60_000));
        if (
          capabilities.kokoroVersion !== KOKORO_PACKAGE_VERSION ||
          !Array.isArray(capabilities.devices) ||
          !capabilities.devices.includes(config.device)
        )
          return {
            ready: false,
            diagnostics: [
              {
                code: 'KOKORO_RUNTIME_INCOMPATIBLE',
                message: `Expected kokoro ${KOKORO_PACKAGE_VERSION} with ${config.device} support.`,
                classification: 'permanent',
                retryable: false,
              },
            ],
          };
      } catch {
        return {
          ready: false,
          diagnostics: [
            {
              code: 'KOKORO_RUNTIME_UNAVAILABLE',
              message:
                'Install the locked runtime in runtimes/speech/kokoro (uv sync --frozen) and point pythonPath at its interpreter.',
              classification: 'permanent',
              retryable: false,
            },
          ],
        };
      }
      return { ready: true, diagnostics: [] };
    },
    voices: async (context: OperationContext) => {
      operationSignal(context, config.maxDurationMs, prefix).throwIfAborted();
      return discover();
    },
    estimate: async (_operation, _input, context) => {
      operationSignal(context, config.maxDurationMs, prefix).throwIfAborted();
      return {
        expectedUsdMicros: 0,
        upperBoundUsdMicros: 0,
        validUntil: null,
        uncertainty: ['Local runtime duration depends on text length and available hardware.'],
      };
    },
    synthesize: async (request: VoiceRequest, context: OperationContext) => {
      validateVoiceRequest(request, context, prefix);
      if (!config.languages.includes(request.language))
        throw new Error(`${prefix}_LANGUAGE_UNSUPPORTED`);
      const voice = (await discover()).find(
        (candidate) => candidate.id === request.voiceId && candidate.language === request.language,
      );
      if (!voice) throw new Error(`${prefix}_VOICE_UNSUPPORTED`);
      const signal = operationSignal(context, config.maxDurationMs, prefix);
      const spokenText = applyPronunciations(request.text, request.pronunciations, prefix);
      const directory = await mkdtemp(join(tmpdir(), 'tutorialx-kokoro-'));
      try {
        const outputPath = join(directory, 'speech.wav');
        const output = await runner.synthesize(
          {
            modelDir: config.modelDir,
            voicePath: join(config.modelDir, 'voices', `${voice.id}.pt`),
            languageCode: voiceLanguages[voice.id[0]!]!.code,
            text: spokenText,
            speed: request.pace,
            device: config.device,
            outputPath,
          },
          signal,
        );
        const bytes = await readFile(outputPath);

        const durationUs = waveMetadata(bytes)?.durationUs ?? 0;
        const written = request.text.match(/\S+/gu) ?? [];
        const spokenWords = written.map((word) =>
          applyPronunciations(word, request.pronunciations, prefix),
        );
        const consistent =
          spokenWords.join(' ').split(/\s+/u).join(' ') ===
          spokenText.split(/\s+/u).filter(Boolean).join(' ');
        const words = groupTokens(
          written,
          consistent ? spokenWords : [],
          output.tokens,
          durationUs,
        );
        return await commitLocalVoice({
          bytes,
          words,
          request,
          context,
          workspaceId: options.workspaceId,
          settingsDigest: options.settingsDigest,
          provider: { id: KOKORO_PROVIDER_ID, version: KOKORO_PROVIDER_VERSION },
          now: now(),
          prefix,
        });
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  };
}
