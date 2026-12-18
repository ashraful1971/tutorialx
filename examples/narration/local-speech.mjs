import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createEspeakSpeechProvider, createKokoroSpeechProvider } from '@tutorialx/adapters';
import {
  buildFinalCaptionTrack,
  decideNarrationTiming,
  serializeSrt,
  serializeWebVtt,
} from '@tutorialx/core';

// Usage: node local-speech.mjs <espeak-ng|kokoro> <script.json> <empty-output-dir> [kokoro-model-dir]
const [engine, scriptArgument, outputArgument, modelDirArgument] = process.argv.slice(2);
if (!['espeak-ng', 'kokoro'].includes(engine ?? '') || !scriptArgument || !outputArgument) {
  process.stderr.write(
    'Usage: node local-speech.mjs <espeak-ng|kokoro> <script.json> <output-directory> [kokoro-model-dir]\n',
  );
  process.exit(2);
}
const script = JSON.parse(await readFile(resolve(scriptArgument), 'utf8'));
const output = resolve(outputArgument);
await mkdir(output, { recursive: true });
const common = { workspaceId: 'workspace_local_speech', settingsDigest: 'a'.repeat(64) };
const root = new URL('../../runtimes/speech/kokoro/', import.meta.url).pathname;
const provider =
  engine === 'espeak-ng'
    ? createEspeakSpeechProvider(
        {
          languages: [script.language],
          voices: [{ id: script.voice ?? 'en-us', language: script.language }],
          baseWordsPerMinute: 165,
          maxDurationMs: 600_000,
        },
        common,
      )
    : createKokoroSpeechProvider(
        {
          languages: [script.language],
          modelDir: resolve(modelDirArgument ?? ''),
          weightsSha256: null,
          device: 'cpu',
          maxDurationMs: 600_000,
        },
        { ...common, pythonPath: `${root}.venv/bin/python`, workerPath: `${root}worker.py` },
      );
const readiness = await provider.readiness();
if (!readiness.ready) {
  process.stderr.write(`${JSON.stringify(readiness.diagnostics)}\n`);
  process.exit(1);
}
const pcm = [];
const words = [];
let offsetUs = 0;
let format;
for (const [index, scene] of script.scenes.entries()) {
  const result = await provider.synthesize(
    {
      sceneId: scene.id,
      text: scene.text,
      language: script.language,
      voiceId: script.voice ?? 'en-us',
      pace: script.pace ?? 1,
      tone: '',
      pronunciations: script.pronunciations ?? {},
    },
    {
      operationId: `narration_${index + 1}`,
      jobId: 'job_local_speech',
      attemptId: 'attempt_local_speech',
      reservationId: null,
      outputDirectory: output,
      deadlineAt: new Date(Date.now() + 600_000).toISOString(),
      signal: new AbortController().signal,
    },
  );
  const timing = decideNarrationTiming(result);
  if (timing.status !== 'native-timing')
    throw new Error(`Scene ${scene.id} needs the alignment provider: word timing is unavailable.`);
  const bytes = await readFile(resolve(output, result.audio.storage.path));
  const dataAt = bytes.indexOf('data') + 8;
  format = bytes.subarray(20, 36);
  pcm.push(bytes.subarray(dataAt, dataAt + bytes.readUInt32LE(dataAt - 4)));
  for (const word of timing.words)
    words.push({
      ...word,
      sceneId: scene.id,
      range: { startUs: word.range.startUs + offsetUs, endUs: word.range.endUs + offsetUs },
    });
  offsetUs += result.audio.media.durationUs;
}
const data = Buffer.concat(pcm);
const header = Buffer.alloc(44);
header.write('RIFF');
header.writeUInt32LE(36 + data.length, 4);
header.write('WAVEfmt ', 8);
header.writeUInt32LE(16, 16);
format.copy(header, 20);
header.write('data', 36);
header.writeUInt32LE(data.length, 40);
await writeFile(resolve(output, 'narration.wav'), Buffer.concat([header, data]));
const track = buildFinalCaptionTrack({
  id: 'captions_local_speech',
  createdAt: new Date().toISOString(),
  jobId: 'job_local_speech',
  planRevision: 1,
  audioArtifactIds: ['narration_1'],
  language: script.language,
  durationUs: offsetUs,
  words,
  maxCharactersPerLine: 42,
  maxLines: 2,
  maxCueDurationUs: 6_000_000,
});
await writeFile(resolve(output, 'captions.srt'), serializeSrt(track));
await writeFile(resolve(output, 'captions.vtt'), serializeWebVtt(track));
const files = ['narration.wav', 'captions.srt', 'captions.vtt'];
if (spawnSync('ffmpeg', ['-version']).status === 0) {
  const seconds = (offsetUs / 1_000_000).toFixed(3);
  const made = spawnSync(
    'ffmpeg',
    [
      '-y',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      `color=c=0x176bff:s=1280x720:r=30:d=${seconds}`,
      '-i',
      resolve(output, 'narration.wav'),
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      resolve(output, 'preview.mp4'),
    ],
    { stdio: 'inherit' },
  );
  if (made.status === 0) files.push('preview.mp4');
}
process.stdout.write(`${JSON.stringify({ engine, durationUs: offsetUs, files })}\n`);
