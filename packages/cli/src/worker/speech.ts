import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { audibleRangeUs, probeMediaFile, proportionalWords } from '@tutorialx/adapters';
import {
  type ArtifactManifest,
  canonicalJson,
  type JsonObject,
  type OperationContext,
  type ScenePlan,
  type TimedWord,
  type VoiceProvider,
} from '@tutorialx/contracts';
import { settlePace, wordWeight } from './pacing.js';
import {
  json,
  type ProducedFile,
  rel,
  type StageDefinition,
  type StageEnvironment,
  StageFailure,
  sha256,
} from './stage-kit.js';

/** What a synthesized segment is known to have cost, and how its word timing was obtained. */
export interface SpeechReceipt {
  sceneId: string;
  operationId: string;
  provider: { id: string; version: string };
  requestDigest: string;
  characters: number;
  durationUs: number;
  providerRequestId: string | null;
  actualUsdMicros: number | null;
  estimatedUsdMicros: number;
  timing:
    | 'provider-native'
    | 'measured-proportional'
    | 'alignment-whisperx'
    | 'estimated-proportional';
  wordCount: number;
  /** Below 1 when a rushed take was slowed to a narrator's pace. */
  tempo: number;
  audioPath: string;
}

export interface SpeechResult {
  manifest: string;
  receiptsPath: string;
  providerId: string;
  receipts: SpeechReceipt[];
  usage: { characters: number; actualUsdMicros: number; estimatedUsdMicros: number };
}

function voiceSettings(environment: Pick<StageEnvironment, 'settings'>) {
  const voice = environment.settings.voice;
  if (voice.mode !== 'synthesize')
    throw new StageFailure('VOICE_MODE_MISMATCH', 'Speech runs only for synthesized narration.');
  return voice;
}

function narratedScenes(environment: Pick<StageEnvironment, 'plan'>): ScenePlan[] {
  return environment.plan.scenes.filter((scene) => scene.narration.trim().length > 0);
}

const timingSource = (provider: VoiceProvider): SpeechReceipt['timing'] =>
  provider.descriptor.capabilities.features.includes('timing:measured-proportional')
    ? 'measured-proportional'
    : 'provider-native';

function failureFor(error: unknown, provider: string): StageFailure {
  const message = error instanceof Error ? error.message : String(error);
  const code = /^([A-Z][A-Z0-9_]{2,})/.exec(message)?.[1] ?? 'VOICE_SYNTHESIS_FAILED';
  // Missing credentials, models, or runtimes are operator-fixable, not transient.
  const transient = /HTTP_(429|5\d\d)|TIMEOUT|ECONNRESET|ETIMEDOUT/i.test(message);
  return new StageFailure(
    code,
    `${provider} could not synthesize narration: ${message.slice(0, 600)}`,
    transient ? 'transient' : 'policy',
  );
}

/** Character-weighted split of a segment's audible span; used only when no real timing exists. */
async function estimatedWords(
  audioPath: string,
  text: string,
  durationUs: number,
): Promise<TimedWord[] | null> {
  const written = text.match(/\S+/gu) ?? [];
  if (written.length === 0) return null;
  const range = audibleRangeUs(await readFile(audioPath)) ?? { startUs: 0, endUs: durationUs };
  return proportionalWords(written, written.map(wordWeight), range);
}

const spokenToken = (text: string) => text.toLowerCase().replaceAll(/[^\p{L}\p{N}]/gu, '');

/**
 * Lay measured times over the approved words. Recognition mishears names and writes numbers its own
 * way, so its text never reaches captions or cues: words it got right carry their times, and the
 * words between them share the time in between. Null when too little matched to trust the times.
 */
export function scriptWordTimes(
  script: string,
  heard: readonly TimedWord[],
  durationUs: number,
): TimedWord[] | null {
  const written = script.match(/\S+/gu) ?? [];
  const left = written.map(spokenToken);
  const right = heard.map((word) => spokenToken(word.text));
  // Longest common subsequence, so one misheard word cannot shift the rest.
  const best = Array.from({ length: left.length + 1 }, () =>
    new Array<number>(right.length + 1).fill(0),
  );
  for (let i = left.length - 1; i >= 0; i--)
    for (let j = right.length - 1; j >= 0; j--)
      best[i]![j] =
        left[i] && left[i] === right[j]
          ? best[i + 1]![j + 1]! + 1
          : Math.max(best[i + 1]![j]!, best[i]![j + 1]!);
  if (written.length === 0 || best[0]![0]! * 2 < written.length) return null;
  const times: (TimedWord['range'] | null)[] = written.map(() => null);
  for (let i = 0, j = 0; i < left.length && j < right.length; )
    if (left[i] && left[i] === right[j]) times[i++] = heard[j++]!.range;
    else if (best[i + 1]![j]! >= best[i]![j + 1]!) i++;
    else j++;
  const result: TimedWord[] = [];
  for (let at = 0; at < written.length; ) {
    const range = times[at];
    if (range) {
      result.push({ text: written[at++]!, range });
      continue;
    }
    let end = at;
    while (end < written.length && !times[end]) end++;
    const startUs =
      result.at(-1)?.range.endUs ?? Math.min(heard[0]!.range.startUs, times[end]!.startUs);
    const endUs = times[end]?.startUs ?? Math.max(heard.at(-1)!.range.endUs, startUs);
    const gap = written.slice(at, end);
    const filled = proportionalWords(gap, gap.map(wordWeight), { startUs, endUs });
    // No room was measured for these words, so the times around them cannot be right.
    if (!filled || endUs > durationUs) return null;
    result.push(...filled);
    at = end;
  }
  return result;
}

