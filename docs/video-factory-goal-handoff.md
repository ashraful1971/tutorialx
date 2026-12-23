# Video factory goal: handoff for the next session

Read this first, then `AGENTS.md`, `docs/full-video.md`, `docs/implementation-handoff.md`, and
`openspec/changes/build-portable-video-production-system/tasks.md`. The note records the owner's goal,
what was verified so far, and a proposed order of work. **Re-check the gap against the current code
before building**: this note is a snapshot and may be stale.

## The goal (owner's words, condensed)

Turn TutorialX into a **hands-off video factory**. The owner acts as CEO/manager:

- Gives a topic or some content ("make a reel/tutorial/explainer about X").
- The system researches, plans, writes, designs, records or animates, narrates, edits, reviews, and
  revises on its own, using full AI power (Claude), the way a real production team would.
- Output is high quality, **unique, creative, and professionally edited**: animated, interesting,
  and interactive-feeling visuals (HyperFrames and/or Remotion), not generic templates.
- The owner only looks at the **plan** (to confirm it is what they wanted) and the **final cut**, then
  gives plain-language feedback ("make the intro punchier") that the system turns into targeted
  re-edits, like a human team would.
- Once ready, it runs in **autopilot** over many topics (batches, schedules) with no babysitting.

Formats wanted: tutorials, reels/shorts, explainers. English narration for now.

## Where things stand (verified in the previous session)

Done and working:

- The pipeline `video create` runs topic/materials -> script -> capture (Playwright) -> narration ->
  timeline/overlays -> render (HyperFrames; Remotion adapter exists) -> loudness/captions -> quality
  gate -> review pack -> immutable delivery package. Budgets, approval, recovery, lineage, and
  batches (CSV/JSON/agent topic lists, one job per topic) exist.
- **Chatterbox** is the default English voice when `TUTORIALX_CHATTERBOX_MODEL_DIR` (or
  `--chatterbox-model-dir`) is set; then Kokoro; then espeak-ng. It was chosen by the owner after
  auditioning Kokoro, Chatterbox, Qwen3-TTS, Dia, and Orpheus. See `docs/local-speech.md`. Commit
  `e236426`.
- Tests, typecheck, lint, boundaries, and schema checks pass. The only failures in this container are
  Playwright tests that need Chromium (`/opt/pw-browsers` was absent in that session).
- Tracker (`tasks.md`): 83 of 98 items done; open items are mostly gates, release prep, and cloud.

Known gaps and honest limits (also in `docs/full-video.md`):

- **Never run end to end with a real LLM writer and Chatterbox.** Real output quality is unproven.
- Visuals are templated; no diagram edge arrows; simple CSS-animation overlays only; no custom motion
  design per video.
- Topic-only videos are outlines or framing pieces, not researched explainers.
- The built-in reviewer is **mechanical only**; it cannot judge whether a video is good or on-brand.
- No mechanism that turns free-text owner feedback into targeted re-edits (repair loops exist for
  failed checks, not for taste).
- Agent runner for unattended work is partial (`tasks.md` 14.1, 14.5); no scheduler for "N videos a
  day".
- Chatterbox on CPU is about 4-5x slower than real time and reloads the model per scene; no word timing
  (needs WhisperX or falls back to an estimate). A GPU worker or a persistent model worker is needed
  for volume.
- No UI. The CLI and agent skill are fine for the owner and agents; a small approval page (plan
  approval, final-cut notes) would fit the "look at the plan and the final cut" workflow.

## Proposed order of work

1. **Prove one real video.** Run `video create` with a real LLM writer, Chatterbox, and a real topic
   (include a captured web flow and an asset-only reel). Watch the output frames and listen to the
   audio. Write down concretely what is weak. This sets the quality baseline and tests the real
   dependencies (HyperFrames, Chromium via `TUTORIALX_CHROMIUM`, ffprobe).
2. **Creative director stage.** An LLM step that produces a storyboard, visual language, hooks,
   pacing, motion style, and per-scene visual concepts, and can author new HyperFrames/Remotion
   scenes within the repo's safe-composition rules (see container isolation, `tasks.md` 16.4). Output
   is a plan the owner can approve.
3. **AI reviewer.** A fresh-context reviewer that inspects sampled frames, audio, captions, and
   pacing against a written quality rubric (hook, clarity, visual variety, brand fit), submits
   `job.submit kind=review` as a separate actor, and drives bounded automatic repairs.
4. **Feedback to edits.** Take the owner's plain-language notes on the final cut, map them to scenes
   or stages, and invalidate and re-run only what is affected (the lineage and selective-invalidation
   machinery already exists).
5. **Research stage.** Sourced research with citations and fact checks so topic-only explainers are
   real explainers.
6. **Autopilot and scale.** Finish the headless agent runner, add a scheduler or queue front end
   ("topics in, videos out"), spending limits, and a GPU or persistent Chatterbox worker (or the
   self-hosted cloud setup).
7. **Optional UI.** Plan approval and final-cut feedback page.

> Update: steps 2 to 6 are built as `video make`, `video revise` and `video autopilot`; see
> [studio.md](studio.md). Still open: a GPU voice worker and an approval page (step 7).

## Working rules

- Follow `AGENTS.md`: commit as `Md. Ashraful <ashraful.coder@gmail.com>` (repo-local config), commit
  and push verified work after each milestone to the working branch, never force-push, no AI
  co-author trailer, no credentials, recordings, or generated personal videos in commits.
- Keep the repo's architecture: renderers, voices, and agents are providers behind contracts; no
  hidden model downloads; fixture-only coverage is never labeled live compatibility.
- Run `pnpm lint`, `pnpm typecheck`, `pnpm boundaries`, and `pnpm test` before committing. Update the
  docs that describe behavior you change.
- Be honest about quality: say what was actually run and watched.

## Environment notes

- Cloud container: 4 CPUs, no GPU, network allow-list. Hugging Face needed `huggingface.co`,
  `cas-server.xethub.hf.co`, and `us.aws.cdn.hf.co` allowed to fetch model weights.
- Chatterbox runtime: `cd runtimes/speech/chatterbox && uv sync --frozen --python 3.12`. The lock pins
  `setuptools<81` (the watermarker needs `pkg_resources`). Weights are the five files from
  `ResembleAI/chatterbox` in one directory.
- Model weights, the `.venv`, and audio samples are not in the repo and must stay out of commits.
