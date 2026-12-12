# Effect-native iteration checklist

## Working agreement (2026-12-12)

- Start: `cc3f9330654fa2f9c6e0718f1ff4b4eec8d97eee`; one implementation writer.
- Stop starting changes by 15:30 UTC; hard stop 15:48:40 UTC (16:48:40 Europe/Rome).
- Preserve the Promise API, optimized engine, flow runner, tracing, reports, capability boundaries and debt/security gates. No npm publishing or force pushes.
- Experimental entry point: `spana-test/effect`; no separate package until its boundary is proven.
- Original implementation; Kurogo `1d7bc51caea3ca7538799164eff7c4a5a064c63d` is design inspiration only (see `benchmarks/kurogo/README.md`).

## Environment and actual checks

Cloud Linux x64; Bun 1.4.5 (a7733435c); Playwright Chromium/headless-shell revision 1255, 159.0.8154.6. Explicit `SPANA_HEADLESS_SHELL_PATH=/root/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell`. Locked workspace dependencies installed unchanged. Browser tests and benchmarks run serially, never concurrently.

Fresh sandbox initially lacked Git, Chromium libraries and `ps`; installed via HTTPS Debian repositories and Playwright's install-deps, retaining signature verification. First complete baseline with browser libraries: 1,224 pass, 19 skip, one environment failure (`ps` absent in pinned-shell process assertion); installed procps. Repaired full baseline: **1,225 pass, 19 skip, zero failures** (149.56 s). Baseline lint: zero warnings/errors; lint:debt 1,903 known hits/7 rules; Knip exit 0 with existing exported-symbol/type/configuration warnings; all eight workspace type checks passed. This is not a product regression or a weakened test.

## Priority / active task

- [x] Fix effectify runtime/type contract without eager async execution; synchronous helpers/unsubscribers, nested APIs, synchronous throws, async rejects, generic methods.
- [x] Build genuinely Effect-native operations over shared coordinator/raw driver, reusable selectors, environment services, Effect assertions and preserved tagged errors/causes (iteration 2, pending parent review/landing).
- [x] Scoped sessions/contexts: cleanup on interruption, body/acquisition failures, custom service injection and bounded concurrency tests.
- [x] Experimental entry export/build/type wiring and supported runner example (`docs/examples/effect-native.md`).
- [x] Refresh Fetch patterns on partial unroute.
- [ ] **ACTIVE:** Measure and improve waitForFunction polling, retaining explicit interval semantics and navigation retry behavior.
- [ ] Schema-validated evaluation; Effect-capable network/dialog handlers where supported.
- [ ] Reproducible semantic/overhead samples (microbenchmarks explicitly not whole-E2E results).
- [ ] Full gates per landed iteration: focused tests, lint, lint:debt, knip (record warning backlog), workspace check-types, complete tests.
- [ ] Reconcile fresh remote main; land only validated work, otherwise checkpoint a named branch with blockers.

## Architecture decisions

Compatibility adapter: known PromiseApp contract uses compile-checked exhaustive synchronous names/namespaces; arbitrary objects require an explicit async/sync/value contract. Preserve raw synchronous factory returns and Promise callbacks, rather than silently changing their API. Handwritten generic/overloaded PromiseApp signatures and runtime tests keep types honest. Frozen namespaces use a facade, method wrappers retain receiver/identity, errors preserve original causes.

Async return types are erased: deciding by calling a method would violate laziness and cannot preserve synchronous failures. The compatibility adapter needs explicit knowledge for ordinary Promise-returning methods; the new native API must not wrap PromiseApp back into Effect.

## Iteration 2: `spana-test/effect` (native entry)

