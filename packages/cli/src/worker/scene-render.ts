import { copyFile, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { availableParallelism, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { writeCompositionProject } from '@tutorialx/adapters';
import type { CompositionGraph } from '@tutorialx/contracts';
import { runProcess } from './process.js';
import { fileDigest, StageFailure, sha256 } from './stage-kit.js';

/*
 * Videos with designed scenes are rendered one scene at a time. The renderer seeks some animations
 * (SVG and pseudo-elements) by the time of the whole composition, so a design is only shown correctly
 * when its scene starts at zero. It also lets several scenes render at once and lets an unchanged
 * scene be taken from the last render. The parts are joined without encoding them again.
 */

export const rendersByScene = (graph: CompositionGraph): boolean =>
  graph.nodes.some((node) => node.kind === 'markup');

export interface SceneGraph {
  sceneId: string;
  frames: number;
  graph: CompositionGraph;
}

/** One composition per scene, cut on whole frames so that together they last exactly as long. */
export function splitByScene(
  graph: CompositionGraph,
  scenes: readonly { sceneId: string; startUs: number }[],
  fps: number,
): SceneGraph[] {
  const frame = (us: number) => Math.round((us * fps) / 1_000_000);
  return scenes.map((scene, index) => {
    const from = index === 0 ? 0 : frame(scene.startUs);
    const next = scenes[index + 1];
    const frames = Math.max(1, frame(next ? next.startUs : graph.durationUs) - from);
    const durationUs = Math.round((frames * 1_000_000) / fps);
    return {
      sceneId: scene.sceneId,
      frames,
      graph: {
        ...graph,
        durationUs,
        nodes: graph.nodes
          .filter((node) => node.sceneId === scene.sceneId)
          .map((node) => ({
            ...node,
            range: {
              startUs: Math.max(0, node.range.startUs - scene.startUs),
              // A design fills its scene to the last frame.
              endUs:
                node.kind === 'markup'
                  ? durationUs
                  : Math.min(durationUs, node.range.endUs - scene.startUs),
            },
          })),
      },
    };
  });
}

/** A render uses roughly two processor cores and 2 GB. */
export const renderSlots = (cores = availableParallelism(), memory = totalmem()): number =>
  Math.max(1, Math.min(6, Math.floor((cores * 3) / 4), Math.floor(memory / 2 ** 31)));

export interface SceneRenderOptions {
  graph: CompositionGraph;
  /** In order, on the clock of the whole video. */
  scenes: readonly { sceneId: string; startUs: number }[];
  assetPaths: Readonly<Record<string, string>>;
  theme: { brandName: string; primaryColor: string; fontFamily: string };
  /** Staged project directory; its `assets/` are shared by the scenes. */
  directory: string;
  /** Kept between renders of the job. */
  cache: string;
  output: string;
  fps: number;
  quality: string;
  hyperframes: { executable: string; prefixArgs: readonly string[] };
  ffmpeg: string;
  ffprobe: string;
  signal: AbortSignal;
}

export async function renderByScene(
  options: SceneRenderOptions,
): Promise<{ rendered: string[]; reused: string[] }> {
  const parts = splitByScene(options.graph, options.scenes, options.fps);
  const rendered: string[] = [];
  const reused: string[] = [];
  const videos: string[] = new Array(parts.length);
  await mkdir(options.cache, { recursive: true });
  // One failure stops the scenes still running instead of leaving them behind.
  const failed = new AbortController();
  const signal = AbortSignal.any([options.signal, failed.signal]);
  let next = 0;
  const work = async () => {
    while (next < parts.length) {
      const index = next++;
      const part = parts[index]!;
      const project = join(options.directory, 'scenes', part.sceneId);
      await mkdir(join(project, 'assets'), { recursive: true });
      const text = JSON.stringify(part.graph.nodes);
      const wanted = new Set(
        options.graph.assetIds.filter((id) => text.includes(JSON.stringify(id))),
      );
      const assets: [string, string][] = [];
      for (const [id, path] of Object.entries(options.assetPaths)) {
        if (!wanted.has(id)) continue;
        await copyFile(join(options.directory, path), join(project, path));
        assets.push([id, await fileDigest(join(project, path))]);
      }
      await writeCompositionProject(project, {
        graph: { ...part.graph, assetIds: [...wanted] },
        assetPaths: options.assetPaths,
        theme: options.theme,
      });
      const key = sha256(
        JSON.stringify([
          'hyperframes@0.9.70',
          await fileDigest(join(project, 'index.html')),
          assets.map(([, digest]) => digest),
          part.frames,
          options.fps,
          options.quality,
        ]),
      );
      const kept = join(options.cache, `${key}.mp4`);
      videos[index] = kept;
      if (await stat(kept).then(Boolean, () => false)) {
        reused.push(part.sceneId);
        continue;
      }
      const output = join(project, 'rendered.mp4');
      const run = await runProcess(
        options.hyperframes.executable,
        [
          ...options.hyperframes.prefixArgs,
          'render',
          project,
          '--output',
          output,
          '--fps',
          String(options.fps),
          '--quality',
          options.quality,
          '--workers',
          '1',
        ],
        { signal, cwd: project },
      );
      if (run.exitCode !== 0)
        throw new StageFailure(
          'HYPERFRAMES_RENDER_FAILED',
          `HyperFrames render of ${part.sceneId} failed: ${(run.stderr || run.stdout).slice(-1500)}`,
          'transient',
        );
      const frames = await countFrames(options.ffprobe, output, signal);
      if (frames !== part.frames)
        throw new StageFailure(
          'RENDER_OUTPUT_INVALID',
          `${part.sceneId} has ${frames} frames instead of ${part.frames}.`,
        );
      await rename(output, kept);
      rendered.push(part.sceneId);
    }
  };
  const results = await Promise.allSettled(
    Array.from({ length: Math.min(renderSlots(), parts.length) }, () =>
      work().catch((error: unknown) => {
        next = parts.length;
        failed.abort(error);
        throw error;
      }),
    ),
  );
  if (failed.signal.aborted) throw failed.signal.reason;
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  const list = join(dirname(options.output), 'scenes.txt');
  await writeFile(list, videos.map((path) => `file '${path.replaceAll("'", "'\\''")}'\n`).join(''));
  const joined = await runProcess(
    options.ffmpeg,
    ['-hide_banner', '-nostdin', '-y', '-f', 'concat', '-safe', '0', '-i', list].concat(
      ['-map', '0:v:0', '-c', 'copy', '-movflags', '+faststart'],
      options.output,
    ),
    { signal: options.signal },
  );
  if (joined.exitCode !== 0)
    throw new StageFailure(
      'RENDER_JOIN_FAILED',
      `Could not join the scenes: ${joined.stderr.slice(-800)}`,
    );
  const total = parts.reduce((sum, part) => sum + part.frames, 0);
  const got = await countFrames(options.ffprobe, options.output, options.signal);
  if (got !== total)
    throw new StageFailure(
      'RENDER_OUTPUT_INVALID',
      `The joined video has ${got} frames instead of ${total}.`,
    );
  await rm(join(options.directory, 'scenes'), { recursive: true, force: true });
  return { rendered, reused };
}

async function countFrames(ffprobe: string, path: string, signal: AbortSignal): Promise<number> {
  const probe = await runProcess(
    ffprobe,
    ['-v', 'error', '-select_streams', 'v:0', '-count_packets', '-show_entries'].concat(
      ['stream=nb_read_packets', '-of', 'csv=p=0'],
      path,
    ),
    { signal },
  );
  return Number.parseInt(probe.stdout, 10);
}
