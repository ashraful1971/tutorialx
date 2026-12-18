import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createHyperframesRenderer,
  createRemotionRenderer,
  HYPERFRAMES_VERSION,
  type ProcessRunner,
  planRemotionRender,
  REMOTION_VERSION,
} from '@tutorialx/adapters';
import {
  inspectProviderConformance,
  type OperationContext,
  renderResultSchema,
} from '@tutorialx/contracts';
import { inspectProviderCompatibility, requirementsForPlan } from '@tutorialx/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { digest, timestamp } from '../fixtures/contracts.js';
import { type FixtureAssets, sharedRenderRequest } from './remotion-fixture.js';

const runtime = process.env.TUTORIALX_TEST_REMOTION_RUNTIME;
const browser = process.env.TUTORIALX_TEST_CHROMIUM_HEADLESS_SHELL;
const ffmpeg = process.env.TUTORIALX_TEST_FFMPEG ?? 'ffmpeg';
const ffprobe = process.env.TUTORIALX_TEST_FFPROBE ?? 'ffprobe';
const live = Boolean(runtime && browser);
const hyperframesCli = process.env.TUTORIALX_TEST_HYPERFRAMES;
const gsap = process.env.TUTORIALX_TEST_GSAP;
const liveHyperframes = Boolean(hyperframesCli && gsap && process.env.PRODUCER_HEADLESS_SHELL_PATH);

const roots: string[] = [];
let assets: FixtureAssets;
let work: string;

function tool(...args: string[]) {
  execFileSync(ffmpeg, ['-v', 'error', '-y', ...args], { stdio: 'pipe' });
}

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), 'tutorialx-remotion-gen-'));
  roots.push(work);
  try {
    tool(
      '-f',
      'lavfi',
      '-i',
      'color=c=0x2255aa:s=320x180',
      '-frames:v',
      '1',
      join(work, 'logo.png'),
    );
    tool(
      '-f',
      'lavfi',
      '-i',
      'testsrc=s=320x180:r=30:d=1',
      '-pix_fmt',
      'yuv420p',
      join(work, 'demo.mp4'),
    );
    tool(
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:d=2:sample_rate=48000',
      '-ac',
      '1',
      join(work, 'voice.wav'),
    );
    assets = {
      png: await readFile(join(work, 'logo.png')),
      video: await readFile(join(work, 'demo.mp4')),
      audio: await readFile(join(work, 'voice.wav')),
    };
  } catch {
    // Unit tests below only need bytes; use opaque placeholders when ffmpeg is unavailable.
    assets = { png: Buffer.from('png'), video: Buffer.from('mp4'), audio: Buffer.from('wav') };
  }
});
afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

function context(root: string, id = 'operation_render'): OperationContext {
  return {
    operationId: id,
    jobId: 'job_example',
    attemptId: `attempt_${id}`,
    reservationId: null,
    outputDirectory: join(root, 'output'),
    deadlineAt: '2099-01-01T00:00:00Z',
    signal: new AbortController().signal,
  };
}