Base: [`d3eabfb`](https://github.com/wezter96/spana/commit/d3eabfb730cd94fa53efb223e1afacb3956aeb92) (iteration 1 landed). Sole writer: worker session; uncommitted in `/tmp/spana` for parent review.

Design:

- `src/effect/session.ts`: `AppSession` service (`Context.Service`, static `make`/`layer`) = raw driver + shared `createCoordinator` + coordinator config + report recorder + a per-session `Semaphore` (`maxConcurrentActions`, positive safe integer, default 1). `scopedAppSession`/`appSessionLayer` acquire with `acquireRelease`; release marks the session closed and runs an interruptible, bounded (`releaseTimeoutMs`, default 5 s), logged close. `isolatedContext()` is scoped, web-driver-only (explicit `DriverError` naming the platform elsewhere). Closed sessions reject operations, re-checked after a permit is granted.
- `src/effect/operations.ts`: `navigate`, `currentUrl`, `tap`, `doubleTap`, `fill`, `clear`, `inputText`, `pressKey`, `getText`, `isVisible`, `evaluate` (returns `unknown`), `evaluateSchema` (Schema-decoded), `takeScreenshot`, `expectVisible`/`expectHidden`/`expectText`, reusable `locator()`. Each runs the shared coordinator/driver Effect directly (no `Effect.runPromise`, no PromiseApp), inside the same `Spana.<method>` driver span, `recordEffect` report step and semaphore. Errors are the coordinator's precise tagged unions.
- `src/effect/flow.ts`: `flow(name, config?, body)`; body requires `AppSession | FlowInfo | Scope`; custom services via `Effect.provide*` inside the body. One `ManagedRuntime` per flow (composition root), run with `ctx.signal`; `skipFlow` reports a runtime skip.
- Shared: `StepRecorder.recordEffect` (optional; Effect-native step: passed/failed/"interrupted", native step screenshot); `StepTimings` fiber reference with fiber-aware `timedPhase`/`addStepTimingEffect` (coordinator `attempts`); `resolveFlowUrl` extracted from `openLink`; `api/native-runtime.ts` registry (WeakMap) handing the runner's driver/config/recorder to native flows; optional `FlowContext.signal`.
- Engine: flow timeout aborts `ctx.signal`; bodies marked interruptible (native `flow`, compat `effectFlow`) are awaited (10 s grace) so finalizers finish before artifacts/teardown/next flow; Promise bodies are abandoned at the timeout as before.
- Packaging: `./effect` export + tsup entry. `vendor-effect-types.ts` gives the entry its own declaration closure under `dist/effect/types/` that imports the caller's `effect` (one Effect identity); main entries keep standalone vendored declarations.

Verification (actual):

- Focused: `src/api/effect-flow.test.ts` 28 pass (merged there to keep `no-test-code-in-src` debt flat): navigate/locate/act/assert, tagged errors, evaluateSchema, recorder parity vs Promise app (commands/status/selectors/errors, timings, call-site stack), span parity and nesting, concurrency bound 1 and 2, interrupted step, closed-session and queued-after-close rejection, partial acquisition and post-acquisition setup failure release, body failure/interruption release, failing and never-ending close, invalid bounds, flow services/FlowInfo/baseUrl, abort signal, skip, engine timeout waits for async finalizer then next flow passes, uncooperative Promise body still abandoned.
- Browser smoke (pinned headless shell 1255, direct CDP, serial, not committed: `/tmp/spana-i2-smoke/smoke.ts`): fill/tap/expectText/evaluateSchema, TextMismatchError and ElementNotFoundError, isolatedContext, report steps, 300 ms flow timeout finalizes before report and records `interrupted`, next flow passes.
- Consumer (packed tarball, real copies, separately installed `effect@4.1.7`, `vitest@5.0.0`, `@effect/vitest@4.1.7`, `/tmp/spana-i2-consumer2`): strict `tsc` (TypeScript 7, `skipLibCheck: false`, no paths) exit 0 incl. caller-implemented `RawDriverService`, `yield* new Spana.DriverError(...)`, `Effect<void, LocateError>` via `Effect.provide(SessionLive)`; vitest 2 pass with `it.live`.
- Gates: lint 0/0; lint:debt ok 1,160/7 rules; Knip exit 0 (backlog 65 exports / 67 types, no new); workspace check-types 8/8; package build ok; complete suite `bun test --isolate packages` **1,249 pass, 19 skip, 0 fail** (153.86 s; `/tmp/spana-i2-fulltest.log`). An earlier full run caught one scheduling-dependent assertion (remaining-ms text in the parity test), now normalized; 3 focused reruns stable.

Known limits: `it.effect`'s TestClock freezes coordinator polling (use `it.live` or `TestClock.adjust`). Pre-existing: main-entry vendored declarations are not assignable from a caller's own `effect` (distinct `NodeInspectSymbol` unique symbols), e.g. a caller-written driver typed via `spana-test`; the `./effect` entry avoids it. Running `vendor-effect-types.ts` twice without a rebuild empties `dist/vendor` (pre-existing non-idempotency; the new closure step itself is idempotent). Promise-backed driver calls still run to completion after interruption (no AbortSignal plumbing into drivers).

### Reconciliation before iteration 2 landing

Concurrent main advanced to `6dfb9ee59426c6652e954ed273a5fba19e8d81a0` (native lint plugin, parallel I/O, tightened gates). Retained all upstream changes: internal ScreenshotStepOptions stays internal; no Knip exceptions or rule/debt loosening. Reconciled final results: lint **0 warnings/0 errors, 297 rules**; lint:debt **237 hits/6 rules**; Knip **zero findings**; workspace types **8/8**; package build passed (Studio embedding skipped because the sandbox had no Studio build; native entry and declarations built); upstream lint-plugin tests **20 pass**; complete suite **1,249 pass, 19 skip, 0 fail** (157.71 s). Rebuilt native consumer with separately copied Effect package, no paths, skipLibCheck false: strict tsc exit 0, Vitest **2/2**. Promise-backed calls are explicitly not claimed cancellable; permits bound active fibers, not already-started noncancellable device calls.

## Completed iterations / commit links

Iteration 1 validated against concurrent main `0860a706d185281ab626ab851d3bba9bbd9581b7` (upstream assertion-removal refactor retained, including its real test fixtures). Focused adapter suite **9 pass**. Final complete suite **1,230 pass, 19 skip, zero failures** (149.73 s). Strict lint zero warnings/errors; debt ratchet **1,160 known hits/7 rules**, including one further unsafe-assertion reduction **34 → 33** from upstream's tighter baseline; Knip exit 0 with unchanged warning backlog; workspace checks **8 successful/8**. Request post/put/patch body+options, evaluate Promise unwrapping and mouse overloads exercised. No security or debt rules relaxed.

Compatibility limitation: known DriverError identity is preserved; other tagged failures are wrapped with the original value retained in cause. Native operations will preserve precise errors directly. Cause uses the installed Schema.Defect() codec. Inline contracts are weakly cached. Synchronous frame factories and Promise callbacks remain raw by design.

## Remaining gaps / blockers

No product blocker identified. Platform/opt-in skips are not verified platforms. Complete gates and measurements are required before landing.

## Iteration 3 — partial unroute (validated, pending commit)

- Refresh remaining patterns after actual removal; refresh all previously-enabled sessions and active tabs; skip no-ops; retain auth interception. No new frame/mobile interception capability is asserted.
- Focused deterministic suite **5 pass** (3 new regressions): RegExp-to-string narrowing/dedup, handler identity/no-op, existing popup sessions, final disable and auth retention. Full suite **1,252 pass, 19 skip, 0 fail** (155.36 s); lint 0/0 (297 rules), debt 237/6, Knip zero, workspace types 8/8.
- Actual before-source vs after-source microbenchmark: seven rotating-order rounds, 50 serial no-store fetches, 5 routed requests, semantic sum55 both. Pauses **50 → 5** every sample; median **130.03 → 100.63 ms** (**22.6% less time**, not whole-E2E). Reproduction and raw samples: `benchmarks/effect/README.md`.
- Native iteration landed: [85a053a](https://github.com/wezter96/spana/commit/85a053abd932d823a22599489867ca48586a3230).
