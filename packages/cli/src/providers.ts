import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CHATTERBOX_DEFAULT_CFG_WEIGHT,
  CHATTERBOX_DEFAULT_EXAGGERATION,
  CHATTERBOX_PROVIDER_ID,
  CHATTERBOX_PROVIDER_VERSION,
  createChatterboxSpeechProvider,
  createEspeakSpeechProvider,
  createGoogleSpeechProvider,
  createKokoroSpeechProvider,
  createPlaywrightCaptureProvider,
  createWhisperXAlignmentProvider,
  ESPEAK_PROVIDER_ID,
  ESPEAK_PROVIDER_VERSION,
  KOKORO_PROVIDER_ID,
  KOKORO_PROVIDER_VERSION,
} from '@tutorialx/adapters';
import type {
  AlignmentProvider,
  CaptureProvider,
  JsonObject,
  ProviderSelection,
  VoiceProvider,
} from '@tutorialx/contracts';
import type { ProviderRegistration } from '@tutorialx/core';
import { createPathDependencyProbe, type DoctorProvider } from './doctor.js';

/** Where the optional Kokoro and Chatterbox runtimes live. Paths must be absolute and are never discovered implicitly beyond these defaults. */
export interface LocalSpeechRuntimePaths {
  kokoroPython: string;
  kokoroWorker: string;
  chatterboxPython: string;
  chatterboxWorker: string;
}

