# Spana Quality & Performance Memory

Standing context for automated quality, Effect v4, and performance passes on `wezter96/spana`.

## Golden Patterns

- **Effect v4 Core:** Prefer `Effect.orElseSucceed`, `Effect.catchIf`, `Effect.ignore`, `Effect.undefined`, `Result.isSuccess`/`Result.isFailure`, and `Predicate.isTagged` over manual `_tag` checks or verbose `Effect.catch` blocks. Always provide a `catch` handler on `Effect.tryPromise`.
- **In-Page DOM Runtime (`packages/spana/src/channels/dom-channel.ts`):**
  - Fast-path visibility checks through native `Element.prototype.checkVisibility({ visibilityProperty: true })` / `{ opacityProperty: true }` before falling back to `getComputedStyle()` (preserving `display: contents` fallback).
  - Keep `collectRoots` cached per Document/ShadowRoot via `WeakMap` + `MutationObserver` with synchronous `takeRecords()` + `Element.prototype.attachShadow` invalidation so negative checks stay O(1).
  - Pre-compile selector specs (`compileSpec`/`matchCompiledSpec`) outside candidate loops.
- **Direct CDP Channel (`packages/spana/src/channels/cdp-client.ts` & `cdp-browser.ts`):**
  - Track main frame default `executionContextId` per session so `evaluateOnce` scopes `Runtime.addBinding` to the single context (no iframe broadcast, no `w.frames` sweep, no `Runtime.removeBinding`).
  - Pipeline independent CDP commands (`configureSession`, `pressKey`, `mouseDown`, `longPressAtCoordinate`, OOPIF attach) via `Promise.all` over the ordered WebSocket.
  - Run multi-frame `waitForHidden` checks concurrently and reuse top viewport dimensions from `buildDomRevealScript` for framed action waits.
- **Native Hierarchy Parsing & Matching:** Keep `xml-tokenizer.ts` regex-free in per-character loops (`charCodeAt` + `indexOf`) and `element-matcher.ts` single-pass with pre-compiled matchers, verified by `*.law.test.ts`.

## Release & CI Invariants

- Full Chromium browser tests run across 6 CI shards in `.github/workflows/ci.yml`.
- npm publishing (`.github/workflows/release.yml`) is hard-gated by `canary-gate` (`bun scripts/canary/verify.ts --rev=HEAD`), which requires an Ed25519-signed canary artifact created on `jarvis-linux` after live client runs.
- Docs (`https://spana.antonwester.se`) auto-deploy on `main` pushes touching `apps/docs/**` or `docs/**`.
