# Producing a full video locally

TutorialX turns approved plans into a checked MP4 with a local worker. The CLI records
what the operator approved; `tutorialx worker run` executes it: ingest assets and supplied
narration, build the timeline and captions, render with HyperFrames, mix and loudness-normalize
audio, burn or export captions, run the technical quality gate, and write the delivery files.
No hosted speech, video, or AI service is used.

## Try it

```sh
pnpm install --frozen-lockfile && pnpm build
node examples/full-video/run.mjs ./demo-workspace
```

The script generates two stills and espeak-ng narration with exact word timings, then drives only
public actions: `workspace.init`, `job.create`, `source.create`, `job.submit` (research and plan),
`plan.approve`, `job.run`, `worker run --once`, `job.export`, `worker run --once`. It finishes by
ffprobing the delivered file (about 80 seconds on a laptop; the first run downloads
`hyperframes@0.9.70` through `npx`).

Prerequisites: Node 22.13+ (or 24), `ffmpeg` and `ffprobe`, `espeak-ng` (demo narration only), and
a Chrome or Chromium that HyperFrames can find. HyperFrames loads no network resources for the
generated compositions, so rendering works offline once the package is cached.

### Sandboxes and CI

| Variable | Purpose |
| --- | --- |
| `TUTORIALX_HYPERFRAMES` | Path to a HyperFrames executable; default is `npx --yes hyperframes@0.9.70`. |
| `TUTORIALX_FFMPEG`, `TUTORIALX_FFPROBE` | Override the media tools. |
| `TUTORIALX_CHROMIUM` | Browser for Playwright capture when it is not in Playwright's cache. |
| `TUTORIALX_TEST_FFPROBE` | ffprobe used by capture tests (default `ffprobe`). |
| `TUTORIALX_MEDIA_E2E=1` | Enable the real-media gate in `tests/worker/full-video.e2e.test.ts`. |
| `TUTORIALX_WORKER_FAULT` | Failure injection: `<stage>:running`, `<stage>:before-accept`, or `<stage>:after-accept` kills the worker with SIGKILL at that point. |

Playwright expects its own ffmpeg build under `$PLAYWRIGHT_BROWSERS_PATH/ffmpeg-*/`. On a host that only
has system ffmpeg, create a private browsers directory with `chromium-*` and
`chromium_headless_shell-*` symlinks plus an `ffmpeg-1013/ffmpeg-linux` shell wrapper that execs
`/usr/bin/ffmpeg`, then run capture tests with `PLAYWRIGHT_BROWSERS_PATH` pointing at it and
`TUTORIALX_CHROMIUM` at the Chromium binary.

## Your own video

1. `tutorialx init`, then `job create` with overrides: variants, `voice`, and `captions`.
2. Put media files and a narration manifest inside the workspace and register them with
   `source create` (`kind: "media"` for images/video, `kind: "file"` for the manifest; `copy: false`).
3. Submit research and a plan (`job submit`, `kind: "research"` then `"plan"`), then
   `plan approve`.
4. `tutorialx action` with `job.run`, then `tutorialx worker run --once` (or leave
   `tutorialx worker run --watch` running; it keeps polling the durable outbox and survives CLI exits).
5. The job ends **waiting** (`delivery: needs-attention`) with a checked candidate in `work/`. Inspect
   it, then run `job.export` and the worker again to publish `output/<variant>/` and
   `output/current.json`. In an `autonomous` policy `job.run` publishes immediately.

### Asset ids

A plan's `assetId` (image/video visuals and `voice.assetId`) names a registered source. It matches
either the source id or the **file stem** of a registered file/media source, lower-cased with
non-alphanumerics turned into `_` (`assets/intro_image.png` is `intro_image`). Stems must be unique.
Stable names let the job's `overrides.voice.assetId` be chosen before any source exists.

### Narration manifest

```json
{ "segments": [
  { "sceneId": "scene_title", "path": "scene_title.wav",
    "words": [{ "text": "Welcome", "startUs": 0, "endUs": 400000 }] }
] }
```

Paths are relative to the manifest and must stay beside it. Audio must be decodable by ffprobe. A scene's
length is its narration plus a short tail, rounded up to 0.1 s; scenes without narration use the plan
estimate (or the video clip length). `words` is optional unless captions are requested; the worker never
invents caption timing, so captions without word timings fail with `CAPTIONS_ALIGNMENT_REQUIRED`.

### Stages and lifecycle

`ingest` -> `timeline` -> `render` -> `finalize` -> `quality` -> `deliver`. Each stage is a fenced attempt
with its input digest recorded; unchanged completed stages are reused on later requests and restarts.
Quality gates: decode, stream layout, loudness (-16 LUFS stereo, true peak below -1 dBTP), and
unplanned blank, frozen, or silent intervals. A failed gate fails the job; nothing is delivered.

## Recovery and cancellation

See [local recovery](local-recovery.md#worker-recovery). `examples/full-video/drills.mjs recover|cancel`
reproduces a killed worker and a mid-render cancellation against the real renderer.

## Current limits

- Visuals: text/title, image, video, and diagram scenes. Browser capture scenes (Playwright) and custom
  provider visuals fail with `CAPTURE_UNAVAILABLE` / `CUSTOM_VISUAL_UNSUPPORTED`; the Playwright
  provider and WordPress fixtures exist in `@tutorialx/adapters` but are not wired into the worker.
- Narration is supplied WAV audio. Speech synthesis and alignment providers are not wired.
- Transitions render as cuts; focus and callout overlays are not drawn; music is not mixed.
- Publication is the operator's `job.export`; fresh-reviewer packs and `commitCurrentDelivery` are not
  yet part of the worker, and `output/current.json` is a simple manifest rather than the immutable
  delivery-package contract.