export const speechStage: StageDefinition = {
  id: 'speech',
  applies: ({ settings }) => settings.voice.mode === 'synthesize',
  async inputs(environment) {
    const voice = voiceSettings(environment);
    return json({
      narration: narratedScenes(environment).map((scene) => ({
        id: scene.id,
        text: scene.narration,
      })),
      voice,
      language: environment.settings.language,
      provider: environment.settings.providers.voice,
      alignment: environment.settings.providers.alignment,
      captions: environment.settings.captions.mode,
      pacing: 1,
    });
  },
  async run(environment) {
    const voice = voiceSettings(environment);
    const selection = environment.settings.providers.voice;
    if (!selection)
      throw new StageFailure(
        'VOICE_PROVIDER_MISSING',
        'Synthesized narration needs settings.providers.voice (espeak-ng, kokoro, chatterbox, or google-speech).',
        'policy',
      );
    const provider = environment.providers.voice(selection, {
      workspaceId: environment.workspaceId,
      settingsDigest: environment.settingsDigest,
    });
    if (!provider)
      throw new StageFailure(
        'VOICE_PROVIDER_UNKNOWN',
        `Voice provider ${selection.id}@${selection.version} is not available in this build.`,
        'policy',
      );
    const readiness = await provider.readiness();
    if (!readiness.ready)
      throw new StageFailure(
        readiness.diagnostics[0]?.code ?? 'VOICE_PROVIDER_NOT_READY',
        `${selection.id} is not ready: ${readiness.diagnostics.map((item) => item.message).join(' ')}`.slice(
          0,
          1500,
        ),
        'policy',
      );
    const scenes = narratedScenes(environment);
    if (scenes.length === 0)
      throw new StageFailure(
        'NARRATION_TEXT_MISSING',
        'Voice synthesis is requested but no scene has narration text.',
        'policy',
      );
    const directory = join(environment.jobDirectory, 'work', 'speech', environment.attemptId);
    const suffix = environment.attemptId.slice(-12);
    const deadlineAt = new Date(Date.now() + 30 * 60_000).toISOString();
    const contextFor = (sceneId: string, step: string): OperationContext => ({
      operationId: `voice_${sceneId}_${suffix}${step}`.slice(0, 128),
      jobId: environment.jobId,
      attemptId: environment.attemptId,
      outputDirectory: directory,
      deadlineAt,
      reservationId: null,
      signal: environment.signal,
    });

    // Cost gate before any audio is requested: local providers are free; hosted ones need an
    // explicit non-local policy and a budget that covers the whole upper bound.
    let estimated = 0;
    const perScene: Record<string, number> = {};
    for (const scene of scenes) {
      const estimate = await provider.estimate(
        'synthesize',
        { text: scene.narration, sceneId: scene.id },
        contextFor(scene.id, 'e'),
      );
      // An unbounded estimate is treated as the worst case, so only an explicit budget can allow it.
      const upper = estimate.upperBoundUsdMicros ?? Number.MAX_SAFE_INTEGER;
      perScene[scene.id] = upper;
      estimated += upper;
    }
    if (estimated > 0) {
      if (environment.settings.policy.localOnly)
        throw new StageFailure(
          'VOICE_LOCAL_ONLY_POLICY',
          `${selection.id} is a hosted provider but policy.localOnly is true. Choose espeak-ng, kokoro, or chatterbox, or set policy.localOnly=false with a budget.`,
          'policy',
        );
      if (estimated > environment.settings.policy.budgetUsdMicros)
        throw new StageFailure(
          'VOICE_BUDGET_EXCEEDED',
          `Synthesis could cost up to ${estimated} USD micros, above the ${environment.settings.policy.budgetUsdMicros} budget.`,
          'policy',
        );
    }

    const alignment = await environment.providers.alignment(
      environment.settings.providers.alignment,
      { jobDirectory: environment.jobDirectory, language: environment.settings.language },
    );
    const files: ProducedFile[] = [];
    const receipts: SpeechReceipt[] = [];
    const segments: { sceneId: string; path: string; words: JsonObject[] }[] = [];
    let characters = 0;
    let actual = 0;
    for (const scene of scenes) {
      environment.signal.throwIfAborted();
      const request = {
        sceneId: scene.id,
        text: scene.narration.trim(),
        language: environment.settings.language,
        voiceId: voice.voiceId,
        pace: voice.pace,
        tone: voice.tone,
        pronunciations: voice.pronunciations,
      };
      const context = contextFor(scene.id, '');
      const audioPath = join(directory, `${context.operationId}.wav`);
      // Unchanged narration is never spoken (or billed) twice: takes are kept by request digest.
      const take = join(
        environment.jobDirectory,
        'work',
        'speech-takes',
        sha256(
          canonicalJson(
            json({
              request,
              provider: provider.descriptor.id,
              version: provider.descriptor.version,
              config: selection.config,
            }),
          ),
        ),
      );
      let result: Awaited<ReturnType<VoiceProvider['synthesize']>>;
      const kept = await readFile(`${take}.json`, 'utf8').then(
        (text) => JSON.parse(text) as typeof result,
        () => null,
      );
      if (kept) {
        await mkdir(directory, { recursive: true });
        await copyFile(`${take}.wav`, audioPath);
        result = { ...kept, actualUsdMicros: kept.actualUsdMicros === null ? null : 0 };
      } else {
        try {
          result = await provider.synthesize(request, context);
        } catch (error) {
          if (environment.signal.aborted) throw error;
          throw failureFor(error, selection.id);
        }
        await mkdir(dirname(take), { recursive: true });
        await copyFile(audioPath, `${take}.wav`);
        await writeFile(`${take}.json`, JSON.stringify(result));
      }
      // Expressive local voices tend to rush. Takes with their own word times are left alone.
      const tempo = result.words
        ? 1
        : await settlePace({
            path: audioPath,
            text: request.text,
            pace: voice.pace,
            ffmpeg: environment.tools.ffmpeg,
            signal: environment.signal,
          });
      const media = await probeMediaFile(audioPath, {
        ffprobePath: environment.tools.ffprobe,
        signal: environment.signal,
      });
      const durationUs = media.durationUs ?? result.audio.media?.durationUs ?? 0;
      if (!durationUs)
        throw new StageFailure('VOICE_AUDIO_INVALID', `Narration for ${scene.id} is empty.`);
      let words: TimedWord[] | null = result.words;
      let timing: SpeechReceipt['timing'] = words
        ? timingSource(provider)
        : 'estimated-proportional';
      if (!words && alignment) {
        try {
          const aligned = await alignment.align(
            {
              audio: [
                {
                  ...result.audio,
                  // A slowed take is longer than the provider's, so its words end later too.
                  media,
                  storage: { kind: 'local', path: rel(environment, audioPath) },
                },
              ] as ArtifactManifest[],
              scenes: [scene],
              language: environment.settings.language,
              planRevision: environment.plan.revision,
            },
            contextFor(scene.id, 'a'),
          );
          const heard = aligned.captions.cues.flatMap((cue) => cue.words);
          words = scriptWordTimes(request.text, heard, durationUs);
          if (words) {
            timing = 'alignment-whisperx';
          }
        } catch (error) {
          if (environment.signal.aborted) throw error;
          // The bridge is optional; fall through to the measured estimate and say so.
        }
      }
      if (!words) {
        words = await estimatedWords(audioPath, request.text, durationUs);
        timing = 'estimated-proportional';
      }
      if (!words || words.length === 0)
        throw new StageFailure(
          'NARRATION_TIMING_UNAVAILABLE',
          `No word timing could be derived for ${scene.id}.`,
        );
      const spent = result.actualUsdMicros ?? 0;
      actual += spent;
      characters += request.text.length;
      const relative = `${context.operationId}.wav`;
      segments.push({
        sceneId: scene.id,
        path: relative,
        words: words.map((word) => ({
          text: word.text,
          startUs: word.range.startUs,
          endUs: word.range.endUs,
        })),
      });
      receipts.push({
        sceneId: scene.id,
        operationId: context.operationId,
        provider: { id: provider.descriptor.id, version: provider.descriptor.version },
        requestDigest: sha256(canonicalJson(json(request))),
        characters: request.text.length,
        durationUs,
        providerRequestId: result.providerRequestId,
        actualUsdMicros: result.actualUsdMicros,
        estimatedUsdMicros: perScene[scene.id] ?? 0,
        timing,
        wordCount: words.length,
        tempo,
        audioPath: rel(environment, audioPath),
      });
      files.push({
        id: `speech_${scene.id}_${suffix}`,
        path: audioPath,
        kind: 'audio',
        mimeType: 'audio/wav',
        media,
      });
    }
    const manifestPath = join(directory, 'narration_manifest.json');
    await writeFile(manifestPath, JSON.stringify({ segments }, null, 2));
    const result: SpeechResult = {
      manifest: rel(environment, manifestPath),
      receiptsPath: rel(environment, join(directory, 'speech-receipts.json')),
      providerId: provider.descriptor.id,
      receipts,
      usage: { characters, actualUsdMicros: actual, estimatedUsdMicros: estimated },
    };
    await writeFile(
      join(directory, 'speech-receipts.json'),
      JSON.stringify({ schemaVersion: 1, ...result }, null, 2),
    );
    for (const [id, path, kind, mime] of [
      [`speech_manifest_${suffix}`, manifestPath, 'json', 'application/json'],
      [
        `speech_receipts_${suffix}`,
        join(directory, 'speech-receipts.json'),
        'json',
        'application/json',
      ],
    ] as const)
      files.push({ id, path, kind, mimeType: mime, media: null });
    return { files, result: json(result) };
  },
};