describe('Remotion common-subset planning', () => {
  it('translates the shared approved request into frame-accurate props without custom source', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tutorialx-remotion-plan-'));
    roots.push(root);
    const request = await sharedRenderRequest(root, assets);
    const { props, files } = planRemotionRender(request);
    expect(props).toMatchObject({ width: 640, height: 360, fps: 30, durationInFrames: 60 });
    expect(props.scenes.map((scene) => [scene.id, scene.startFrame, scene.endFrame])).toEqual([
      ['intro', 0, 15],
      ['diagram', 15, 30],
      ['image', 30, 45],
      ['demo', 45, 60],
    ]);
    expect([...files.keys()].sort()).toEqual(['demo', 'logo', 'voice']);
    const demo = props.scenes[3]!;
    expect(demo.masks).toHaveLength(1);
    expect(demo.focusTransform).toMatchObject({ scale: expect.any(Number) });
    expect(props.captions).toMatchObject({ cues: [{ startFrame: 0, endFrame: 30 }] });
    expect(JSON.stringify(props)).not.toContain(root);
  });

  it('rejects custom scenes before production and negotiation blocks them without a call', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tutorialx-remotion-custom-'));
    roots.push(root);
    const request = await sharedRenderRequest(root, assets);
    request.plan.scenes[1] = {
      ...request.plan.scenes[1]!,
      visual: {
        kind: 'custom',
        providerId: 'hyperframes',
        templateId: 'launch_hero',
        data: {},
        requiredCapabilities: ['hf:gsap'],
      },
    };
    expect(() => planRemotionRender(request)).toThrow('REMOTION_CUSTOM_SCENE_UNSUPPORTED');
    const provider = createRemotionRenderer(
      { quality: 'draft', maxOutputBytes: 1_000_000 },
      {
        workspaceId: 'workspace_example',
        settingsDigest: digest,
        artifactRoot: root,
        runtimeDirectory: root,
        browserExecutable: process.execPath,
        runner: {
          async run() {
            return { exitCode: 0, stdout: `@remotion/cli ${REMOTION_VERSION}`, stderr: '' };
          },
        },
      },
    );
    const issues = inspectProviderCompatibility(
      provider.descriptor,
      requirementsForPlan(request.plan).renderer!,
      { platform: 'linux', localOnly: true },
    );
    expect(issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining(['UNSUPPORTED_FEATURES', 'CUSTOM_SCENE_PROVIDER']),
    );
    await expect(provider.preflight(request, context(root))).resolves.toMatchObject({
      ready: false,
      diagnostics: [{ code: 'REMOTION_CUSTOM_SCENE_UNSUPPORTED' }],
    });
  });

  it('refuses to start without an exact version or an explicitly configured browser', async () => {
    const make = (browserExecutable: string, stdout: string) =>
      createRemotionRenderer(
        { quality: 'draft', maxOutputBytes: 1 },
        {
          workspaceId: 'workspace_example',
          settingsDigest: digest,
          artifactRoot: work,
          runtimeDirectory: work,
          browserExecutable,
          runner: { run: async () => ({ exitCode: 0, stdout, stderr: '' }) },
        },
      );
    await expect(
      make(join(work, 'absent'), '@remotion/cli 4.0.550').readiness(),
    ).resolves.toMatchObject({
      diagnostics: [{ code: 'REMOTION_BROWSER_MISSING' }],
    });
    await expect(make(process.execPath, '@remotion/cli 4.0.1').readiness()).resolves.toMatchObject({
      diagnostics: [{ code: 'REMOTION_VERSION_MISMATCH' }],
    });
    expect(make(process.execPath, '').validateConfiguration({ quality: 'bad' }).ready).toBe(false);
  });

  it('passes the shared provider conformance inspection', async () => {
    const provider = createRemotionRenderer(
      { quality: 'draft', maxOutputBytes: 1 },
      {
        workspaceId: 'workspace_example',
        settingsDigest: digest,
        artifactRoot: work,
        runtimeDirectory: work,
        browserExecutable: process.execPath,
      },
    );
    expect(provider.descriptor.runtime.dependencies[0]).toMatchObject({
      id: 'remotion',
      versionRange: `=${REMOTION_VERSION}`,
    });
    expect(provider.descriptor.capabilities.features).not.toContain('visual:custom');
    expect(
      await inspectProviderConformance(provider, {
        kind: 'renderer',
        validConfiguration: { quality: 'draft', maxOutputBytes: 1 },
        invalidConfiguration: { quality: 'bad' },
        estimateOperation: 'render',
        estimateInput: {},
        context: context(work),
      }),
    ).toEqual([]);
  });
});

