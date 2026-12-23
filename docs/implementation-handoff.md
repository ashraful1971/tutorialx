# Implementation handoff

Checkpoint: 2026-11-12. Active OpenSpec change: `build-portable-video-production-system` (spec-driven).

## Current state

32 of 98 tasks are complete: groups 1–5, task 6.1, tasks 7.1–7.2, and task 7.4. M1 is complete. This session pulled the other-device work at `d178f6b` before implementation.

The foundation now includes durable operation receipts and usage reservations, bounded retries/deadlines, cancellation accounting, public recovery inspection, a schema-backed CLI, operator-only approval, persisted execution requests, cursor events/artifact reads, recipe diagnostics, and a bundled managed Codex/Claude Code skill. The M1 gate installed four local package tarballs in a clean Linux arm64 Node 22.14.0 container with only read-only packages/script mounted. Both workspace styles retained app files, installed skills, accepted research/plans, and reloaded revision four at the approval wait. See `docs/quickstart.md` and `docs/verification/m1-foundation.json`.

Bounded text/Markdown/code/HTML/DOCX/PDF and media-metadata readers are implemented. Optional PDF extraction and real generated MP4/FLAC probing were exercised locally; temporary binaries and generated media are outside Git. Resolved recipe briefs, shared plan validation, derived production scripts/storyboards, and exact-revision approval are implemented without changing existing version-one schemas.

Rendering, live-verified synthesis, persistent workers, production quality gates, cloud execution, and checked video delivery remain unfinished. Verified browser recording is implemented with deterministic demo and WordPress fixtures. Accepted run/check/export requests are durable worker requests, not completed production. Do not archive or claim the complete change is implemented.

Validation: `pnpm check` passed (build, package/test type checking, lint, boundaries, 284 tests passed with one optional media case explicitly skipped, schema checks, and package audits). The optional reader case is exercised separately with `TUTORIALX_TEST_FFMPEG` / `TUTORIALX_TEST_FFPROBE`; its fixture uses actual generated H264/AAC MP4 and FLAC. Existing public schemas were compared structurally with the prior checkpoint and remain unchanged; new schemas are additive. Metadata migration three adds operation receipts while preserving previous history. See `docs/readers.md`, `docs/planning.md`, `docs/approval.md`, and `docs/operations.md` for scope and limits.

All three subagents reached the account usage limit during the next research/planning work. Their written code is preserved, but tasks 6.3 and 6.4 are **not complete**: additive research schemas and core evidence/task-pack helpers are groundwork, without finished public transport integration or the required full acceptance tests. Do not infer completion from exported helper names. Task 7.3 and later planning tasks have not been completed.

The user explicitly deferred real Google speech and WordPress integration testing: “i will test them later.” Keep those live-test criteria visibly pending; do not replace them with fixture-only claims or mark their tasks complete without the required evidence.

## Local production worker (added after the checkpoint above)

`tutorialx video create --topic ... --materials ...` is the friendly entry (`docs/full-video.md`): it drives the public actions and the local worker through capture (Playwright, scripted via `--capture-script`), speech synthesis (espeak-ng, Kokoro, Chatterbox, Google, or supplied audio with optional WhisperX alignment), ingest, timeline (cursor/focus/callout/transition overlays, optional music), HyperFrames render, loudness mux, caption export, the technical quality gate, a fresh-reviewer pack, and an immutable delivery package with `output/current.json`. Reviews are submitted as `job.submit kind=review` by an actor other than `tutorialx_worker`; the built-in `tutorialx_local_reviewer` is mechanical only. Bounded repair rounds (`policy.maxRepairs`) rerun invalidated stages. Code: `packages/cli/src/video.ts`, `packages/cli/src/worker/{capture,speech,overlays,review,production,engine}.ts`, `packages/cli/src/reviewer.ts`. Recovery drills: `docs/local-recovery.md#worker-recovery`.

## Continue on another device

```sh
git clone https://github.com/ashraful1971/tutorialx.git
cd tutorialx
pnpm install --frozen-lockfile
pnpm check
pnpm foundation:gate --container
```

Use Node 22.12+ in the Node 22 line, Node 24, or Node 26, and pnpm 11.25.0. SQLite on Node 22.12 requires `--experimental-sqlite`; the optional PDF runtime requires Node 22.13+. Docker is needed only for the clean-container gate. Core checks require no cloud credentials or Python. The HTTP source fixture needs local loopback access.

Use `.agents/skills/openspec-apply-change/SKILL.md`, read the active artifacts, and refresh `openspec instructions apply --change build-portable-video-production-system --json` before editing checkboxes. Resume at 6.2, then audit/finish the written 6.3–6.4 groundwork and remaining tasks. Preserve the unchecked live integration criteria deferred by the user.

## Ownership and recovery

Core owns policy and receives explicit effects through ports; adapters own filesystem, clocks/timers, subprocesses, network, and persistence. `createOperationExecutor` requires an injected runtime; the local adapter supplies `createNativeOperationRuntime`. Operation receipt completion/reconciliation accounts for charges but cannot accept stage artifacts. Preserve unknown charges, reconcile side effects before retry, and never treat asynchronous request acceptance as success.

SQLite is authoritative; readable job/plan files are projections or deliberate validated submissions. Every future delivery publisher must share `output/.current-delivery.lock` and check current revision/readiness. Invalidation tombstones precede metadata, so failures can hide an old delivery conservatively. Do not automatically steal abandoned locks or restore old ready pointers. Inspect authoritative state after ambiguous responses.

Repository-local author identity and commit/push requirements are in `AGENTS.md`. Keep private workspaces, credentials, sessions, recordings, and generated media outside Git. The bundled skill and authored verification reports are intentional distributable artifacts. Do not publish packages or containers without a separate release request.

## Portability and second renderer (2026-12-18)

Tasks 13.2-13.4 are implemented with executable evidence and 13.5 is partly done. See [Remotion rendering](remotion-rendering.md), [bundles, cleanup, backups, and migrations](bundles.md), and [extension recipes](extension-recipes.md).

- 13.2: `createRemotionRenderer` (optional runtime, pinned 4.0.550, explicit browser, no implicit download), a trusted template pack, and custom-scene rejection both at provider negotiation and preflight. A real Remotion render and a real HyperFrames render of the same shared request passed in the sandbox.
- 13.3: `exportJobBundle`/`inspectJobBundle`/`importJobBundle` plus `bundle.export`/`bundle.import` actions. Fail-closed secret detection, session/DB exclusion, checksummed closed format, plan history, remapped source roots, cleared leases (attempts archived, operations made uncertain), and approvals kept only from operator-trusted origins with matching digests.
- 13.4: `workspace.clean` (preview, then exact-digest apply), `workspace.backup` (VACUUM INTO), `workspace.migrate` (backup first, copy-verify-switch content relocation, nothing deleted).
- 13.5: extension and bundle documentation, a complete directory storage provider example with conformance tests, and lineage-level swap evidence. The task stays open because the M3 gate in its text (real swaps with zero new capture/TTS calls) needs the persistent worker (group 12) and local speech (13.1); the lineage-level test is not a recorded end-to-end run.

Known limits: bundles are directories (archive them yourself for transfer); stage attempts are archived rather than replayed because the repository only accepts a succeeded attempt under its live fence; a delivery pointer is not transferred.
