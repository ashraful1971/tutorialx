# Remotion rendering (optional)

`createRemotionRenderer` is a second renderer adapter proving that the renderer-neutral contracts are portable. It implements the common primitive subset only: `text`, `image`, `video`, `browser` capture (with focus zoom and mask regions), `diagram`, `cut`/`fade`/`slide` transitions, embedded captions, and timeline audio clips. A small maintained template pack (`remotion-pack.ts`, template IDs `tutorial_branded`, `explainer_branded`, `reel_branded`) draws props produced from the approved plan, timeline, staged assets, and caption track. Safe regions, title/content/caption regions, and focus crops come from the same `resolveBrandedLayout` core function used by the HyperFrames templates, so both adapters share layout policy.

## Install (optional, never a base dependency)

Remotion is not listed in any TutorialX `package.json`. Install the exact pinned version into a directory you choose and provide a Chromium you already trust:

```sh
mkdir -p ~/tutorialx-remotion && cd ~/tutorialx-remotion
npm init -y
npm install remotion@4.0.550 @remotion/cli@4.0.550 @remotion/bundler@4.0.550 @remotion/renderer@4.0.550 react@19 react-dom@19
```

Remotion would normally download its own browser on first render. TutorialX never allows that implicit download: `browserExecutable` is required (a Chromium or Chrome Headless Shell path), and `readiness()` reports `REMOTION_BROWSER_MISSING` otherwise. Remotion 4 bundles its own FFmpeg/compositor binaries through the npm install; FFprobe 6+ is still needed for output verification. Remotion has its own [license terms](https://www.remotion.dev/license) that may require a company license for commercial use; review them before enabling it.

```ts
const renderer = createRemotionRenderer(
  { quality: 'standard', maxOutputBytes: 2_147_483_648 },
  {
    workspaceId, settingsDigest, artifactRoot,
    runtimeDirectory: '/home/me/tutorialx-remotion',
    browserExecutable: '/usr/bin/chromium',
  },
);
```

Provider selection is `{ "id": "remotion", "version": "1.0.0", "config": {...}, "credentialRef": null }`. Switching an approved plan from `hyperframes` to `remotion` is a renderer/visuals change, so normal provider negotiation asks for renewed approval.

## Behavior

- The staged project lives in `output/.remotion-<attempt>-<purpose>/`; the pack and props are written from trusted code, assets are digest-verified, and the staged tree is fingerprinted (recorded as `templateDigest`) before the optional runtime's `node_modules` is linked in.
- Frame rate, size, and duration come from the approved timeline/variant, not from provider config. Config holds only `quality` (`draft`/`standard`/`high` map to CRF 28/23/18) and `maxOutputBytes`.
- Preflight stages the project and runs `remotion compositions` to prove the pack resolves. It never renders.
- Render writes a partial file, verifies it with FFprobe (video stream, duration, dimensions, rational frame rate, optional audio stream), hard-links it to its final name, and only then builds the manifest.

## Unsupported custom scenes fail before production

The descriptor does not advertise `visual:custom` or any `template:<id>` feature. `requirementsForPlan` always emits `visual:custom` and the exact `template:<id>` for a custom scene, so `inspectProviderCompatibility`/`selectProvider` report `UNSUPPORTED_FEATURES` and `CUSTOM_SCENE_PROVIDER` and return `blocked` or `needs-approval` before a paid or destructive call. As defense in depth, `planRemotionRender`/`preflight` also reject a plan containing a custom scene with `REMOTION_CUSTOM_SCENE_UNSUPPORTED`. TutorialX does not translate HyperFrames HTML into Remotion.

## Evidence

`tests/render/remotion.test.ts` renders one shared approved request (text, diagram, image, browser capture with focus and mask, voice audio, embedded captions) through both adapters when their optional runtimes are configured, and otherwise skips the live cases cleanly (HyperFrames then uses a recorded CLI runner):

```sh
TUTORIALX_TEST_REMOTION_RUNTIME=<dir with node_modules/.bin/remotion> \
TUTORIALX_TEST_CHROMIUM_HEADLESS_SHELL=<chrome-headless-shell> \
TUTORIALX_TEST_HYPERFRAMES=<hyperframes 0.9.70 binary> TUTORIALX_TEST_GSAP=<gsap.min.js> \
PRODUCER_HEADLESS_SHELL_PATH=<chrome-headless-shell> pnpm exec vitest run tests/render/remotion.test.ts
```

On 2026-12-18 in the Linux sandbox both real renders passed: Remotion 4.0.550 produced a 640x360, 30 fps, 2.0 s H.264 MP4 with an audio stream from the shared request (extracted frames showed the title, diagram, image, masked and zoomed capture, and captions); HyperFrames 0.9.70 rendered the repository fixture through its adapter with the same dimensions, frame rate, and codec. Limitation: the maintained HyperFrames fixture template is static (the repository has no HyperFrames generator from the timeline), so only shared geometry/format are compared across adapters, not pixels. The fixture's GSAP CDN script is replaced with a local copy for offline runs.
