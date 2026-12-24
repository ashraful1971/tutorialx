import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import {
  type JsonObject,
  type OperationContext,
  type ProviderDescriptor,
  type ProviderReadiness,
  type Voice,
  type VoiceProvider,
  type VoiceRequest,
} from '@tutorialx/contracts';
import {
  applyPronunciations,
  commitLocalVoice,
  operationSignal,
  runProcess,
  validateVoiceRequest,
} from './local-common.js';

export const CHATTERBOX_PROVIDER_ID = 'chatterbox';
export const CHATTERBOX_PROVIDER_VERSION = '1.0.0';
/** chatterbox-tts package version frozen in runtimes/speech/chatterbox/uv.lock. */
export const CHATTERBOX_PACKAGE_VERSION = '0.1.7';
/** The only language of the English Chatterbox model. */
export const CHATTERBOX_LANGUAGE = 'en-US';
/** The built-in voice embedded in the model's conds.pt. */
export const CHATTERBOX_VOICE_ID = 'default';
/** The voice cloned from the configured reference recording. */
export const CHATTERBOX_CLONED_VOICE_ID = 'cloned';
/** Files the explicit, user-supplied model directory must contain. */
export const CHATTERBOX_MODEL_FILES = [
  've.safetensors',
  't3_cfg.safetensors',
  's3gen.safetensors',
  'tokenizer.json',
  'conds.pt',
] as const;
/** The largest file; `weightsSha256` pins it. */
export const CHATTERBOX_WEIGHTS_FILE = 't3_cfg.safetensors';
/** Defaults auditioned for tutorial narration: livelier than the 0.5 neutral setting. */
export const CHATTERBOX_DEFAULT_EXAGGERATION = 0.6;
export const CHATTERBOX_DEFAULT_CFG_WEIGHT = 0.4;

export interface ChatterboxCapabilities {
  chatterboxVersion: string;
  pythonVersion: string;
  devices: readonly ('cpu' | 'cuda')[];
}

export interface ChatterboxRunner {
  capabilities(signal: AbortSignal): Promise<ChatterboxCapabilities>;
  synthesize(
    input: {
      modelDir: string;
      text: string;
      exaggeration: number;
      cfgWeight: number;
      /** Derived from the request text, so identical requests render identically. */
      seed: number;
      device: 'cpu' | 'cuda';
      /** Reference WAV to clone, or null for the built-in voice. */
      voiceSample: string | null;
      /** 0 keeps the sample's pronunciation; higher moves it toward the built-in native speaker. */
      accentBlend: number;
      outputPath: string;
    },
    signal: AbortSignal,
  ): Promise<void>;
}

export interface ChatterboxOptions {
  workspaceId: string;
  settingsDigest: string;
  /** Python interpreter inside the locked Chatterbox virtual environment. */
  pythonPath: string;
  /** Absolute path of runtimes/speech/chatterbox/worker.py. */
  workerPath: string;
  runner?: ChatterboxRunner;
  now?(): string;
}

interface ChatterboxConfiguration {
  languages: string[];
  modelDir: string;
  weightsSha256: string | null;
  device: 'cpu' | 'cuda';
  exaggeration: number;
  cfgWeight: number;
  /** The digest pins the recording, so replacing the file can never reuse audio in the old voice. */
  voiceSample: { path: string; sha256: string } | null;
  accentBlend: number;
  maxDurationMs: number;
}

const prefix = 'CHATTERBOX';
const configurationKeys = [
  'languages',
  'modelDir',
  'weightsSha256',
  'device',
  'exaggeration',
  'cfgWeight',
  'voiceSample',
  'accentBlend',
  'maxDurationMs',
];

/** Undefined means malformed; an absent or null sample selects the built-in voice. */
function sampleConfiguration(
  value: JsonObject[string] | undefined,
): ChatterboxConfiguration['voiceSample'] | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { path, sha256: expected, ...rest } = value as JsonObject;
  if (
    Object.keys(rest).length > 0 ||
    typeof path !== 'string' ||
    !isAbsolute(path) ||
    path.length > 1_000 ||
    typeof expected !== 'string' ||
    !/^[a-f0-9]{64}$/.test(expected)
  )
    return undefined;
  return { path, sha256: expected };
}

