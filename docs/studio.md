# The studio: one request in, a finished video out

`tutorialx video make` runs a full production crew. You give a topic; it returns a finished video, its
subtitles, a thumbnail, upload text, and one page that explains what was made and why.

```sh
tutorialx video make --topic "Why do planes fly at around 35,000 feet?" --workspace ./planes
```

Read `studio/overview.html` in the workspace first. To change something, say it in your own words:

```sh
tutorialx video revise --workspace ./planes --feedback "The intro is slow, and make the colours darker"
```

Only the scenes your note touches are redone. An interrupted run continues when you repeat the command.

## What you need

- The tools in [full-video.md](full-video.md#what-you-need-installed). `make` checks for ffmpeg,
  ffprobe and a Chromium before it pays for any model call.
- A model: `ANTHROPIC_API_KEY`, or the signed-in `claude` command. `--crew auto` (default) prefers the key.
- A natural voice. Without [Chatterbox or Kokoro](local-speech.md) the built-in voice is used, which
  sounds robotic; the overview page says so when that happens.

## The crew

Each role decides one thing, gets only what it needs, and hands over one checked document. No role
approves its own work.

| Step | Role | Decides | Checked by |
| --- | --- | --- | --- |
| 1 | Producer | audience, message, format, length, music mood, success criteria | schema; your fixed choices must be kept |
| 2 | Researcher, then fact checker | which sourced facts may be used | the fact checker opens the sources; unsupported facts are dropped |
| 3 | Scriptwriter, then script editor | every spoken word | every number must be in the cited evidence; length and sentence limits; independent edit |
| 4 | Visual director | one look for the video, one idea per scene | contrast, fonts, and beats that match the narration |
| 5 | Motion designers (4 at a time) | how each scene looks and moves | safe markup, a real browser layout check, then the art critic |
| 6 | Art critic | whether a scene is good enough to render | scenes under 4 of 5 go back with notes, at most twice |
| 7 | Worker (no model) | voice, timing, sound effects, music, captions, mix | technical quality gate |
| 8 | Final reviewer | whether the cut meets the brief | must-fix notes send only those scenes back, once |
| 9 | Publicist | titles, description, hashtags | schema |
| on request | Post supervisor | the smallest set of edits that satisfies your note | the edits must still pass the script checks |

Roles, charters and model levels are in `packages/cli/src/studio/roles.ts`.

Motion is timed to the voice: a scene names phrases from its narration, and its animations start when
those words are actually spoken.

## Keeping cost down without lowering quality

- Checks that code can do never reach a model.
- A rejected answer is corrected from its specific faults; designs are corrected with small edits.
- Finished work is cached by content in `studio/cache`, so a rerun does not pay twice.
- The critic and the final reviewer see many frames on one sheet.
- The strongest model is used where taste decides; smaller ones where the task is narrow.
- `studio/ledger.jsonl` and the overview page show calls, tokens and cost per role.
- `--crew-budget-usd N` stops before the next call once a run is known to have spent that much. Calls
  already running still finish, so the total can end slightly above it.

`TUTORIALX_MODEL_BEST`, `TUTORIALX_MODEL_STANDARD` and `TUTORIALX_MODEL_FAST` replace the models. With
an API key, requests allow the provider's fallback model to answer when the first one wrongly declines.

## Your involvement

| You want | Use |
| --- | --- |
| Nothing until it is finished | `video make` |
| To approve the storyboard first | `video make --checkpoint plan`, then `video approve [--feedback "..."]` |
| To change a finished video | `video revise --feedback "..."` |
| The same rules for every video | `--house-style FILE` (plain text: tone, colours, things to avoid) |

`--title`, `--audience`, `--tone`, `--aspect`, `--target-seconds`, `--brand-color`, `--brand-name`,
`--materials`, `--url`, `--capture-script`, `--voice` and `--music` work as in `video create`. What you
set is fixed; what you leave out is chosen by the producer and listed as an assumption.

## Many videos

```sh
tutorialx video autopilot --queue topics.csv --output ./videos --max 1
```

`topics.csv` has a header row with `topic` and any of `title, audience, tone, aspect, targetSeconds,
materials, url, goal, voice, language` (materials separated by `;`). JSON arrays work too. A
`house-style.md` beside the queue applies to every video.

It is safe to run on a schedule, for example `0 6 * * *` in cron for one video a day: finished topics are
skipped, interrupted ones continue, one failure does not stop the rest, a failing topic is tried three
times, and two runs never share a folder. `index.html` in the output folder lists everything.

## Rendering

Designed videos render at 1920x1080 or 1080x1920, one scene at a time and several scenes at once
(three on a four-core machine). Unchanged scenes are taken from the last render, so a
revision takes a fraction of the first run.

## Safety of designed scenes

Designs are data, not trusted code. Only an allow-list of HTML, SVG and CSS passes: no scripts, links,
frames or outside addresses. Each scene's CSS is confined to that scene. Markup is checked when it is
designed and again when it is rendered.

## Limits

- Reviewers see frames, timings and measured loudness. They do not watch motion or listen. Do that once
  before you publish.
- The fact check lowers the risk of wrong claims; it does not remove it. Sources are on the overview page.
- Changing the music starts a new render of the whole video.
- Uploading is left to you.
