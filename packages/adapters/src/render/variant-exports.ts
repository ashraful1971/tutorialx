import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { copyFile, link, mkdir, open, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CaptionTrack, OperationContext, Timeline, VideoSettings } from '@tutorialx/contracts';
import { serializeSrt, serializeWebVtt } from '@tutorialx/core';

export interface VariantExportRequest {
  videoPath: string;
  outputDirectory: string;
  baseName: string;
  timeline: Timeline;
  captions: CaptionTrack | null;
  settings: VideoSettings['captions'];
  thumbnail: boolean;
  /** Output frame height; scales caption size so settings are pixels of the final frame. */
  frameHeight?: number;
  /** Large word-by-word captions for phone-first videos instead of the subtitle bar. */
  dynamic?: { width: number; height: number; highlight: string };
}

export interface VariantExportFile {
  role: 'video' | 'srt' | 'vtt' | 'thumbnail';
  path: string;
  timelineId: string;
}

export interface VariantExportRunner {
  run(
    executable: string,
    args: readonly string[],
    signal: AbortSignal,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

function nativeRunner(): VariantExportRunner {
  return {
    run(executable, args, signal) {
      return new Promise((resolve, reject) => {
        const child = spawn(executable, [...args], {
          stdio: ['ignore', 'pipe', 'pipe'],
          signal,
          env: { ...process.env, NO_COLOR: '1' },
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
        child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
        child.once('error', reject);
        child.once('close', (code) => resolve({ exitCode: code ?? -1, stdout, stderr }));
      });
    },
  };
}

function operationSignal(context: OperationContext) {
  context.signal.throwIfAborted();
  const remaining = Date.parse(context.deadlineAt) - Date.now();
  if (!(remaining > 0)) throw new Error('VARIANT_EXPORT_DEADLINE_EXCEEDED');
  return AbortSignal.any([context.signal, AbortSignal.timeout(Math.min(2_147_483_647, remaining))]);
}

function validateBinding(request: VariantExportRequest) {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(request.baseName))
    throw new Error('VARIANT_EXPORT_NAME_INVALID');
  if (request.settings.mode !== 'none' && !request.captions)
    throw new Error('VARIANT_EXPORT_CAPTIONS_MISSING');
  if (request.captions) {
    const track = request.captions;
    if (
      request.timeline.captionTrackId !== track.id ||
      request.timeline.jobId !== track.jobId ||
      request.timeline.planRevision !== track.planRevision ||
      request.timeline.durationUs !== track.durationUs
    )
      throw new Error('VARIANT_EXPORT_TIMELINE_MISMATCH');
  }
}

async function writeNew(path: string, value: string) {
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(value, 'utf8');
  } finally {
    await file.close();
  }
}

function escapedSubtitlePath(path: string) {
  return path.replaceAll('\\', '/').replace(/([:'\[\],])/g, '\\$1');
}

/** ASS colours are &HAABBGGRR with inverted alpha; settings use #RRGGBB[AA]. */
function assColor(value: string): string {
  const red = value.slice(1, 3);
  const green = value.slice(3, 5);
  const blue = value.slice(5, 7);
  const alpha = value.length === 9 ? 255 - Number.parseInt(value.slice(7, 9), 16) : 0;
  return `&H${alpha.toString(16).padStart(2, '0')}${blue}${green}${red}`.toUpperCase();
}

function assStyle(style: VideoSettings['captions']['style'], frameHeight: number | undefined) {
  // libass scales against a 288-line reference frame unless told otherwise.
  const size = Math.max(6, Math.round((style.fontSize * 288) / (frameHeight ?? 288)));
  const alignment = style.position === 'top' ? 8 : style.position === 'center' ? 5 : 2;
  return `FontName=${style.fontFamily.replaceAll(/[^A-Za-z0-9 _-]/g, '')},FontSize=${size},PrimaryColour=${assColor(style.color)},BackColour=${assColor(style.backgroundColor)},BorderStyle=3,Outline=1,Shadow=0,Alignment=${alignment},MarginV=${Math.round(size * 0.9)}`;
}

const assTime = (us: number) => {
  const total = Math.max(0, Math.round(us / 10_000));
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${Math.floor(total / 360_000)}:${pad(Math.floor(total / 6000) % 60)}:${pad(Math.floor(total / 100) % 60)}.${pad(total % 100)}`;
};

/** The same hue, light enough to read inside a black outline over any picture. */
export function captionHighlight(hex: string): string {
  const parts = [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16) / 255);
  if (parts.some(Number.isNaN)) return '#FFD84D';
  const linear = (value: number) =>
    value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  for (let mix = 0; ; mix += 0.05) {
    const [r, g, b] = parts.map((value) => value + (1 - value) * mix) as [number, number, number];
    if (0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b) >= 0.4 || mix >= 1)
      return `#${[r, g, b]
        .map((value) =>
          Math.round(Math.min(1, value) * 255)
            .toString(16)
            .padStart(2, '0'),
        )
        .join('')}`;
  }
}

/** Three or so words at a time, the spoken one highlighted, above the platform's bottom controls. */
export function serializeDynamicAss(
  track: CaptionTrack,
  style: { width: number; height: number; highlight: string },
): string {
  const size = Math.round(style.width * 0.082);
  const highlight = assColor(captionHighlight(style.highlight)).replace(/^&H00/, '&H');
  const clean = (text: string) => text.replaceAll(/[{}\\\n\r]/g, ' ').trim();
  const events: string[] = [];
  const words = track.cues.flatMap((cue) =>
    cue.words.map((word) => ({ ...word, sceneId: cue.sceneId })),
  );
  let group: typeof words = [];
  const flush = (nextStart: number | null) => {
    if (!group.length) return;
    const last = group.at(-1)!.range.endUs;
    // Bridge short gaps so captions do not flicker between groups.
    const close = nextStart !== null && nextStart - last < 400_000 ? nextStart : last + 150_000;
    for (const [index, word] of group.entries()) {
      const end = group[index + 1]?.range.startUs ?? close;
      if (end <= word.range.startUs) continue;
      const text = group
        .map((item, at) =>
          at === index ? `{\\1c${highlight}&}${clean(item.text)}{\\r}` : clean(item.text),
        )
        .join(' ');
      events.push(
        `Dialogue: 0,${assTime(word.range.startUs)},${assTime(end)},Main,,0,0,0,,${text}`,
      );
    }
    group = [];
  };
  for (const [index, word] of words.entries()) {
    group.push(word);
    const next = words[index + 1];
    const characters = group.reduce((sum, item) => sum + item.text.length + 1, 0);
    if (
      !next ||
      next.sceneId !== word.sceneId ||
      group.length >= 3 ||
      characters + next.text.length > 18 ||
      /[.!?,;:]$/.test(word.text)
    )
      flush(next?.range.startUs ?? null);
  }
  flush(null);
  return `[Script Info]
ScriptType: v4.00+
PlayResX: ${style.width}
PlayResY: ${style.height}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Main,Inter,${size},&H00FFFFFF,&H00FFFFFF,&H00101010,&H80000000,-1,0,0,0,100,100,0,0,1,${Math.round(size * 0.09)},2,2,60,60,${Math.round(style.height * 0.17)},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${events.join('\n')}
`;
}

export function createVariantExporter(
  options: { ffmpegPath?: string; runner?: VariantExportRunner } = {},
) {
  const processRunner = options.runner ?? nativeRunner();
  return {
    async export(
      request: VariantExportRequest,
      context: OperationContext,
    ): Promise<readonly VariantExportFile[]> {
      validateBinding(request);
      await mkdir(request.outputDirectory, { recursive: true, mode: 0o700 });
      const signal = operationSignal(context);
      const files: VariantExportFile[] = [];
      const video = join(request.outputDirectory, `${request.baseName}.mp4`);
      const embedded = request.settings.mode === 'embedded' || request.settings.mode === 'both';
      let burnSrt: string | null = null;
      if (embedded) {
        burnSrt = join(
          request.outputDirectory,
          `.${context.attemptId}.embedded.${request.dynamic ? 'ass' : 'srt'}`,
        );
        await writeFile(
          burnSrt,
          request.dynamic
            ? serializeDynamicAss(request.captions!, request.dynamic)
            : serializeSrt(request.captions!),
          { mode: 0o600, flag: 'wx' },
        );
        const partial = join(request.outputDirectory, `.${context.attemptId}.video.partial.mp4`);
        const style = request.settings.style;
        const forceStyle = assStyle(style, request.frameHeight);
        const result = await processRunner.run(
          options.ffmpegPath ?? 'ffmpeg',
          [
            '-hide_banner',
            '-nostdin',
            '-y',
            '-i',
            request.videoPath,
            '-vf',
            request.dynamic
              ? `subtitles=${escapedSubtitlePath(burnSrt)}`
              : `subtitles=${escapedSubtitlePath(burnSrt)}:force_style='${forceStyle}'`,
            '-c:v',
            'libx264',
            '-c:a',
            'copy',
            partial,
          ],
          signal,
        );
        await unlink(burnSrt);
        burnSrt = null;
        if (result.exitCode !== 0) {
          await unlink(partial).catch(() => undefined);
          throw new Error('VARIANT_EXPORT_EMBED_FAILED');
        }
        await link(partial, video);
        await unlink(partial);
      } else await copyFile(request.videoPath, video, constants.COPYFILE_EXCL);
      files.push({ role: 'video', path: video, timelineId: request.timeline.id });

      if (request.settings.mode === 'sidecar' || request.settings.mode === 'both') {
        for (const format of request.settings.formats) {
          const path = join(request.outputDirectory, `${request.baseName}.${format}`);
          await writeNew(
            path,
            format === 'srt' ? serializeSrt(request.captions!) : serializeWebVtt(request.captions!),
          );
          files.push({ role: format, path, timelineId: request.timeline.id });
        }
      }
      if (request.thumbnail) {
        const thumbnail = join(request.outputDirectory, `${request.baseName}.jpg`);
        const partial = join(
          request.outputDirectory,
          `.${context.attemptId}.thumbnail.partial.jpg`,
        );
        const at = Math.max(
          0,
          Math.min(request.timeline.durationUs - 1, request.timeline.durationUs / 10),
        );
        const result = await processRunner.run(
          options.ffmpegPath ?? 'ffmpeg',
          [
            '-hide_banner',
            '-nostdin',
            '-y',
            '-ss',
            (at / 1_000_000).toFixed(6),
            '-i',
            video,
            '-frames:v',
            '1',
            '-update',
            '1',
            partial,
          ],
          signal,
        );
        if (result.exitCode !== 0 || (await stat(partial)).size === 0) {
          await unlink(partial).catch(() => undefined);
          throw new Error('VARIANT_EXPORT_THUMBNAIL_FAILED');
        }
        await link(partial, thumbnail);
        await unlink(partial);
        files.push({ role: 'thumbnail', path: thumbnail, timelineId: request.timeline.id });
      }
      return files;
    },
  };
}