function configuration(value: JsonObject): ChatterboxConfiguration | null {
  const languages = value.languages;
  const exaggeration = value.exaggeration;
  const cfgWeight = value.cfgWeight;
  const voiceSample = sampleConfiguration(value.voiceSample);
  const accentBlend = value.accentBlend ?? 0;
  if (
    voiceSample === undefined ||
    typeof accentBlend !== 'number' ||
    !(accentBlend >= 0 && accentBlend <= 1) ||
    (accentBlend > 0 && !voiceSample) ||
    Object.keys(value).some((key) => !configurationKeys.includes(key)) ||
    !Array.isArray(languages) ||
    languages.length === 0 ||
    !languages.every((language) => language === CHATTERBOX_LANGUAGE) ||
    typeof value.modelDir !== 'string' ||
    !isAbsolute(value.modelDir) ||
    value.modelDir.length > 1_000 ||
    !(
      value.weightsSha256 === null ||
      (typeof value.weightsSha256 === 'string' && /^[a-f0-9]{64}$/.test(value.weightsSha256))
    ) ||
    !['cpu', 'cuda'].includes(String(value.device)) ||
    typeof exaggeration !== 'number' ||
    !(exaggeration >= 0.25 && exaggeration <= 2) ||
    typeof cfgWeight !== 'number' ||
    !(cfgWeight >= 0 && cfgWeight <= 1) ||
    !Number.isSafeInteger(value.maxDurationMs) ||
    Number(value.maxDurationMs) < 1_000 ||
    Number(value.maxDurationMs) > 3_600_000
  )
    return null;
  return {
    languages: [CHATTERBOX_LANGUAGE],
    modelDir: value.modelDir,
    weightsSha256: value.weightsSha256 as string | null,
    device: value.device as 'cpu' | 'cuda',
    exaggeration,
    cfgWeight,
    voiceSample,
    accentBlend,
    maxDurationMs: Number(value.maxDurationMs),
  };
}

