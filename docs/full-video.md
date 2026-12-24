# Make a full video

TutorialX turns your materials and a topic into a narrated, captioned, quality-checked MP4. One
command does the whole path locally: it plans scenes, records any scripted browser flows, synthesizes
the narration, renders with HyperFrames, mixes audio, runs the technical quality gate, builds a review
pack, has an independent reviewer check it, and publishes an immutable delivery package.

> For a finished, designed video from one request, use the crew: [`video make`](studio.md). This page
> covers `video create`, the simpler path, and the production steps both share.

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

Only `--topic` is required: with no materials you get a topic-only explainer, with `--url` the page is
explored and captured, and with `ANTHROPIC_API_KEY` set an LLM writes the narration.

```sh
node packages/cli/dist/bin.js video create --topic "Why caching matters" --workspace ./topic-video
ANTHROPIC_API_KEY=... node packages/cli/dist/bin.js video create --topic "..." --materials ./m --workspace ./v
node packages/cli/dist/bin.js video create --topic "Tour of the site" --url http://127.0.0.1:4173/ --goal "show pricing" --workspace ./v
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
| `espeak-ng` (fallback) | robotic, clear | `espeak-ng` | free |
| `chatterbox` (default when configured) | most expressive, local, English only | Chatterbox runtime + model, `--chatterbox-model-dir DIR` or `TUTORIALX_CHATTERBOX_MODEL_DIR` (see [local speech](local-speech.md)) | free |
| `ashraful` (only when asked for) | Ashraful's own voice with more fluent pronunciation, local, English only | as `chatterbox`, plus the private recording (see [named voices](local-speech.md#named-voices)) | free |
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

## How the script is written (the plan writer)

`video create` no longer needs a hand-authored plan. A **writer** turns the evidence-backed research
pack (your brief, materials, explored pages) into the scene plan: a hook, spoken narration per scene,
on-screen text, pacing, transitions, and a recap. The plan records which writer produced it (in the
plan `limitations`, in `<workspace>/.tutorialx/writer-report.json`, and in the `--json` result under
`writer` and `decisions`).

| `--writer` | What runs | Needs |
| --- | --- | --- |
| `auto` (default) | `anthropic` if `ANTHROPIC_API_KEY` is set, otherwise `offline` | |
| `offline` | the built-in deterministic writer; never calls a model | nothing |
| `anthropic` | Anthropic Messages API (model `claude-sonnet-5-6`, override with `TUTORIALX_WRITER_MODEL`) | `ANTHROPIC_API_KEY` |
| `claude-cli` | `claude -p`, prompt on stdin | the `claude` CLI, already signed in |
| `command:PROGRAM ARGS` | any command that reads one AgentTask JSON on stdin and prints one JSON result (same contract as the headless command runner) | your program |

All of them sit behind the `AgentRunner` port ([headless agents](headless-agents.md)); the generic
command and HTTP runners work as-is and the Anthropic and `claude -p` runners are thin prompt adapters.
The LLM prompt contains only bounded evidence extracts; the reply must be one JSON object matching the
`WriterOutput` schema (`tutorialx schema WriterOutput`).

**Checks on an LLM script** (strict, with up to two schema-correction retries in fresh context):
schema; first scene is the hook and the last the summary; narration is speakable (no markdown, URLs,
code; sentences at most 32 words, scenes at most 90 words); every scene cites evidence ids that exist in
the research pack; **every number in narration or on-screen text must appear in the cited evidence**;
image scenes name real images; diagram edges use real nodes. If the model never produces a valid
script, the offline writer takes over and the plan says `offline-fallback` and why.
By default an LLM script is also read by a second, fresh-context `reviewer` task whose narration
rewrites are accepted only if they pass the same checks (`--no-editorial-review` to skip).
These checks catch invented numbers and uncited scenes, **not every unsupported sentence**; read the
script (`plan.show`) before publishing anything that matters.

**The offline writer** is a rules-based planner, not a language model. It: strips markdown, code and
URLs (URLs are spoken as the host, "docs dot example dot com"); expands abbreviations and symbols
("e.g.", "&", "50%", "v2", "1st"); writes small counts as words; splits sentences longer than 28 words at
clause boundaries; adds respelling hints for acronyms and tool names (API, JSON, nginx...) that the voice
engine receives as pronunciations; groups text by headings into scenes (merging tiny sections, splitting
long ones at about 55 words); matches images to sections by file name or spreads them in natural
file order, narrating them from a sidecar `.txt` or a plain "Here is the settings panel."; adds step
connectors ("First, ... Next, ...") for bullet lists; paces scenes at 2.6 words per second; and writes
the hook, recap and sign-off in a tone chosen from `--tone` or the audience (`friendly`,
`professional`, `technical`, `energetic`). It never says anything that is not in your text.

**Topic only.** `video create --topic "..."` with no materials works. With an LLM writer you get a
written explainer limited to what the topic text says (the model has no sources, so it is told not to
state facts; expect a framing piece, not research). Offline you get a deliberately limited outline:
title card, an overview of the topic's phrases, a node diagram in the order they were named, "three
questions a full walkthrough would answer", and a recap that says to add source material. It explains
nothing beyond the topic words, and the plan says so.

### Hand-authored scenes (`--plan`) still work

```sh
tutorialx video create --topic "..." --materials ./m --plan scenes.json --workspace ./my-video
```

`scenes.json` is an array of scene plans (id, title, narration, intent, evidenceIds, visual,
estimatedDurationUs, transition, variantFraming) or simple drafts. No writer runs; the plan is labelled
`supplied-plan`.

## Defaults chosen for you

| Choice | Default | Override |
| --- | --- | --- |
| Voice | `chatterbox` if `--chatterbox-model-dir`/`TUTORIALX_CHATTERBOX_MODEL_DIR` is set and the language is `en-US`, else `kokoro` if `--kokoro-model-dir`/`TUTORIALX_KOKORO_MODEL_DIR` is set, else `espeak-ng` | `--voice`, `--voice-id` |
| Language | detected from the topic/materials (Latin text -> `en-US`; Bengali, Hindi, Arabic, Cyrillic, CJK scripts are recognised) | `--language` |
| Aspect | `portrait` when the topic says reel/short/TikTok/story/vertical, else `landscape` | `--aspect auto|landscape|portrait|both` |
| Tone | from the audience words | `--tone` |
| Music | none | `--music FILE`, or `--music auto` for a synthesized quiet ambient bed (plain, not a composed track) |
| Brand | built-in blue and sans-serif | `--brand-color #RRGGBB`, `--brand-name` |
| Thumbnail text | the title, at most eight words, is the hook card's headline (the thumbnail is a frame of that card) | `--title` |
| Images | natural file order, matched to sections by name; text files named like an image are its caption | name files accordingly |

