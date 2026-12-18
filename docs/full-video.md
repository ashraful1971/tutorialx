# Make a full video

TutorialX turns your materials and a topic into a narrated, captioned, quality-checked MP4. One
command does the whole path locally: it plans scenes, records any scripted browser flows, synthesizes
the narration, renders with HyperFrames, mixes audio, runs the technical quality gate, builds a review
pack, has an independent reviewer check it, and publishes an immutable delivery package.

## Quickstart (5 minutes of setup, about 2 minutes to render)

```sh
pnpm install --frozen-lockfile && pnpm build

# A folder with the things the video should show: images, text/markdown notes, optional music.
# Put a sidecar `<image name>.txt` next to an image to say what the narrator should say about it.
node packages/cli/dist/bin.js video create \
  --topic "A quick tour of the project dashboard" \
  --materials ./my-materials \
  --voice espeak-ng \
  --workspace ./my-video
```

The command prints where the finished package is:

```
output/landscape/package_<id>/
  video.mp4  subtitles.srt  subtitles.vtt  thumbnail.jpg  quality.json  attribution.txt  manifest.json
output/current.json            # pointer to the current package (immutable packages are never edited)
```

To see it work first, run the bundled demo (generates its own images and text):
`node examples/full-video/run.mjs ./demo-workspace`.

### What you need installed

| Need | Why | Check |
| --- | --- | --- |
| Node 22.13+ or 24, pnpm | build and run the CLI | `node -v` |
| `ffmpeg`, `ffprobe` | audio/video mux, quality checks, review frames | `ffmpeg -version` |
| A Chrome or Chromium | HyperFrames rendering (and browser capture) | set `TUTORIALX_CHROMIUM=/path/to/chromium` if it is not found |
| Network once | `npx hyperframes@0.9.70` downloads on first render; works offline once cached | |
| `espeak-ng` | the built-in local voice (robotic but free and offline) | `espeak-ng --version` |
| Playwright browsers | only for scripted browser capture | `npx playwright install chromium` or `PLAYWRIGHT_BROWSERS_PATH=...` |

`tutorialx doctor` reports what is missing.

## Choosing a voice

| `--voice` | Quality | Needs | Cost |
| --- | --- | --- | --- |
| `espeak-ng` (default) | robotic, clear | `espeak-ng` | free |
| `kokoro` | natural, local | Kokoro runtime + model, `--kokoro-model-dir DIR` (see [local speech](local-speech.md)) | free |
| `google` | natural, hosted | `GOOGLE_SPEECH_ACCESS_TOKEN` env var (short-lived OAuth token); `--budget-usd N` (default 1.00) | billed per character |

Hosted voices are denied unless the workspace policy allows spend. `video create` sets that ceiling
for you when it creates the workspace, with a budget equal to `--budget-usd`, and the worker refuses
to synthesize past it. The ceiling is fixed when a workspace is created, so choose `--voice google`
(or capture scripts) on the first run in a directory or use a fresh `--workspace`.

Word timing for captions comes from the provider when it has it, otherwise from the measured audio
(proportional by character; recorded as `measured-proportional` in `speech-receipts.json`). If the
optional WhisperX bridge is installed (`runtimes/speech/whisperx`) it aligns the final audio instead.
Caption timing is estimated in the first case: good enough to read along, not frame-exact.

## Your scenes instead of the draft

Without `--plan`, the draft is deliberately plain: a title scene, one scene per image (narrated from its
`.txt` sidecar, or "Here is <file name>."), one scene per paragraph of markdown/text materials, and an
outro. For editorial narration, write the scenes yourself (or have an agent do it) and pass them:

```sh
tutorialx video create --topic "..." --materials ./m --plan scenes.json --workspace ./my-video
```

`scenes.json` is an array of scene plans (id, title, narration, intent, evidenceIds, visual,
estimatedDurationUs, transition, variantFraming). `evidenceIds` must name evidence ids you supply; the
draft always provides `evidence_brief`. Image visuals use the file stem as `assetId`
(`settings_panel.png` is `settings_panel`).

