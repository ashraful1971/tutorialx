import { execFile } from 'node:child_process';
import { type MediaMetadata, mediaMetadataSchema } from '@tutorialx/contracts';

function positive(value: unknown): number | null {
  const result = Number(value);
  return Number.isFinite(result) && result > 0 ? Math.round(result) : null;
}

/** Converts `ffprobe -show_streams -show_format -of json` output to measured artifact metadata. */
export function mediaMetadataFromProbe(value: unknown): MediaMetadata {
  if (!value || typeof value !== 'object') throw new Error('MEDIA_PROBE_INVALID');
  const probe = value as { streams?: Record<string, unknown>[]; format?: Record<string, unknown> };
  const streams = Array.isArray(probe.streams) ? probe.streams : [];
  const video = streams.find((stream) => stream.codec_type === 'video');
  const audio = streams.find((stream) => stream.codec_type === 'audio');
  if (!video && !audio) throw new Error('MEDIA_PROBE_NO_STREAMS');
  const seconds = Number(probe.format?.duration ?? video?.duration ?? audio?.duration);
  const rate =
    typeof video?.avg_frame_rate === 'string' ? video.avg_frame_rate.split('/').map(Number) : [];
  const still = video !== undefined && !audio && Number(video.nb_frames ?? 0) <= 1;
  return mediaMetadataSchema.parse({
    durationUs:
      still || !Number.isFinite(seconds) || seconds <= 0 ? null : Math.round(seconds * 1_000_000),
    width: positive(video?.width),
    height: positive(video?.height),
    frameRate:
      !still && rate.length === 2 && positive(rate[0]) && positive(rate[1])
        ? { numerator: rate[0], denominator: rate[1] }
        : null,
    videoCodec: video ? String(video.codec_name ?? 'unknown') : null,
    audioCodec: audio ? String(audio.codec_name ?? 'unknown') : null,
    sampleRate: positive(audio?.sample_rate),
    channels: positive(audio?.channels),
  });
}

/** Measures a local media file with FFprobe; the file is never modified. */
export function probeMediaFile(
  path: string,
  options: { ffprobePath?: string; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<MediaMetadata> {
  return new Promise((resolve, reject) => {
    execFile(
      options.ffprobePath ?? 'ffprobe',
      ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path],
      {
        maxBuffer: 8 * 1024 * 1024,
        timeout: options.timeoutMs ?? 60_000,
        encoding: 'utf8',
        windowsHide: true,
        ...(options.signal ? { signal: options.signal } : {}),
      },
      (error, stdout) => {
        if (error) return reject(new Error('MEDIA_PROBE_FAILED'));
        try {
          resolve(mediaMetadataFromProbe(JSON.parse(stdout)));
        } catch (cause) {
          reject(cause instanceof Error ? cause : new Error('MEDIA_PROBE_FAILED'));
        }
      },
    );
  });
}
