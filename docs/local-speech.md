# Local speech (no hosted account)

Three optional `VoiceProvider` adapters synthesize narration entirely on the local machine. All are
free (`pricing: "free"`, zero estimates), advertise `execution.location: "local"`, support whole-word
pronunciation respelling, and reject tone controls (`espeak-ng` and Kokoro also support `pace`;
Chatterbox does not and rejects any pace other than 1). Choose one in `providers.voice` of the
job/workspace settings; `tutorialx video create` prefers Chatterbox, then Kokoro, then espeak-ng,
depending on which model directory is configured. Nothing is downloaded or installed by TutorialX.

| Provider | id | Needs | Quality | Word timing |
| --- | --- | --- | --- | --- |
| espeak-ng fallback | `espeak-ng` | the `espeak-ng` executable on `PATH` | intelligible, robotic | measured (see below) |
| Kokoro-82M | `kokoro` | locked Python runtime + manually obtained model files | natural | native token timestamps when the pipeline provides them, otherwise `null` |
| Chatterbox | `chatterbox` | locked Python runtime + manually obtained model files; English only | most expressive | none (`null`): WhisperX alignment, else a measured estimate |

## espeak-ng fallback

Install the engine with your package manager (`apt-get install espeak-ng`, `brew install espeak-ng`,
or the Windows installer), then select it:

```ts
import { espeakSelection } from '@tutorialx/cli';
settings.providers.voice = espeakSelection({ language: 'en-US' }); // voice id "en-us"
```

Configuration (`additionalProperties: false`): `languages`, `voices: [{ id, language }]` (ids as
accepted by `espeak-ng -v`), `baseWordsPerMinute` (80-300; request pace multiplies it), and
`maxDurationMs`. Output is mono 16-bit PCM WAV at espeak-ng's native rate (22.05 kHz).

espeak-ng exposes no word marks on its command line, so word ranges are **measured, not
provider-native**: each word is rendered alone, the audible span of the full segment is found by
scanning PCM samples, and the segment is divided in proportion to the measured word durations. The
ranges are contiguous, ordered, and inside the audio, which is enough for captions, but they are an
approximation. The descriptor says so with the `timing:measured-proportional` feature. When a
multi-word pronunciation respelling makes the spoken text inconsistent with the written words, word
timing is `null` and the alignment provider is required.

## Kokoro

1. Install the locked runtime (see [runtime instructions](../runtimes/speech/kokoro/README.md)):
   `cd runtimes/speech/kokoro && uv sync --frozen --python 3.12`.
2. Obtain `hexgrad/Kokoro-82M` yourself and place `config.json`, `kokoro-v1_0.pth`, and `voices/*.pt`
   in one directory. TutorialX never fetches them; the worker runs with `HF_HUB_OFFLINE=1`.
3. Select it:

```ts
import { kokoroSelection } from '@tutorialx/cli';
settings.providers.voice = kokoroSelection({
  modelDir: '/home/me/models/Kokoro-82M',
  weightsSha256: '<sha256 of kokoro-v1_0.pth>', // optional but recommended
  languages: ['en-US'],
});
```

Voices are discovered from `voices/*.pt` (no Python needed). The first letter selects the language
(`a` en-US, `b` en-GB, `e` es, `f` fr-FR, `h` hi-IN, `i` it-IT, `j` ja-JP, `p` pt-BR, `z` zh-CN);
only voices in configured languages are listed.

Diagnostics (all non-secret, permanent, with remedies): `KOKORO_MODEL_MISSING`,
`KOKORO_MODEL_DIGEST_MISMATCH`, `KOKORO_VOICES_MISSING`, `KOKORO_RUNTIME_UNAVAILABLE`,
`KOKORO_RUNTIME_INCOMPATIBLE` (wrong kokoro version or requested device missing).

## Chatterbox