## Recording a browser flow

Write a capture script and pass `--capture-script`. The worker runs approved actions in Chromium,
verifies each expected assertion, finalizes the recording, and turns it into a scene with a cursor, a
focus ring on the touched element, and callouts drawn in the composition.

```json
{
  "mutationTargets": ["http://127.0.0.1:4173/admin/settings"],
  "recipes": { "demo_reset": { "resetUrl": "http://127.0.0.1:4173/__fixture/reset", "tokenEnv": "DEMO_FIXTURE_TOKEN" } },
  "scenes": [{
    "id": "scene_settings_flow", "title": "Change the site title",
    "narration": "Open the settings page, type a new title, and save.",
    "target": "http://127.0.0.1:4173/admin/settings", "setupRecipeId": "demo_reset",
    "transition": "slide",
    "steps": [
      { "action": "navigate", "url": "http://127.0.0.1:4173/admin/settings", "expected": [{ "kind": "visible", "locator": { "by": "test-id", "value": "site-title" } }] },
      { "action": "fill", "locator": { "by": "label", "value": "Site title" }, "value": "Spring launch", "expected": [...] },
      { "action": "click", "locator": { "by": "role", "role": "button", "name": "Save changes" }, "expected": [...] }
    ]
  }]
}
```

Safety: every origin used becomes the workspace allow-list, and only `mutationTargets` may be changed by
clicks that submit data. Local loopback fixtures are accepted. A real site is only touched after you list
it. `recipes` reset a **loopback** fixture before recording (the token is read from the named environment
variable and never stored). Runnable example: `node examples/full-video/capture-demo.mjs ./capture-workspace`
(starts the repo's demo app, records the settings flow, narrates it). WordPress: the plugin fixture in
`tests/fixtures/wordpress-plugin` runs under `php -S 127.0.0.1:PORT tests/fixtures/wordpress-plugin/router.php`
and is captured with the same script format; see [browser capture](browser-capture.md).

Capture needs a Playwright Chromium. On hosts with only system ffmpeg, see "Sandboxes and CI" below.

## Music

`--music file.mp3` (or an audio file inside `--materials`) is looped under the narration at -18 dB and,
when ducking is on (default), compressed under the voice.

## Review and delivery

After rendering, the worker writes a review pack (`work/review/current/<variant>/pack.json`) built from the
**final video**: frames, clips, audio and transcript evidence per scene. Delivery requires a fresh review
by an actor other than the worker.

* Default `--reviewer local` runs the built-in mechanical reviewer (`tutorialx_local_reviewer`). It
  verifies objective properties only: frames are not blank, clips decode, narration is audible, the
  transcript matches the approved narration, capture evidence exists. It marks masking
  `inconclusive` when masks are used and says what it could not judge. It is **not** an editorial or
  accessibility review.
* `--reviewer external` stops with `review-needed` and prints the brief files. A human or agent submits
  a result with `job.submit` (`kind: "review"`) under its own actor id, then you run
  `tutorialx video finish --job JOB_ID --workspace ./my-video`.
* If the reviewer fails the pack with findings that `planRepair` can act on, the worker reruns the
  affected stages (bounded by the policy's `maxRepairs`, default 2) and asks for a fresh review.
  Exhausted repairs leave the job needing attention instead of publishing. Repair reruns the same
  approved inputs; it does not rewrite your plan.

## Doing it step by step

`video create` drives public actions: `workspace.init`, `job.create`, `source.create`, `job.submit`
(research, plan), `plan.approve`, `job.run`, `worker run --once`, a `job.submit` review, `job.export`, and
`worker run --once` again. You can run each yourself (see [quickstart](quickstart.md) and the
[action protocol](action-protocol.md)); `examples/full-video/supplied-audio.mjs` shows the supplied-audio
path with hand-made narration files and word timings, which still works and needs no speech engine.

### Stages

`capture` -> `speech` -> `ingest` -> `timeline` -> `render` -> `finalize` -> `quality` -> `review` ->
`deliver`. Capture and speech are skipped when the plan has no browser scenes or the voice is supplied.
Each stage is a fenced attempt with its input digest recorded; unchanged stages are reused on restarts.
Quality gates: decode, stream layout, loudness (-16 LUFS, true peak below -1 dBTP), unplanned
blank, frozen or silent intervals, caption timing. Intentional holds (static scenes, a page resting
after an action) are declared by the timeline.

## Sandboxes and CI

| Variable | Purpose |
| --- | --- |
| `TUTORIALX_HYPERFRAMES` | HyperFrames executable; default `npx --yes hyperframes@0.9.70`. |
| `TUTORIALX_FFMPEG`, `TUTORIALX_FFPROBE` | Override the media tools. |
| `TUTORIALX_CHROMIUM` | Browser for Playwright capture when it is not in Playwright's cache. |
| `PLAYWRIGHT_BROWSERS_PATH` | Playwright browser cache (needs `ffmpeg-*/ffmpeg-linux`, see below). |
| `GOOGLE_SPEECH_ACCESS_TOKEN` | Token for `--voice google`. |
| `TUTORIALX_MEDIA_E2E=1` | Enable the real-media gate in `tests/worker/full-video.e2e.test.ts`. |
| `TUTORIALX_WORKER_FAULT` | Failure injection: `<stage>:running`, `:before-accept`, `:after-accept` kills the worker. |

Playwright expects its own ffmpeg build at `$PLAYWRIGHT_BROWSERS_PATH/ffmpeg-*/`. On a host with only
system ffmpeg, create a private directory with `chromium-*` and `chromium_headless_shell-*` symlinks and
an `ffmpeg-1013/ffmpeg-linux` wrapper that execs `/usr/bin/ffmpeg`.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `POLICY_DENIED` on `job.create` | The workspace policy ceiling does not allow what you asked (hosted voice, a capture origin). Use a new `--workspace`, or pass the flags on the first run. |
| `VOICE_LOCAL_ONLY_POLICY` / `VOICE_BUDGET_EXCEEDED` | A priced voice was refused; raise `--budget-usd` on a new workspace. |
| `GOOGLE_SPEECH_CREDENTIAL_MISSING` | Export `GOOGLE_SPEECH_ACCESS_TOKEN`. |
| Missing espeak-ng | Install it (`apt-get install espeak-ng`, `brew install espeak-ng`) or choose another voice. |
| `CAPTURE_*` errors | Read the step id in the message: an expected assertion failed, the origin is not allowed, or Chromium was not found (`TUTORIALX_CHROMIUM`). |
| `QUALITY_GATE_FAILED` + `UNEXPECTED_*` interval | The video had an unplanned blank/frozen/silent stretch; `work/quality/*.json` lists ranges and scene ids. Add narration or shorten dwell times. |
| Job stays `waiting/approval` | It is waiting for review and export; the default reviewer does this automatically. With `--reviewer external`, submit the review, then `video finish`. |
| First render is slow | `npx hyperframes@0.9.70` is downloading; later runs reuse the cache. |

## Honest limits

* The draft planner is mechanical; the quality of the narration is the quality of your text. Use `--plan`.
* `espeak-ng` sounds robotic. Kokoro and Google are implemented and unit/fixture-tested, but not verified
  against live weights or the live Google service in this repository's automated runs.
* The built-in reviewer is mechanical. Treat its pass as "technically sound", not "good".
* Timing for word-less providers is proportional to the measured audio, not forced alignment.
* Overlays (cursor, focus ring, callouts, transitions) are CSS animations in script-free HyperFrames
  HTML: simple but deterministic. No GSAP or custom animation libraries.
* Only the local worker exists: one machine, one job at a time per worker.
* Capture covers a single page-flow per scene; no file uploads, drag and drop, or multi-tab flows.