describe('same approved request through both renderers', () => {
  it('renders through HyperFrames (real CLI when configured, else recorded) and a real Remotion runtime with equivalent results', async (context_) => {
    const root = await mkdtemp(join(tmpdir(), 'tutorialx-portable-'));
    roots.push(root);
    const request = await sharedRenderRequest(root, assets);
    const fakeHyperframes: ProcessRunner = {
      async run(_executable, args) {
        if (args.includes('--version'))
          return { exitCode: 0, stdout: `${HYPERFRAMES_VERSION}\n`, stderr: '' };
        if (args.includes('check')) return { exitCode: 0, stdout: '{"ok":true}', stderr: '' };
        if (args.includes('render'))
          await writeFile(args[args.indexOf('--output') + 1]!, 'recorded');
        if (args.includes('-show_streams'))
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              streams: [
                {
                  codec_type: 'video',
                  codec_name: 'h264',
                  width: 640,
                  height: 360,
                  duration: '2',
                  avg_frame_rate: '30/1',
                },
              ],
            }),
            stderr: '',
          };
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    };
    const templateDirectory = join(root, 'hf-template');
    await mkdir(templateDirectory);
    await writeFile(join(templateDirectory, 'index.html'), '<main/>');
    if (liveHyperframes) {
      // The repository fixture loads GSAP from a CDN; stage a local copy so the render is offline.
      const fixture = await readFile('tests/fixtures/hyperframes/index.html', 'utf8');
      await writeFile(
        join(templateDirectory, 'index.html'),
        fixture.replace(/https:\/\/cdn\.jsdelivr\.net\/[^"]+gsap\.min\.js/, 'gsap.min.js'),
      );
      await copyFile(gsap!, join(templateDirectory, 'gsap.min.js'));
    }
    const hyperframes = createHyperframesRenderer(
      { fps: 30, quality: 'draft', maxOutputBytes: 10_000_000 },
      {
        workspaceId: 'workspace_example',
        settingsDigest: digest,
        artifactRoot: root,
        templates: { explainer_branded: { directory: templateDirectory } },
        ...(liveHyperframes
          ? { command: { executable: hyperframesCli! }, ffprobePath: ffprobe }
          : { runner: fakeHyperframes }),
        now: () => timestamp,
      },
    );
    const first = renderResultSchema.parse(
      await hyperframes.render(request, context(root, 'operation_hf')),
    );
    // The maintained HyperFrames fixture template is static, so only the shared geometry/format is compared.
    expect(first.video.media).toMatchObject({ width: 640, height: 360, videoCodec: 'h264' });
    if (!live) return context_.skip();
    const remotion = createRemotionRenderer(
      { quality: 'draft', maxOutputBytes: 50_000_000 },
      {
        workspaceId: 'workspace_example',
        settingsDigest: digest,
        artifactRoot: root,
        runtimeDirectory: runtime!,
        browserExecutable: browser!,
        ffprobePath: ffprobe,
        now: () => timestamp,
      },
    );
    expect(await remotion.readiness()).toEqual({ ready: true, diagnostics: [] });
    expect(await remotion.preflight(request, context(root, 'operation_rm_pre'))).toEqual({
      ready: true,
      diagnostics: [],
    });
    const second = renderResultSchema.parse(
      await remotion.render(request, context(root, 'operation_rm')),
    );
    expect(second.video.media).toMatchObject({
      width: first.video.media?.width,
      height: first.video.media?.height,
      frameRate: first.video.media?.frameRate,
      videoCodec: 'h264',
      audioCodec: expect.any(String),
    });
    expect(second.video.media?.durationUs).toBeGreaterThan(1_900_000);
    expect(second.video.media?.durationUs).toBeLessThan(2_100_000);
    expect(second.video.provenance.provider).toEqual({ id: 'remotion', version: '1.0.0' });
    expect((await stat(join(root, 'output', 'operation_rm.mp4'))).size).toBeGreaterThan(1000);
    expect((await readdir(join(root, 'output'))).some((n) => n.endsWith('.partial.mp4'))).toBe(
      false,
    );
  }, 240_000);
});
