import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createEspeakSpeechProvider,
  createKokoroSpeechProvider,
  ESPEAK_PROVIDER_ID,
  ESPEAK_PROVIDER_VERSION,
  KOKORO_PROVIDER_ID,
  KOKORO_PROVIDER_VERSION,
} from '@tutorialx/adapters';
import type { JsonObject, ProviderSelection, VoiceProvider } from '@tutorialx/contracts';
import type { ProviderRegistration } from '@tutorialx/core';
import { createPathDependencyProbe, type DoctorProvider } from './doctor.js';

/** Where the optional Kokoro runtime lives. Both paths must be absolute and are never discovered implicitly beyond this default. */
export interface LocalSpeechRuntimePaths {
  kokoroPython: string;
  kokoroWorker: string;
}

export function defaultLocalSpeechRuntimePaths(): LocalSpeechRuntimePaths {
  const directory = fileURLToPath(new URL('../../../runtimes/speech/kokoro/', import.meta.url));
  return {
    kokoroPython: join(
      directory,
      '.venv',
      process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python',
    ),
    kokoroWorker: join(directory, 'worker.py'),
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
      selection.id === KOKORO_PROVIDER_ID ? kokoroSelection({ modelDir: '/' }) : espeakSelection();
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
  ];
}
