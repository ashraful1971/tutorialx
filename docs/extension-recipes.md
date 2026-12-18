# Extension recipes: voice, renderer, and storage

Adding a provider means adding code in an adapter or an example package and registering it at a composition root. It must not require editing `@tutorialx/core` stage logic. Every recipe has the same shape:

1. Implement the port from `@tutorialx/contracts` (`VoiceProvider`, `RendererProvider`, `StorageProvider`) with a truthful `ProviderDescriptor`: exact `id`/`version`, JSON configuration schema, capabilities, runtime dependencies, execution semantics, and pricing (`free` must estimate exactly zero).
2. Validate configuration strictly; report readiness without side effects; never trigger a download or login in a constructor.
3. Return only schema-valid results and inspect produced bytes before returning them.
4. Register it with `wireProviders` in a composition root. Negotiation with `selectProvider` must succeed for supported plans and block (before production) for unsupported ones.
5. Pass `inspectProviderConformance` plus responsibility-specific tests. Report any live integration you could not run.

## Voice

[`examples/providers/recorded-voice.ts`](../examples/providers/recorded-voice.ts) is the worked voice example ([guide](../examples/providers/README.md)). Real backends keep SDK/model work in an adapter, declare `languages`, `voice:*` controls and `timing:word` only when verified, and return measured audio (duration, sample rate, channels) with provenance. Missing word timing means captions need an alignment provider.

## Renderer

[`packages/adapters/src/render/remotion.ts`](../packages/adapters/src/render/remotion.ts) is the in-repo case study ([guide](remotion-rendering.md)): it adds a second renderer by consuming the same `RenderRequest` (approved plan, timeline, staged assets, captions), advertising only the common primitives it supports, rejecting custom scenes before production, verifying output with FFprobe, and accepting output atomically. Reuse `resolveBrandedLayout` for safe regions instead of duplicating layout policy. Keep the runtime optional: never add it to a base `package.json`, never download browsers implicitly.

## Storage

[`examples/providers/directory-storage.ts`](../examples/providers/directory-storage.ts) is a complete 190-line `StorageProvider` with atomic put (link, never overwrite), SHA-256 results, size limits, contained keys, ranged reads, and paginated listing. [`tests/conformance/directory-storage.test.ts`](../tests/conformance/directory-storage.test.ts) wires it with `wireProviders`, negotiates it through `selectProvider`, runs the common harness, and exercises conflicts, oversized and escaping writes, symlink reads, and removal. The provider and its tests import only package-root exports; no core file changed. An S3-style backend follows the same shape but must reject laptop-only `local` references on remote workers.

## Template and quality extensions

See [template recipes](template-recipes.md) for maintained templates and [contract evolution](contract-evolution.md) for compatibility notes when a public contract changes.

## Bundle-based device transfer

Move a job between devices with [bundles](bundles.md), never by syncing `.tutorialx/` or SQLite files.

## M3 evidence

`tests/portability/m3-gate.test.ts` shows at the lineage level that a caption-style regeneration re-runs only `composition`, `render`, `quality`, and `delivery`, that swapping HyperFrames for Remotion re-runs only `render` and its consumers, and that swapping the voice provider never touches capture. `tests/render/remotion.test.ts` renders one shared approved request through both renderer adapters (a live Remotion render when its optional runtime is configured). `tests/portability/` covers bundle round trips and tamper cases, cleanup, backups, and migrations. This is not a recorded end-to-end production; the M2 integration gate (task 11.6) and persistent-worker proof (group 12) are separate.
