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
- [ ] **NEXT:** Build genuinely Effect-native operations over shared coordinator/raw driver, reusable selectors, environment services, Effect assertions and preserved tagged errors/causes.
- [ ] Scoped sessions/contexts: cleanup on interruption, body/acquisition failures, custom service injection and bounded concurrency tests.
- [ ] Experimental entry export/build/type wiring and supported runner example.
- [ ] Refresh Fetch patterns on partial unroute.
- [ ] Measure and improve waitForFunction polling, retaining explicit interval semantics and navigation retry behavior.
- [ ] Schema-validated evaluation; Effect-capable network/dialog handlers where supported.
- [ ] Reproducible semantic/overhead samples (microbenchmarks explicitly not whole-E2E results).
- [ ] Full gates per landed iteration: focused tests, lint, lint:debt, knip (record warning backlog), workspace check-types, complete tests.
- [ ] Reconcile fresh remote main; land only validated work, otherwise checkpoint a named branch with blockers.

## Architecture decisions

Compatibility adapter: known PromiseApp contract uses compile-checked exhaustive synchronous names/namespaces; arbitrary objects require an explicit async/sync/value contract. Preserve raw synchronous factory returns and Promise callbacks, rather than silently changing their API. Handwritten generic/overloaded PromiseApp signatures and runtime tests keep types honest. Frozen namespaces use a facade, method wrappers retain receiver/identity, errors preserve original causes.

Async return types are erased: deciding by calling a method would violate laziness and cannot preserve synchronous failures. The compatibility adapter needs explicit knowledge for ordinary Promise-returning methods; the new native API must not wrap PromiseApp back into Effect.

## Completed iterations / commit links

Iteration 1 validated against concurrent main `0860a706d185281ab626ab851d3bba9bbd9581b7` (upstream assertion-removal refactor retained, including its real test fixtures). Focused adapter suite **9 pass**. Final complete suite **1,230 pass, 19 skip, zero failures** (149.73 s). Strict lint zero warnings/errors; debt ratchet **1,160 known hits/7 rules**, including one further unsafe-assertion reduction **34 → 33** from upstream's tighter baseline; Knip exit 0 with unchanged warning backlog; workspace checks **8 successful/8**. Request post/put/patch body+options, evaluate Promise unwrapping and mouse overloads exercised. No security or debt rules relaxed.

Compatibility limitation: known DriverError identity is preserved; other tagged failures are wrapped with the original value retained in cause. Native operations will preserve precise errors directly. Cause uses the installed Schema.Defect() codec. Inline contracts are weakly cached. Synchronous frame factories and Promise callbacks remain raw by design.

## Remaining gaps / blockers

No product blocker identified. Platform/opt-in skips are not verified platforms. Complete gates and measurements are required before landing.