Every automatic choice is listed in `decisions` in the JSON result.

## Exploring a page: `--url` and `--goal`

`--url https://example.com/ --goal "show pricing and features"` opens the page once in Chromium
(read-only), reads its headings, same-origin navigation links and search box, and proposes a capture
script of at most five scenes: an overview, up to two sections that match the goal (scroll to the
heading), and up to two linked pages (navigate to the same-origin URL). The page text becomes
evidence for the writer, so narration can cite it. Guardrails: only that origin is allowed; links named
like log out, sign in, delete, cart, pay, admin, password, register are never followed; nothing is clicked,
typed or submitted by default (so no mutation target is needed). `--capture-interactions` additionally
clicks the chosen links and types the goal's first keyword into a search box without submitting; that
declares the page a mutation target in the workspace policy, because the capture gate treats every
click or fill as potentially mutating. The proposal is heuristic: it finds what is on the page, not what
matters to your users. Prefer a hand-written `--capture-script` for anything important.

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
  transcript matches the approved narration, capture evidence exists, **on-screen text has contrast**
  (a luma-based estimate, warning), **on-screen text is short enough to read in the scene** (error),
  **narration is not too fast, not over 30 s on one visual, and not followed by long dead air**, caption
  cues and words fit a caption line (warning), and the decoded audio does not peak at full scale
  (warning). It marks masking `inconclusive` when masks are used and says what it could not judge. It is
  **not** an editorial or accessibility review.
* `--reviewer external` stops with `review-needed` and prints the brief files. A human or agent submits
  a result with `job.submit` (`kind: "review"`) under its own actor id, then you run
  `tutorialx video finish --job JOB_ID --workspace ./my-video`.
* **Repair changes the plan.** When the mechanical review fails on `SCENE_NARRATION_TOO_LONG` or
  `ONSCREEN_TEXT_TOO_DENSE`, `video create` (as the operator, within `maxRepairs`, default 2) writes a new
  plan revision: over-long narration is split at a sentence boundary into two scenes, dense on-screen text is cut
  to a headline of at most eight words and three short lines. It approves that revision, reruns the
  affected stages, and asks for a fresh review; the log and `decisions` say what changed. Other failures
  (blank frame, undecodable clip, silent audio, capture evidence) still go through the worker's
  stage-level repair, which reruns the affected stages with the same inputs: that fixes flaky renders
  but not systematic defects. Exhausted repairs leave the job needing attention instead of publishing.
  Not repaired automatically: voice pace, caption layout and the hold after narration are fixed
  constants of the worker, not per-job knobs.
* `--reviewer external` is the place for an editorial reviewer. Separately, the LLM *script* review
  (above) is a fresh-context `reviewer` task over the text, before anything is rendered; it cannot see
  frames or hear audio.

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

* **Quality statement.** With no LLM configured the narration is the quality of your text, tidied for
  speech: readable, correctly paced, never invented, but not summarised or explained. With an LLM writer
  the script is fluent and structured, grounded by mechanical checks (schema, citations, numbers) but
  not fact-checked: a sentence can still overreach its evidence. The Anthropic and `claude -p` runners are
  unit-tested with fake transports and have not been run against the live API in this repository's
  automated runs. Topic-only videos are outlines (offline) or framing pieces (LLM), not researched explainers.
* `espeak-ng` sounds robotic. Kokoro and Google are implemented and unit/fixture-tested, but not verified
  against live weights or the live Google service in this repository's automated runs. Chatterbox was run
  once against the real weights and locked runtime on CPU, outside the automated suite.
* The built-in reviewer is mechanical. Treat its pass as "technically sound", not "good". Contrast is
  estimated from luma, not computed per text pixel.
* URL exploration is a heuristic crawl of one page and two linked pages; it cannot log in, handle
  multi-step flows, or know what matters. Auto-derived narration for captured pages is templated from step
  names unless an LLM writer runs.
* Diagram scenes render nodes but the renderer does not draw edge arrows yet.
* Timing for word-less providers is proportional to the measured audio, not forced alignment.
* Overlays (cursor, focus ring, callouts, transitions) are CSS animations in script-free HyperFrames
  HTML: simple but deterministic. No GSAP or custom animation libraries. Writer `callouts` are kept as plan
  framing notes; they are not rendered on non-browser scenes.
* Only the local worker exists: one machine, one job at a time per worker.
* Capture covers a single page-flow per scene; no file uploads, drag and drop, or multi-tab flows.