function descriptor(config: ChatterboxConfiguration): ProviderDescriptor & { kind: 'voice' } {
  return {
    id: CHATTERBOX_PROVIDER_ID,
    kind: 'voice',
    version: CHATTERBOX_PROVIDER_VERSION,
    contractVersion: 1,
    configurationSchema: {
      type: 'object',
      properties: {
        languages: { type: 'array', items: { enum: [CHATTERBOX_LANGUAGE] }, minItems: 1 },
        modelDir: {
          type: 'string',
          description: 'Absolute path of the local ResembleAI/chatterbox files.',
        },
        weightsSha256: { type: ['string', 'null'], pattern: '^[a-f0-9]{64}$' },
        device: { enum: ['cpu', 'cuda'] },
        exaggeration: {
          type: 'number',
          minimum: 0.25,
          maximum: 2,
          description: 'Emotional intensity. 0.5 is neutral; higher is more dramatic.',
        },
        cfgWeight: {
          type: 'number',
          minimum: 0,
          maximum: 1,
          description: 'Guidance toward the reference pacing. Lower values are more varied.',
        },
        voiceSample: {
          type: ['object', 'null'],
          description: "Reference WAV of the voice to clone. Use only with the speaker's consent.",
          properties: {
            path: { type: 'string' },
            sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
          },
          required: ['path', 'sha256'],
          additionalProperties: false,
        },
        accentBlend: {
          type: 'number',
          minimum: 0,
          maximum: 1,
          description:
            'How far a cloned voice pronounces like the built-in native speaker. 0 keeps its own accent.',
        },
        maxDurationMs: { type: 'integer', minimum: 1000, maximum: 3_600_000 },
      },
      required: [
        'languages',
        'modelDir',
        'weightsSha256',
        'device',
        'exaggeration',
        'cfgWeight',
        'maxDurationMs',
      ],
      additionalProperties: false,
    },
    capabilities: {
      languages: config.languages,
      // No native word timing: the worker falls back to WhisperX alignment or a measured estimate.
      features: [
        'pronunciation:respell',
        'expression:exaggeration',
        ...(config.voiceSample ? ['voice:cloned'] : []),
      ],
      formats: ['audio/wav'],
      modalities: ['audio'],
    },
    runtime: {
      platforms: ['darwin', 'linux', 'win32'],
      dependencies: [
        // The locked chatterbox-tts package and model files are verified by readiness().
        { id: 'python', versionRange: '>=3.10 <3.13', optional: false },
      ],
      memoryMiB: 6144,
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

function subprocessRunner(options: ChatterboxOptions): ChatterboxRunner {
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
      (await invoke('capabilities', {}, signal)) as ChatterboxCapabilities,
    synthesize: async (input, signal) => {
      await invoke('synthesize', input as unknown as JsonObject, signal);
    },
  };
}

async function sha256(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** Inspect the explicit model directory without loading Python or the network. */
export async function inspectChatterboxModel(
  config: Pick<ChatterboxConfiguration, 'modelDir' | 'weightsSha256'> &
    Partial<Pick<ChatterboxConfiguration, 'voiceSample'>>,
): Promise<{ diagnostics: ProviderReadiness['diagnostics'] }> {
  const missing = (code: string, message: string) => ({
    diagnostics: [{ code, message, classification: 'permanent' as const, retryable: false }],
  });
  for (const file of CHATTERBOX_MODEL_FILES) {
    const found = await stat(join(config.modelDir, file)).catch(() => null);
    if (!found?.isFile())
      return missing(
        'CHATTERBOX_MODEL_MISSING',
        `Expected ${file} in the configured Chatterbox model directory. TutorialX never downloads models; see docs/local-speech.md.`,
      );
  }
  if (
    config.weightsSha256 &&
    (await sha256(join(config.modelDir, CHATTERBOX_WEIGHTS_FILE))) !== config.weightsSha256
  )
    return missing(
      'CHATTERBOX_MODEL_DIGEST_MISMATCH',
      'The Chatterbox weights do not match the configured SHA-256 digest.',
    );
  if (config.voiceSample) {
    const found = await stat(config.voiceSample.path).catch(() => null);
    if (!found?.isFile())
      return missing(
        'CHATTERBOX_VOICE_SAMPLE_MISSING',
        'The configured voice sample does not exist; see docs/local-speech.md to prepare one.',
      );
    if ((await sha256(config.voiceSample.path)) !== config.voiceSample.sha256)
      return missing(
        'CHATTERBOX_VOICE_SAMPLE_CHANGED',
        'The voice sample changed after it was selected. Select it again to use the new recording.',
      );
  }
  return { diagnostics: [] };
}

/** A stable 31-bit seed from the spoken text, so the same request renders the same audio. */
function seedFor(text: string): number {
  return createHash('sha256').update(text).digest().readUInt32BE(0) % 2 ** 31;
}

export function createChatterboxSpeechProvider(
  configValue: JsonObject,
  options: ChatterboxOptions,
): VoiceProvider {
  const config = configuration(configValue);
  if (!config) throw new Error('Invalid Chatterbox configuration.');
  if (!isAbsolute(options.workerPath) || !isAbsolute(options.pythonPath))
    throw new Error('Chatterbox runtime paths must be absolute.');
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
              code: 'CHATTERBOX_CONFIG_INVALID',
              message: 'Chatterbox configuration is malformed or contains unknown fields.',
              classification: 'permanent',
              retryable: false,
            },
          ],
    };
  };
  const voice: Voice = {
    id: config.voiceSample ? CHATTERBOX_CLONED_VOICE_ID : CHATTERBOX_VOICE_ID,
    name: config.voiceSample ? 'Cloned from the voice sample' : 'Chatterbox default',
    language: CHATTERBOX_LANGUAGE,
    controls: ['pronunciations'],
  };
  return {
    descriptor: descriptor(config),
    validateConfiguration,
    readiness: async () => {
      const model = await inspectChatterboxModel(config);
      if (model.diagnostics.length) return { ready: false, diagnostics: model.diagnostics };
      try {
        const capabilities = await runner.capabilities(AbortSignal.timeout(120_000));
        if (
          capabilities.chatterboxVersion !== CHATTERBOX_PACKAGE_VERSION ||
          !Array.isArray(capabilities.devices) ||
          !capabilities.devices.includes(config.device)
        )
          return {
            ready: false,
            diagnostics: [
              {
                code: 'CHATTERBOX_RUNTIME_INCOMPATIBLE',
                message: `Expected chatterbox-tts ${CHATTERBOX_PACKAGE_VERSION} with ${config.device} support.`,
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
              code: 'CHATTERBOX_RUNTIME_UNAVAILABLE',
              message:
                'Install the locked runtime in runtimes/speech/chatterbox (uv sync --frozen) and point pythonPath at its interpreter.',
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
      return [voice];
    },
    estimate: async (_operation, _input, context) => {
      operationSignal(context, config.maxDurationMs, prefix).throwIfAborted();
      return {
        expectedUsdMicros: 0,
        upperBoundUsdMicros: 0,
        validUntil: null,
        uncertainty: [
          'Local runtime duration depends on text length and hardware; CPU is several times slower than real time.',
        ],
      };
    },
    synthesize: async (request: VoiceRequest, context: OperationContext) => {
      validateVoiceRequest(request, context, prefix);
      // Chatterbox has no speed control; silently ignoring pace would misreport the timeline.
      if (request.pace !== 1) throw new Error(`${prefix}_PACE_UNSUPPORTED`);
      if (!config.languages.includes(request.language))
        throw new Error(`${prefix}_LANGUAGE_UNSUPPORTED`);
      if (request.voiceId !== voice.id || request.language !== voice.language)
        throw new Error(`${prefix}_VOICE_UNSUPPORTED`);
      const signal = operationSignal(context, config.maxDurationMs, prefix);
      const spokenText = applyPronunciations(request.text, request.pronunciations, prefix);
      const directory = await mkdtemp(join(tmpdir(), 'tutorialx-chatterbox-'));
      try {
        const outputPath = join(directory, 'speech.wav');
        await runner.synthesize(
          {
            modelDir: config.modelDir,
            text: spokenText,
            exaggeration: config.exaggeration,
            cfgWeight: config.cfgWeight,
            seed: seedFor(spokenText),
            device: config.device,
            voiceSample: config.voiceSample?.path ?? null,
            accentBlend: config.accentBlend,
            outputPath,
          },
          signal,
        );
        return await commitLocalVoice({
          bytes: await readFile(outputPath),
          // No native word marks: the stage aligns with WhisperX or measures a proportional split.
          words: null,
          request,
          context,
          workspaceId: options.workspaceId,
          settingsDigest: options.settingsDigest,
          provider: { id: CHATTERBOX_PROVIDER_ID, version: CHATTERBOX_PROVIDER_VERSION },
          now: now(),
          prefix,
        });
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  };
}