export function defaultLocalSpeechRuntimePaths(): LocalSpeechRuntimePaths {
  const runtime = (name: string) =>
    fileURLToPath(new URL(`../../../runtimes/speech/${name}/`, import.meta.url));
  const python = (directory: string) =>
    join(directory, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  const kokoro = runtime('kokoro');
  const chatterbox = runtime('chatterbox');
  return {
    kokoroPython: python(kokoro),
    kokoroWorker: join(kokoro, 'worker.py'),
    chatterboxPython: python(chatterbox),
    chatterboxWorker: join(chatterbox, 'worker.py'),
  };
}

function defaultEspeakVoice(language: string): string {
  const lower = language.toLowerCase();
  if (lower === 'en-gb') return 'en-gb';
  return lower.startsWith('en') ? 'en-us' : lower.split('-')[0]!;
}

/** A schema-valid selection for the dependency-light espeak-ng fallback. */
export function espeakSelection(
  options: { language?: string; voice?: string; baseWordsPerMinute?: number } = {},
): ProviderSelection {
  const language = options.language ?? 'en-US';
  return {
    id: ESPEAK_PROVIDER_ID,
    version: ESPEAK_PROVIDER_VERSION,
    config: {
      languages: [language],
      voices: [{ id: options.voice ?? defaultEspeakVoice(language), language }],
      baseWordsPerMinute: options.baseWordsPerMinute ?? 165,
      maxDurationMs: 600_000,
    },
    credentialRef: null,
  };
}

/** A schema-valid selection for Kokoro. The model directory is explicit; nothing downloads it. */
export function kokoroSelection(options: {
  modelDir: string;
  languages?: string[];
  device?: 'cpu' | 'cuda';
  weightsSha256?: string | null;
}): ProviderSelection {
  return {
    id: KOKORO_PROVIDER_ID,
    version: KOKORO_PROVIDER_VERSION,
    config: {
      languages: options.languages ?? ['en-US'],
      modelDir: options.modelDir,
      weightsSha256: options.weightsSha256 ?? null,
      device: options.device ?? 'cpu',
      maxDurationMs: 600_000,
    },
    credentialRef: null,
  };
}

/** A schema-valid selection for Chatterbox. The model directory is explicit; nothing downloads it. */
export function chatterboxSelection(options: {
  modelDir: string;
  device?: 'cpu' | 'cuda';
  weightsSha256?: string | null;
  exaggeration?: number;
  cfgWeight?: number;
  /** Reference WAV to clone (voice id `cloned`); omit for the built-in voice. */
  voiceSample?: { path: string; sha256: string };
  /** 0-1: how far the cloned voice pronounces like the built-in native speaker. Default 0. */
  accentBlend?: number;
}): ProviderSelection {
  return {
    id: CHATTERBOX_PROVIDER_ID,
    version: CHATTERBOX_PROVIDER_VERSION,
    config: {
      languages: ['en-US'],
      modelDir: options.modelDir,
      weightsSha256: options.weightsSha256 ?? null,
      device: options.device ?? 'cpu',
      exaggeration: options.exaggeration ?? CHATTERBOX_DEFAULT_EXAGGERATION,
      cfgWeight: options.cfgWeight ?? CHATTERBOX_DEFAULT_CFG_WEIGHT,
      ...(options.voiceSample ? { voiceSample: options.voiceSample } : {}),
      ...(options.accentBlend ? { accentBlend: options.accentBlend } : {}),
      maxDurationMs: 1_800_000,
    },
    credentialRef: null,
  };
}

export interface LocalSpeechCompositionOptions {
  workspaceId: string;
  settingsDigest: string;
  runtime?: LocalSpeechRuntimePaths;
  espeakCommand?: string;
}

function build(
  selection: ProviderSelection,
  options: LocalSpeechCompositionOptions,
  config: JsonObject = selection.config,
): VoiceProvider | null {
  const runtime = options.runtime ?? defaultLocalSpeechRuntimePaths();
  if (selection.id === ESPEAK_PROVIDER_ID && selection.version === ESPEAK_PROVIDER_VERSION)
    return createEspeakSpeechProvider(config, {
      workspaceId: options.workspaceId,
      settingsDigest: options.settingsDigest,
      ...(options.espeakCommand ? { command: options.espeakCommand } : {}),
    });
  if (selection.id === KOKORO_PROVIDER_ID && selection.version === KOKORO_PROVIDER_VERSION)
    return createKokoroSpeechProvider(config, {
      workspaceId: options.workspaceId,
      settingsDigest: options.settingsDigest,
      pythonPath: runtime.kokoroPython,
      workerPath: runtime.kokoroWorker,
    });
  if (selection.id === CHATTERBOX_PROVIDER_ID && selection.version === CHATTERBOX_PROVIDER_VERSION)
    return createChatterboxSpeechProvider(config, {
      workspaceId: options.workspaceId,
      settingsDigest: options.settingsDigest,
      pythonPath: runtime.chatterboxPython,
      workerPath: runtime.chatterboxWorker,
    });
  return null;
}

/** Explicit registration for `wireProviders`. Throws when the selection's configuration is invalid. */
export function localSpeechRegistration(
  selection: ProviderSelection,
  options: LocalSpeechCompositionOptions,
): ProviderRegistration<'voice'> | null {
  const provider = build(selection, options);
  return provider
    ? {
        descriptor: provider.descriptor as ProviderRegistration<'voice'>['descriptor'],
        create: (chosen) => build(chosen, options)!,
      }
    : null;
}

/**
 * Providers for the doctor action. Invalid configuration is still reported by the provider's own
 * validator instead of throwing: a default-configured instance validates the selected JSON.
 */
export function localSpeechDoctorProviders(
  selection: ProviderSelection | null,
  options: LocalSpeechCompositionOptions,
): DoctorProvider[] {
  if (!selection) return [];
  let provider: VoiceProvider | null = null;
  try {
    provider = build(selection, options);
  } catch {
    const fallback =
      selection.id === KOKORO_PROVIDER_ID
        ? kokoroSelection({ modelDir: '/' })
        : selection.id === CHATTERBOX_PROVIDER_ID
          ? chatterboxSelection({ modelDir: '/' })
          : espeakSelection();
    provider = build({ ...selection, config: fallback.config }, options);
    if (provider) {
      const invalid = provider;
      return [
        {
          descriptor: invalid.descriptor,
          validateConfiguration: () => invalid.validateConfiguration(selection.config),
          readiness: () => invalid.readiness(),
        },
      ];
    }
  }
  return provider ? [provider] : [];
}

/** Capability-discovery entries. Reads only PATH/files; never runs a runtime or touches the network. */
export async function localSpeechCapabilities(
  runtime: LocalSpeechRuntimePaths = defaultLocalSpeechRuntimePaths(),
) {
  const probe = createPathDependencyProbe();
  const espeak = await probe({ id: 'espeak-ng', versionRange: '>=1.50', optional: false });
  const exists = async (path: string) =>
    access(path, constants.R_OK).then(
      () => true,
      () => false,
    );
  const kokoroReady = (await exists(runtime.kokoroPython)) && (await exists(runtime.kokoroWorker));
  const chatterboxReady =
    (await exists(runtime.chatterboxPython)) && (await exists(runtime.chatterboxWorker));
  return [
    {
      id: ESPEAK_PROVIDER_ID,
      kind: 'voice',
      installed: espeak.available,
      capabilities: ['pace', 'pronunciation:respell', 'timing:word', 'local', 'free'],
      dependencies: [{ id: 'espeak-ng', ready: espeak.available, version: null }],
    },
    {
      id: KOKORO_PROVIDER_ID,
      kind: 'voice',
      installed: kokoroReady,
      capabilities: ['pace', 'pronunciation:respell', 'timing:word', 'local', 'free'],
      dependencies: [{ id: 'kokoro-runtime', ready: kokoroReady, version: null }],
    },
    {
      id: CHATTERBOX_PROVIDER_ID,
      kind: 'voice',
      installed: chatterboxReady,
      capabilities: ['pronunciation:respell', 'expression:exaggeration', 'local', 'free'],
      dependencies: [{ id: 'chatterbox-runtime', ready: chatterboxReady, version: null }],
    },
  ];
}

export const GOOGLE_SPEECH_PROVIDER_ID = 'google-speech';
export const GOOGLE_SPEECH_PROVIDER_VERSION = '1.0.0';

/**
 * A schema-valid selection for Google Cloud Text-to-Speech. No credential is stored in the selection:
 * the worker reads a short-lived token from GOOGLE_SPEECH_ACCESS_TOKEN at run time. The price is
 * account-specific, so it is explicit here (default: USD 16 per million characters).
 */
export function googleSpeechSelection(
  options: {
    languages?: string[];
    sampleRateHertz?: number;
    usdMicrosPerMillionCharacters?: number;
    tonePitches?: Record<string, number>;
  } = {},
): ProviderSelection {
  return {
    id: GOOGLE_SPEECH_PROVIDER_ID,
    version: GOOGLE_SPEECH_PROVIDER_VERSION,
    config: {
      languages: options.languages ?? ['en-US'],
      sampleRateHertz: options.sampleRateHertz ?? 24_000,
      tonePitches: options.tonePitches ?? {},
      usdMicrosPerMillionCharacters: options.usdMicrosPerMillionCharacters ?? 16_000_000,
    },
    credentialRef: null,
  };
}

/** Builds any supported voice provider from a job's selection; null when the id is unknown. */
export function createVoiceProvider(
  selection: ProviderSelection,
  options: LocalSpeechCompositionOptions & {
    accessToken?: () => Promise<string>;
  },
): VoiceProvider | null {
  if (selection.id === GOOGLE_SPEECH_PROVIDER_ID)
    return createGoogleSpeechProvider(selection.config, {
      workspaceId: options.workspaceId,
      settingsDigest: options.settingsDigest,
      ...(options.accessToken
        ? { accessToken: options.accessToken }
        : process.env.GOOGLE_SPEECH_ACCESS_TOKEN
          ? { accessToken: async () => process.env.GOOGLE_SPEECH_ACCESS_TOKEN! }
          : {}),
    });
  return build(selection, options);
}

export interface AlignmentRuntimePaths {
  whisperxPython: string;
  whisperxWorker: string;
}

export function defaultAlignmentRuntimePaths(): AlignmentRuntimePaths {
  const directory = fileURLToPath(new URL('../../../runtimes/speech/whisperx/', import.meta.url));
  return {
    whisperxPython: join(
      directory,
      '.venv',
      process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python',
    ),
    whisperxWorker: join(directory, 'worker.py'),
  };
}

/**
 * The optional WhisperX bridge, or null when its locked runtime is not installed. A job selection
 * wins; otherwise the bridge is used only as a fallback when it is already installed.
 */
export async function createAlignmentProvider(
  selection: ProviderSelection | null,
  context: { jobDirectory: string; language: string },
  runtime: AlignmentRuntimePaths = defaultAlignmentRuntimePaths(),
): Promise<AlignmentProvider | null> {
  const exists = (path: string) =>
    access(path, constants.R_OK).then(
      () => true,
      () => false,
    );
  if (!(await exists(runtime.whisperxPython)) || !(await exists(runtime.whisperxWorker)))
    return null;
  const config: JsonObject =
    selection?.id === 'whisperx'
      ? selection.config
      : {
          languages: [context.language],
          model: 'base',
          device: 'cpu',
          computeType: 'int8',
          maxDurationMs: 600_000,
        };
  return createWhisperXAlignmentProvider(config, {
    audioRoot: context.jobDirectory,
    pythonPath: runtime.whisperxPython,
    workerPath: runtime.whisperxWorker,
    // Its models and sentence data are cached under the home folder.
    environment: Object.fromEntries(
      [
        'HOME',
        'HF_HOME',
        'NLTK_DATA',
        'HTTPS_PROXY',
        'NO_PROXY',
        'SSL_CERT_FILE',
        'REQUESTS_CA_BUNDLE',
      ]
        .filter((name) => process.env[name])
        .map((name) => [name, process.env[name]!]),
    ),
  });
}

/** Real adapters for the worker. Tests replace individual factories. */
export function defaultWorkerProviders(
  runtime: { speech?: LocalSpeechRuntimePaths; alignment?: AlignmentRuntimePaths } = {},
): {
  voice(
    selection: ProviderSelection,
    context: { workspaceId: string; settingsDigest: string },
  ): VoiceProvider | null;
  alignment(
    selection: ProviderSelection | null,
    context: { jobDirectory: string; language: string },
  ): Promise<AlignmentProvider | null>;
  capture(options: Parameters<typeof createPlaywrightCaptureProvider>[0]): CaptureProvider;
} {
  return {
    voice: (selection, context) =>
      createVoiceProvider(selection, {
        ...context,
        ...(runtime.speech ? { runtime: runtime.speech } : {}),
      }),
    alignment: (selection, context) =>
      createAlignmentProvider(selection, context, runtime.alignment),
    capture: (options) => createPlaywrightCaptureProvider(options),
  };
}