[Chatterbox](https://huggingface.co/ResembleAI/chatterbox) (MIT) is the most expressive of the three and
the default for English narration when configured. Expression comes from two configuration numbers,
not from per-request tone: `exaggeration` (0.25-2, default 0.6; 0.5 is neutral, higher is more
dramatic) and `cfgWeight` (0-1, default 0.4; lower is more varied pacing).

1. Install the locked runtime (see [runtime instructions](../runtimes/speech/chatterbox/README.md)):
   `cd runtimes/speech/chatterbox && uv sync --frozen --python 3.12`.
2. Obtain `ResembleAI/chatterbox` yourself and place `ve.safetensors`, `t3_cfg.safetensors`,
   `s3gen.safetensors`, `tokenizer.json`, and `conds.pt` in one directory. The worker runs with
   `HF_HUB_OFFLINE=1`.
3. Select it:

```ts
import { chatterboxSelection } from '@tutorialx/cli';
settings.providers.voice = chatterboxSelection({
  modelDir: '/home/me/models/chatterbox',
  weightsSha256: '<sha256 of t3_cfg.safetensors>', // optional but recommended
  exaggeration: 0.6,
  cfgWeight: 0.4,
});
```

or, for `tutorialx video create`, set `TUTORIALX_CHATTERBOX_MODEL_DIR` (or pass `--chatterbox-model-dir`).
The voice id is `default`, the voice built into `conds.pt`, unless you clone a voice.

### Clone your own voice

Record 10-20 seconds of natural English speech in a quiet room, in any format ffmpeg reads. Then, from
`runtimes/speech/chatterbox`:

```sh
.venv/bin/python try_voice.py --recording ~/me.m4a --model-dir ~/models/chatterbox --out ~/my-voice
```

This writes `voice-sample.wav` (the cleaned reference) and `test.wav` (a test line in that voice; change
it with `--text`). When it sounds right, use it for videos with
`--voice-sample ~/my-voice/voice-sample.wav` or `TUTORIALX_CHATTERBOX_VOICE_SAMPLE`. The voice id becomes
`cloned`. In settings, pass `voiceSample: { path, sha256 }` to `chatterboxSelection`; the digest makes a
replaced recording an error instead of silently changing the voice.

To move a cloned voice toward native pronunciation while keeping its sound, set `accentBlend` (0-1,
default 0; `--accent-blend` in `try_voice.py`). Judge it on several lines, not one: takes vary, and a low
blend can sound native on one sentence and not on the next.

### Named voices

`--voice ashraful` narrates in Ashraful's own voice, with `accentBlend` 0.65. It is used only when asked
for; the default voice does not change. Its settings are in `packages/cli/src/voices.ts`, but the
recording is private and **must never be committed: this repository is public**. Put it at
`~/.tutorialx/voices/ashraful.wav`, or set `TUTORIALX_VOICES_DIR` to the folder holding `ashraful.wav`.
The Chatterbox runtime and model are needed too. Without the recording the command stops and names the
missing path; it never falls back to another voice.

The recording stays on this machine. Clone only your own voice or one whose speaker agreed to it, and keep
recordings out of Git.

Things to know:

- **English only**, language `en-US`. A non-English video falls back to Kokoro or espeak-ng; an explicit
  `--voice chatterbox` with another language is an error.
- **No pace control.** Any pace other than 1 is rejected (`CHATTERBOX_PACE_UNSUPPORTED`) instead of being
  ignored, so the timeline stays truthful.
- **Pacing.** Chatterbox tends to rush (about 3.7 words a second measured). The worker slows a take that
  runs above 3 words a second, keeping its pitch, by at most 16 percent; each speech receipt records the
  `tempo` used.
- **No native word timing.** Captions rely on the WhisperX bridge when installed, else a measured
  proportional estimate recorded as `estimated-proportional`. Install WhisperX for accurate captions.
- **Speed.** On CPU it renders roughly 4-5x slower than real time, and each scene loads the model afresh
  (about 20 s of overhead). Use a CUDA device (`device: 'cuda'`) for long videos.
- **Watermark.** Chatterbox embeds an inaudible Resemble Perth watermark in all audio it generates. It is
  left enabled.
- **Long text.** The worker splits a scene on sentence ends into chunks of up to about 280 characters and
  joins them with a short pause, because quality drops on long passages. The seed is derived from the
  text, so the same request renders the same audio.

Diagnostics (all non-secret, permanent, with remedies): `CHATTERBOX_MODEL_MISSING`,
`CHATTERBOX_MODEL_DIGEST_MISMATCH`, `CHATTERBOX_RUNTIME_UNAVAILABLE`, `CHATTERBOX_RUNTIME_INCOMPATIBLE`
(wrong chatterbox-tts version or requested device missing), `CHATTERBOX_VOICE_SAMPLE_MISSING`,
`CHATTERBOX_VOICE_SAMPLE_CHANGED`.

## Doctor and capabilities

`tutorialx doctor` registers the selected local voice provider (no installation, no synthesis) and
checks the `espeak-ng` executable / Python on `PATH`, configuration validity, and provider readiness.
`capabilities` lists `espeak-ng`, `kokoro`, and `chatterbox` with an installed flag based only on `PATH` and file
existence. Programmatic composition uses `localSpeechRegistration(selection, options)` with
`wireProviders`.

## Try it end to end

```sh
pnpm build
node examples/narration/local-speech.mjs espeak-ng examples/narration/local-speech.json /tmp/narration-out
# or: ... kokoro examples/narration/local-speech.json /tmp/narration-out /path/to/Kokoro-82M
```

Writes per-scene WAVs, a combined `narration.wav`, SRT/WebVTT from the shared caption builder, and,
when `ffmpeg` exists, a `preview.mp4` (solid background plus narration) to confirm audio and caption
timing. Conformance tests live in `tests/conformance/local-speech.test.ts`; the real espeak-ng
smoke skips cleanly when the executable is absent.

## Limits

- Kokoro and Chatterbox synthesis have not been exercised against real model weights in CI; their tests
  inject the worker boundary. Run the example (Kokoro) or a short `video create` (Chatterbox) with your
  model directory to verify your installation. `examples/narration/local-speech.mjs` needs native word
  timing, so it does not support Chatterbox.
- Both adapters write only the measured WAV and manifest into the authorized attempt directory.
- Voice quality and pronunciation of product names should be auditioned before a long run.

## In the worker

The worker's `speech` stage uses the job's selected voice provider (`--voice espeak-ng|kokoro|chatterbox|google` in
`tutorialx video create`), synthesizes one segment per scene, and writes
`work/speech/<attempt>/speech-receipts.json` with provider, request digest, characters, duration, native
or estimated word timing, and actual/estimated cost. Word timing comes from the provider when native,
else from an installed WhisperX bridge, else it is proportional to the measured audio and recorded as
`measured-proportional`.
