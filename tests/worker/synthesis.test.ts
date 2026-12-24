import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createEspeakSpeechProvider } from '@tutorialx/adapters';
import type { ProviderSelection } from '@tutorialx/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import {
  espeakSelection,
  googleSpeechSelection,
  runLocalReviewer,
} from '../../packages/cli/src/index.js';
import { cleanupHarness, createHarness, harnessScene, useFakeRenderer } from './harness.js';

const has = (command: string, args = ['--version']) => spawnSync(command, args).status === 0;
const hasMedia = has('ffmpeg', ['-version']) && has('espeak-ng');
afterEach(cleanupHarness);

const voice = {
  mode: 'synthesize',
  voiceId: 'en-us',
  pace: 1,
  tone: '',
  pronunciations: {},
};

describe.skipIf(!hasMedia)('worker speech synthesis', () => {
  it('synthesizes narration with espeak-ng, derives word timing, and records segment receipts', async () => {
    useFakeRenderer();
    const harness = await createHarness({
      overrides: {
        voice,
        captions: {
          mode: 'both',
          formats: ['srt', 'vtt'],
          language: 'en-US',
          style: {
            fontFamily: 'sans-serif',
            fontSize: 28,
            color: '#ffffff',
            backgroundColor: '#000000cc',
            maxLines: 2,
            position: 'bottom',
          },
        },
        providers: { voice: espeakSelection() },
      },
      scenes: ({ evidenceId }) => [
        harnessScene(
          'scene_a',
          { kind: 'text', headline: 'Hello', body: 'Worker' },
          evidenceId,
          'Welcome to the generated narration.',
        ),
        harnessScene(
          'scene_b',
          { kind: 'text', headline: 'Second', body: 'Scene' },
          evidenceId,
          'Every scene gets its own audio.',
        ),
      ],
    });
    await harness.request('job.run', 'run');
    expect((await harness.worker()).handled).toEqual([
      { jobId: harness.jobId, request: 'run', outcome: 'waiting' },
    ]);
    const root = spawnSync('bash', ['-c', `ls -d ${harness.directory}/*/jobs/${harness.jobId}-*`], {
      encoding: 'utf8',
    }).stdout.trim();
    const speechDirectories = spawnSync('bash', ['-c', `ls ${root}/work/speech`], {
      encoding: 'utf8',
    })
      .stdout.trim()
      .split('\n');
    const receipts = JSON.parse(
      await readFile(
        join(root, 'work', 'speech', speechDirectories[0]!, 'speech-receipts.json'),
        'utf8',
      ),
    ) as {
      providerId: string;
      receipts: { sceneId: string; timing: string; wordCount: number; actualUsdMicros: number }[];
      usage: { characters: number; actualUsdMicros: number };
    };
    expect(receipts.providerId).toBe('espeak-ng');
    expect(receipts.receipts.map((item) => item.sceneId)).toEqual(['scene_a', 'scene_b']);
    expect(receipts.receipts.every((item) => item.timing === 'measured-proportional')).toBe(true);
    expect(receipts.receipts.map((item) => item.wordCount)).toEqual([5, 6]);
    expect(receipts.usage.actualUsdMicros).toBe(0);
    // The independent local reviewer verifies audible narration; delivery carries captions.
    expect(
      await runLocalReviewer({ projectDirectory: harness.directory, jobId: harness.jobId }),
    ).toMatchObject([{ outcome: 'pass' }]);
    await harness.request('job.export', 'export');
    expect((await harness.worker()).handled[0]!.outcome).toBe('finished');
    const pointer = JSON.parse(await readFile(join(root, 'output', 'current.json'), 'utf8')) as {
      manifestIds: string[];
    };
    const packageDirectory = join(root, 'output', 'landscape', pointer.manifestIds[0]!);
    const manifest = JSON.parse(
      await readFile(join(packageDirectory, 'manifest.json'), 'utf8'),
    ) as {
      files: { role: string }[];
      providerVersions: Record<string, string>;
    };
    expect(manifest.files.map((file) => file.role).sort()).toEqual([
      'attribution',
      'quality-report',
      'srt',
      'thumbnail',
      'video',
      'vtt',
    ]);
    expect(manifest.providerVersions.voice).toBe('espeak-ng');
    expect(await readFile(join(packageDirectory, 'subtitles.srt'), 'utf8')).toContain('Welcome');
  }, 240_000);

  it('reports a missing hosted credential as an operator-fixable failure', async () => {
    useFakeRenderer();
    delete process.env.GOOGLE_SPEECH_ACCESS_TOKEN;
    const harness = await createHarness({
      overrides: { voice, providers: { voice: googleSpeechSelection() } },
      scenes: ({ evidenceId }) => [
        harnessScene(
          'scene_a',
          { kind: 'text', headline: 'Hi', body: 'There' },
          evidenceId,
          'Hello there.',
        ),
      ],
    });
    await harness.request('job.run', 'run');
    expect((await harness.worker()).handled[0]!.outcome).toBe('failed');
    expect(
      (await harness.attempts()).find((item) => item.status === 'failed')?.diagnostic?.code,
    ).toBe('GOOGLE_SPEECH_CREDENTIAL_MISSING');
  }, 120_000);

  /** A stand-in hosted provider: real espeak audio, a price, and a provider receipt. */
  const hosted = (
    selection: ProviderSelection,
    context: { workspaceId: string; settingsDigest: string },
  ) => {
    const inner = createEspeakSpeechProvider(espeakSelection().config, context);
    return {
      ...inner,
      descriptor: { ...inner.descriptor, id: selection.id },
      estimate: async () => ({
        expectedUsdMicros: 500,
        upperBoundUsdMicros: 500,
        validUntil: null,
        uncertainty: [],
      }),
      synthesize: async (
        request: Parameters<typeof inner.synthesize>[0],
        operation: Parameters<typeof inner.synthesize>[1],
      ) => ({
        ...(await inner.synthesize(request, operation)),
        providerRequestId: `receipt_${request.sceneId}`,
        actualUsdMicros: 400,
      }),
    } as typeof inner;
  };
  const hostedOverrides = (policy: Record<string, unknown>) => ({
    voice,
    providers: { voice: { ...espeakSelection(), id: 'hosted-fake' } },
    policy: { mode: 'review', maxAttempts: 1, ...policy },
  });
  const oneScene = ({ evidenceId }: { evidenceId: string }) => [
    harnessScene(
      'scene_a',
      { kind: 'text', headline: 'Hi', body: 'There' },
      evidenceId,
      'Hello there.',
    ),
  ];

  it('refuses a priced voice provider while policy.localOnly is true', async () => {
    useFakeRenderer();
    const harness = await createHarness({ overrides: hostedOverrides({}), scenes: oneScene });
    await harness.request('job.run', 'run');
    expect((await harness.worker({ providers: { voice: hosted } })).handled[0]!.outcome).toBe(
      'failed',
    );
    expect(
      (await harness.attempts()).find((item) => item.status === 'failed')?.diagnostic?.code,
    ).toBe('VOICE_LOCAL_ONLY_POLICY');
  }, 120_000);

  it('enforces the budget and records provider receipts and usage for priced synthesis', async () => {
    useFakeRenderer();
    const tight = await createHarness({
      overrides: hostedOverrides({ localOnly: false, budgetUsdMicros: 100 }),
      ceiling: { localOnly: false, budgetUsdMicros: 100_000 },
      scenes: oneScene,
    });
    await tight.request('job.run', 'run');
    await tight.worker({ providers: { voice: hosted } });
    expect(
      (await tight.attempts()).find((item) => item.status === 'failed')?.diagnostic?.code,
    ).toBe('VOICE_BUDGET_EXCEEDED');
    const funded = await createHarness({
      overrides: hostedOverrides({ localOnly: false, budgetUsdMicros: 10_000 }),
      ceiling: { localOnly: false, budgetUsdMicros: 100_000 },
      scenes: oneScene,
    });
    await funded.request('job.run', 'run');
    const ran = await funded.worker({ providers: { voice: hosted } });
    expect(ran.handled[0]!.outcome).toBe('waiting');
    const root = spawnSync('bash', ['-c', `ls -d ${funded.directory}/*/jobs/${funded.jobId}-*`], {
      encoding: 'utf8',
    }).stdout.trim();
    const directory = spawnSync('bash', ['-c', `ls ${root}/work/speech`], {
      encoding: 'utf8',
    }).stdout.trim();
    const receipts = JSON.parse(
      await readFile(join(root, 'work', 'speech', directory, 'speech-receipts.json'), 'utf8'),
    ) as {
      receipts: { providerRequestId: string; actualUsdMicros: number }[];
      usage: { actualUsdMicros: number; estimatedUsdMicros: number };
    };
    expect(receipts.receipts[0]).toMatchObject({
      providerRequestId: 'receipt_scene_a',
      actualUsdMicros: 400,
    });
    expect(receipts.usage).toMatchObject({ actualUsdMicros: 400, estimatedUsdMicros: 500 });
  }, 180_000);

  it('aligns against the length of the finished take, not the one the provider reported', async () => {
    useFakeRenderer();
    const harness = await createHarness({
      overrides: { voice, providers: { voice: espeakSelection() } },
      scenes: oneScene,
    });
    const seen: (number | null)[] = [];
    await harness.request('job.run', 'run');
    await harness.worker({
      providers: {
        voice: (selection, context) => {
          const inner = hosted(selection, context);
          return {
            ...inner,
            descriptor: { ...inner.descriptor, id: selection.id },
            estimate: async () => ({
              expectedUsdMicros: 0,
              upperBoundUsdMicros: 0,
              validUntil: null,
              uncertainty: [],
            }),
            synthesize: async (request, operation) => {
              const result = await inner.synthesize(request, operation);
              return {
                ...result,
                actualUsdMicros: 0,
                words: null,
                audio: { ...result.audio, media: { ...result.audio.media!, durationUs: 1 } },
              };
            },
          };
        },
        alignment: async () =>
          ({
            align: async (request: { audio: { media: { durationUs: number } | null }[] }) => {
              seen.push(request.audio[0]!.media!.durationUs);
              throw new Error('stop here');
            },
          }) as never,
      },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeGreaterThan(300_000);
  }, 120_000);

  it('keeps the music playing after the last spoken word', async () => {
    useFakeRenderer();
    const tone = spawnSync(
      'ffmpeg',
      ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=2', '-f', 'wav', '-'],
      { maxBuffer: 4 * 1024 * 1024 },
    ).stdout;
    const harness = await createHarness({
      files: [{ path: 'materials/bed.wav', content: tone, kind: 'media' }],
      overrides: {
        voice,
        providers: { voice: espeakSelection() },
        audio: {
          music: { enabled: true, assetId: 'bed', gainDb: -6 },
          effects: false,
          ducking: true,
        },
      },
      scenes: ({ evidenceId }) => [
        ...oneScene({ evidenceId }),
        harnessScene('scene_b', { kind: 'text', headline: 'End', body: 'Card' }, evidenceId, ''),
      ],
    });
    await harness.request('job.run', 'run');
    expect((await harness.worker()).handled[0]!.outcome).toBe('waiting');
    const mix = spawnSync(
      'bash',
      ['-c', `ls ${harness.directory}/*/jobs/*/work/final/*/final-mix.wav`],
      {
        encoding: 'utf8',
      },
    ).stdout.trim();
    const tail = spawnSync(
      'ffmpeg',
      ['-hide_banner', '-sseof', '-1', '-i', mix, '-af', 'volumedetect', '-f', 'null', '-'],
      { encoding: 'utf8' },
    ).stderr;
    expect(Number(/mean_volume: (-?[\d.]+)/.exec(tail)?.[1])).toBeGreaterThan(-40);
  }, 120_000);
});
