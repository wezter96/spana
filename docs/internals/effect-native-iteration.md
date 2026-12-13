# Effect-native iteration checklist

## Working agreement (historical, 2026-12-12)

Iterations 1–4 ran under the agreement below, including its same-day time box (now historical); iteration 5 (2026-12-12/13, in a cloud sandbox independent of the user's machine) continued the finite backlog under the same constraints: no npm release, no engine rewrite, one implementation writer, review checkpoints on a named branch before main.

- Start: `cc3f9330654fa2f9c6e0718f1ff4b4eec8d97eee`; one implementation writer.
- Historical time box for that session: stop starting changes by 15:30 UTC; hard stop 15:48:40 UTC (16:48:40 Europe/Rome).
- Preserve the Promise API, optimized engine, flow runner, tracing, reports, capability boundaries and debt/security gates. No npm publishing or force pushes.
- Experimental entry point: `spana-test/effect`; no separate package until its boundary is proven.
- Original implementation; Kurogo `1d7bc51caea3ca7538799164eff7c4a5a064c63d` is design inspiration only (see `benchmarks/kurogo/README.md`).

## Environment and actual checks

Cloud Linux x64; Bun 1.4.5 (a7733435c); Playwright Chromium/headless-shell revision 1255, 159.0.8154.6. Explicit `SPANA_HEADLESS_SHELL_PATH=/root/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell`. Locked workspace dependencies installed unchanged. Browser tests and benchmarks run serially, never concurrently.

Fresh sandbox initially lacked Git, Chromium libraries and `ps`; installed via HTTPS Debian repositories and Playwright's install-deps, retaining signature verification. First complete baseline with browser libraries: 1,224 pass, 19 skip, one environment failure (`ps` absent in pinned-shell process assertion); installed procps. Repaired full baseline: **1,225 pass, 19 skip, zero failures** (149.56 s). Baseline lint: zero warnings/errors; lint:debt 1,903 known hits/7 rules; Knip exit 0 with existing exported-symbol/type/configuration warnings; all eight workspace type checks passed. This is not a product regression or a weakened test.

## Priority / active task

- [x] Fix effectify runtime/type contract without eager async execution; synchronous helpers/unsubscribers, nested APIs, synchronous throws, async rejects, generic methods.
- [x] Build genuinely Effect-native operations over shared coordinator/raw driver, reusable selectors, environment services, Effect assertions and preserved tagged errors/causes (iteration 2, landed [`85a053a`](https://github.com/wezter96/spana/commit/85a053abd932d823a22599489867ca48586a3230)).
- [x] Scoped sessions/contexts: cleanup on interruption, body/acquisition failures, custom service injection and bounded concurrency tests.
- [x] Experimental entry export/build/type wiring and supported runner example (`docs/examples/effect-native.md`).
- [x] Refresh Fetch patterns on partial unroute.
- [x] Measure and improve waitForFunction polling, retaining explicit interval semantics and navigation retry behavior.
- [x] Schema-validated evaluation (decode inside the recorded step); scoped Effect-native route and dialog handlers on web drivers (iteration 5).
- [x] Reproducible semantic/overhead samples (microbenchmarks explicitly not whole-E2E results): `benchmarks/effect/README.md`.
- [x] Full gates per landed iteration: focused tests, lint, lint:debt, knip, workspace check-types, complete tests, package build, packed consumer, browser smoke.
- [x] Reconcile fresh remote main; land only validated work, checkpointing a named branch first (`wip/effect-handlers`).
- [x] Finite cancellation audit with documented external limits (below). No further backlog items in this plan.

## Architecture decisions

Compatibility adapter: known PromiseApp contract uses compile-checked exhaustive synchronous names/namespaces; arbitrary objects require an explicit async/sync/value contract. Preserve raw synchronous factory returns and Promise callbacks, rather than silently changing their API. Handwritten generic/overloaded PromiseApp signatures and runtime tests keep types honest. Frozen namespaces use a facade, method wrappers retain receiver/identity, errors preserve original causes.

Async return types are erased: deciding by calling a method would violate laziness and cannot preserve synchronous failures. The compatibility adapter needs explicit knowledge for ordinary Promise-returning methods; the new native API must not wrap PromiseApp back into Effect.

## Iteration 2: `spana-test/effect` (native entry)

Base: [`d3eabfb`](https://github.com/wezter96/spana/commit/d3eabfb730cd94fa53efb223e1afacb3956aeb92) (iteration 1 landed). Landed as [`85a053a`](https://github.com/wezter96/spana/commit/85a053abd932d823a22599489867ca48586a3230) after parent review.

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

Known limits: `it.effect`'s TestClock freezes coordinator polling (use `it.live` or `TestClock.adjust`). Pre-existing: main-entry vendored declarations are not assignable from a caller's own `effect` (distinct `NodeInspectSymbol` unique symbols), e.g. a caller-written driver typed via `spana-test`; the `./effect` entry avoids it. Running `vendor-effect-types.ts` twice without a rebuild empties `dist/vendor` (pre-existing non-idempotency; the new closure step itself is idempotent; fixed in iteration 5). Promise-backed driver calls still run to completion after interruption (no AbortSignal plumbing into drivers).

### Reconciliation before iteration 2 landing

Concurrent main advanced to `6dfb9ee59426c6652e954ed273a5fba19e8d81a0` (native lint plugin, parallel I/O, tightened gates). Retained all upstream changes: internal ScreenshotStepOptions stays internal; no Knip exceptions or rule/debt loosening. Reconciled final results: lint **0 warnings/0 errors, 297 rules**; lint:debt **237 hits/6 rules**; Knip **zero findings**; workspace types **8/8**; package build passed (Studio embedding skipped because the sandbox had no Studio build; native entry and declarations built); upstream lint-plugin tests **20 pass**; complete suite **1,249 pass, 19 skip, 0 fail** (157.71 s). Rebuilt native consumer with separately copied Effect package, no paths, skipLibCheck false: strict tsc exit 0, Vitest **2/2**. Promise-backed calls are explicitly not claimed cancellable; permits bound active fibers, not already-started noncancellable device calls.

## Completed iterations / commit links

- Iteration 1 (compatibility adapter): [`d3eabfb`](https://github.com/wezter96/spana/commit/d3eabfb730cd94fa53efb223e1afacb3956aeb92).
- Iteration 2 (native entry): [`85a053a`](https://github.com/wezter96/spana/commit/85a053abd932d823a22599489867ca48586a3230).
- Iteration 3 (partial unroute): [`ef777aa`](https://github.com/wezter96/spana/commit/ef777aacde1c4cffd88fed16db08e84bff17fb1f).
- Iteration 4 (shared predicate waiter): [`1632fd5`](https://github.com/wezter96/spana/commit/1632fd53ff40a0bf5d01150d8bf155008e82db01).
- Iteration 5 (handlers, overhead, cancellation audit): the commit that adds its section below,
  reviewed on branch `wip/effect-iteration5`.

Iteration 1 validated against concurrent main `0860a706d185281ab626ab851d3bba9bbd9581b7` (upstream assertion-removal refactor retained, including its real test fixtures). Focused adapter suite **9 pass**. Final complete suite **1,230 pass, 19 skip, zero failures** (149.73 s). Strict lint zero warnings/errors; debt ratchet **1,160 known hits/7 rules**, including one further unsafe-assertion reduction **34 → 33** from upstream's tighter baseline; Knip exit 0 with unchanged warning backlog; workspace checks **8 successful/8**. Request post/put/patch body+options, evaluate Promise unwrapping and mouse overloads exercised. No security or debt rules relaxed.

Compatibility limitation: known DriverError identity is preserved; other tagged failures are wrapped with the original value retained in cause. Native operations will preserve precise errors directly. Cause uses the installed Schema.Defect() codec. Inline contracts are weakly cached. Synchronous frame factories and Promise callbacks remain raw by design.

## Remaining gaps / blockers

No product blocker. Platform/opt-in skips are not verified platforms. The limits listed under
iteration 5 are external constraints (Promise-backed driver calls cannot be cancelled), not open
work items in this plan.

## Iteration 3 — partial unroute (landed [`ef777aa`](https://github.com/wezter96/spana/commit/ef777aacde1c4cffd88fed16db08e84bff17fb1f))

- Refresh remaining patterns after actual removal; refresh all previously-enabled sessions and active tabs; skip no-ops; retain auth interception. No new frame/mobile interception capability is asserted.
- Focused deterministic suite **5 pass** (3 new regressions): RegExp-to-string narrowing/dedup, handler identity/no-op, existing popup sessions, final disable and auth retention. Full suite **1,252 pass, 19 skip, 0 fail** (155.36 s); lint 0/0 (297 rules), debt 237/6, Knip zero, workspace types 8/8.
- Actual before-source vs after-source microbenchmark: seven rotating-order rounds, 50 serial no-store fetches, 5 routed requests, semantic sum55 both. Pauses **50 → 5** every sample; median **130.03 → 100.63 ms** (**22.6% less time**, not whole-E2E). Reproduction and raw samples: `benchmarks/effect/README.md`.

## Iteration 4 — shared predicate waiter (landed [`1632fd5`](https://github.com/wezter96/spana/commit/1632fd53ff40a0bf5d01150d8bf155008e82db01))

`smart/wait-for-function.ts` is shared by Promise and native `waitForFunction`: Effect Clock monotonic timing, serial evaluations, fast 25 ms startup slots then aligned100ms cadence, explicit fixed interval preserved, finite timing validation, overall timeout includes hanging evaluation, navigation retry with preserved cause, other errors retained, no post-interruption host probes. Native path has no PromiseApp boundary; the Promise API retains its one existing unchecked generic evaluation boundary (no new unsafe assertion debt).

Seven new deterministic regressions (Effect TestClock) cover timing policy, non-overlap, drift, explicit cadence, transient/nontransient errors, hanging predicate, interruption, zero/invalid timing, generic arguments and Promise/native semantic parity. Focused API suite **35 pass**. Complete suite **1,259 pass, 19 skip, 0 fail** (155.00 s); lint0/0, debt237/6, Knip0, workspace types8/8.

Measured final-policy browser samples: 5/25 ms predicates **~103 → ~26.7 ms** (~74% less), 70ms **103.34 →76.68ms**, 250ms **306.88→302.11ms**,750ms **817.18→802.24ms**. Counts2→2,2→2,2→4,4→7,9→12 respectively; explicit100ms control remains near old behavior. Initial continuously-ramped design regressed the750ms case and was rejected; raw prototype/final samples and caveats retained under `benchmarks/effect`. Not whole-E2E results.

## Iteration 5 — scoped handlers, overhead, cancellation audit

Base: [`17c791d`](https://github.com/wezter96/spana/commit/17c791d3b3e76975f3ebd9f931887abcf29f3502)
(main after #16 lazy driver Effects and #17 ManagedRuntime boundary/spans; both retained). Review
checkpoints on branch [`wip/effect-handlers`](https://github.com/wezter96/spana/tree/wip/effect-handlers).
An earlier, uncommitted attempt was lost with its sandbox; this is a reimplementation on current
main from its recorded design plus review fixes, not a copy of pre-refactor files.

### Handlers (`src/effect/handlers.ts`, `src/effect/handler-context.ts`)

- `route(matcher, handler, { concurrency?, timeoutMs? })` and `onDialog(handler, options?)`:
  scoped registrations whose handlers are Effects run with the registering fiber's services
  (`FiberSet.runtimePromise`); the driver gets a callback that never rejects.
- Resolution: an event is resolved once, by the handler or the driver's fallback (route continue,
  dialog dismiss) when the handler leaves it unresolved, fails, times out or is interrupted.
  Already-resolved events are not rolled back (fulfill-then-fail stays fulfilled).
- Failures: `RouteHandlerError` (`matcher`, `method` or `"unknown"`, original `cause`) and
  `DialogHandlerError`. A native flow races its body against the first handler failure (failing
  the flow, interrupting the body, running finalizers); elsewhere `registration.failures`.
- `timeoutMs` (route 30 s, dialog 10 s, positive finite) is a per-event budget that wraps the
  wait for a `concurrency` slot as well as the run, using a private timeout marker (a handler's
  own `TimeoutError` is not misreported). Interruption waits for uninterruptible regions; a
  request method already sent is abandoned, not cancelled. Queued events are in-memory fibers,
  one per paused browser event, each bounded by the budget.
- `request()` is read exactly once (a throwing getter is reported, not re-invoked). Response
  `body`/`json` are called with the response as receiver.
- Native operations fail fast inside any handler (`InHandler`), on every session: the paused
  page action holds its session permit.
- Registration: waiting for the session permit stays interruptible; the dispatched driver call is
  uninterruptible so rollback never races it. Route removal is the exact `unroute(matcher, raw)`;
  a failed registration rolls back only what it added and keeps the original error.
- Dialog slot: claim + reset finalizer are one `acquireRelease`; the slot stays held until the
  driver confirms the `null` reset (a pending reset cannot clobber a newer handler); a failed or
  timed-out reset leaves the slot `stuck` and later scoped `onDialog` calls on that session are
  refused. A registration interrupted before dispatch resets nothing on the driver.
- Playwright: route/mock/block registration removes its definition if applying it fails, so a
  later reapply does not resurrect it. CDP already dropped unapplied rules on `unroute`.

### Other changes

- `operation` reads the call-site stack only when a recorded step fails (`callSite` object).
- `evaluateSchema` decodes inside the recorded `evaluate(...)` step (keeps #17's
  `Spana.evaluateSchema` span); a mismatch is that step's failure, pointing at the call site.
- `releaseTimeoutMs` must be a positive finite number (defect otherwise).
- `vendor-effect-types.ts`: rerunning without a fresh declaration emit is byte-identical (it
  re-collects already-vendored modules; an empty set fails instead of deleting the vendor dir).

### Cancellation audit (finite)

| Boundary                                | Behavior                                                                      | Limit                                                                                                                                                                               |
| --------------------------------------- | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session permit (`maxConcurrentActions`) | Bounds active operation fibers; closed sessions reject queued operations      | An interrupted Promise-backed driver call keeps running and can overlap the next operation; no AbortSignal reaches drivers. Prefer a fresh scoped session after interrupting input. |
| `scopedAppSession` acquire              | Uninterruptible: an interruption cannot strand a returned driver              | A hanging acquire delays interruption; `Effect.timeout` inside it cannot help. Use transport-native deadlines or an explicitly interruptible step with its own cleanup.             |
| Session/handler release                 | Interruptible, bounded (`releaseTimeoutMs`, handler 5 s), logged              | An abandoned Promise-backed close/unroute may still complete later. A timed-out dialog reset quarantines the slot.                                                                  |
| Handler runs                            | Interrupted on timeout and scope close; driver fallback for unresolved events | Uninterruptible regions finish first; dispatched request methods are not cancelled.                                                                                                 |
| Flow timeout                            | Interrupts native bodies; runner waits (bounded) for finalizers               | Promise bodies are abandoned as before.                                                                                                                                             |

### Verification (actual, on the branch)

- Focused: `src/effect/handlers.test.ts` **21 pass** (services, fetch/text/json receiver,
  postData, typed fail/throw/die/reject causes, fulfill-then-fail, throwing `request()` getter,
  timeout, close interrupts in-flight runs and late events, queued-wait timeout,
  uninterruptible-region timeout, concurrency bound and invalid options, failed-registration
  rollback order, in-handler fail-fast, unsupported drivers, report steps and `Handler` spans,
  dialog slot reuse/pending reset/stuck reset/interruption stress with `MaxOpsBeforeYield=1`,
  accepted-then-failed dialog, native flow failure, `evaluateSchema` step + stack); the stress
  test fails against a claim-then-`addFinalizer` implementation. `api/effect-flow.test.ts` 35 pass.
- Browser smoke `src/effect/handlers.browser.test.ts` (pinned headless shell 1255, Direct CDP and
  Playwright Chromium): mock, fetch-and-edit, fail → network, fulfill-then-fail kept, fail-fast
  operation, dialog accept, runner flow failing with `RouteHandlerError` and steps
  `launch, openLink, route, tap`: **3/3, three consecutive runs**.
- Complete suite `bun test --isolate packages` on the final tree: **1,283 pass, 19 skip, 0 fail**
  (171 s; 1,279 at an earlier checkpoint).
- Gates: lint **0/0 (302 rules)**, lint:debt **3 hits/1 rule** (unchanged), Knip **0**, workspace
  types **8/8**, lint-plugin tests **20/20**, package build ok (Studio embed skipped: no Studio
  build in the sandbox); vendor rerun byte-identical (369 declaration files, 118 vendored).
- Consumer: packed tarball (real copy) with separately installed `effect@4.1.7`, `vitest@5.0.0`,
  `@effect/vitest@4.1.7`, TypeScript 7.0.2 strict + `exactOptionalPropertyTypes`,
  `skipLibCheck: false`: `tsc` exit 0 for route/onDialog/flow/error types and the main entry (with
  the optional `playwright-core` peer installed, as before); Vitest `it.live` **1/1**.
- Overhead: native tap in a no-I/O fixture **74.1 → 64.3 µs** recorded and **64.2 → 52.2 µs**
  without a recorder (Promise controls 62.2/63.2 and 51.4/50.2 µs); real browser taps unchanged at
  ~16.67 ms. Details and caveats in `benchmarks/effect/README.md`.
