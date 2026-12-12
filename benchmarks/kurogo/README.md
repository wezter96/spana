# Kurogo review and scoped-selector benchmark

## Outcome

Reviewing [Kurogo `1d7bc51`](https://github.com/fiws/kurogo/tree/1d7bc51caea3ca7538799164eff7c4a5a064c63d) confirmed that Spana already uses the important low-overhead ideas: direct CDP, reusable browsers with isolated contexts, browser-side reactive waits, and native network interception patterns. Replacing those with another abstraction is not an automatic speedup.

The useful comparison was selector traversal. Kurogo's [`rootHasOpenShadow` / `queryAll`](https://github.com/fiws/kurogo/blob/1d7bc51caea3ca7538799164eff7c4a5a064c63d/packages/kurogo/src/internal/locator.ts#L612) inspect descendants for open shadow roots. Spana already maintains a mutation-aware structural index. This change extends that advantage:

- Element-scoped queries reuse a valid enclosing Document/ShadowRoot index, filtering its shadow hosts and iframes by containment instead of rescanning every descendant.
- Text-only child-list changes no longer invalidate a structural index. Element insertion/removal and `attachShadow` still invalidate it, including a query in the same task before the observer callback.
- Existing scope boundaries, traversal order, nested shadow roots and iframe handling are preserved. No DOM result/geometry caching or actionability relaxation is introduced.

Other Kurogo ideas worth retaining as design guidance are its [scoped event subscriber lifecycle](https://github.com/fiws/kurogo/blob/1d7bc51caea3ca7538799164eff7c4a5a064c63d/packages/kurogo/src/internal/channel.ts), [bounded browser pool](https://github.com/fiws/kurogo/blob/1d7bc51caea3ca7538799164eff7c4a5a064c63d/packages/kurogo/src/internal/pool.ts), and [protocol-native interception patterns](https://github.com/fiws/kurogo/blob/1d7bc51caea3ca7538799164eff7c4a5a064c63d/packages/kurogo/src/internal/cdp/intercept.ts). These were reviewed, not newly implemented here. The implementation is original; no Kurogo source was copied.

## Measured results

Raw samples and environment metadata: [`results-2026-12-12.json`](./results-2026-12-12.json).

Linux x64 sandbox, Bun **1.4.5**, HeadlessChrome **159.0.8154.6**, 1280 × 720 viewport, one browser process. Seven rounds of 100 serial operations, with 20 warm-up reads per round; engine order rotates each round. Browser launch, document setup and competitor process startup are outside the timed section. Lower is better:

| Workload (100 operations)                   | Spana before | Spana after | Reviewed Kurogo source | Spana improvement |
| ------------------------------------------- | -----------: | ----------: | ---------------------: | ----------------: |
| Static scoped shadow lookup + visible label |    139.55 ms |    80.10 ms |              273.55 ms |   42.6% less time |
| Same lookup after each counter text update  |    202.86 ms |   142.02 ms |              385.65 ms |   30.0% less time |

Spana after uses **3.42× / 2.72× less elapsed time than Kurogo** in these two fixtures, respectively (approximately 70.7% / 63.2% less time).

The Spana baseline is the pre-change `dom-channel.ts` runtime, identical at `e2f2c72` and `982e266`. The host-side harness is otherwise the same before and after. Kurogo is the **reviewed source revision**, not an assumed equivalent npm release.

### Scope and fairness

This is a **warm scoped-selector microbenchmark, not a whole-framework E2E ranking**. The page has 10,000 light-DOM filler spans, one target in a shadow root inside `#scope`, and an identically classed target outside the scope. Each read verifies the inside target's visible label. Spana returns a full `DomElementMatch` including geometry and attributes; Kurogo uses its public `Locator.innerText` API, returning only a string. Both include a browser protocol round trip, but their APIs do different amounts of additional work.

Spana's structural indexes are explicitly warmed with one negative full-document query. These results do not characterize cold index construction, plain light-DOM matches, dense shadow-host lists, real app navigation, clicks, fill, screenshots, suite scheduling, Firefox/BiDi, or mobile. The text-update counter is fixed-position to isolate structural traversal from full inline-page relayout; on a layout-dominated page, this optimization can have negligible effect. No universal "faster than Kurogo" claim follows from these numbers. There is deliberately no machine-sensitive wall-time assertion in CI.

Deterministic browser regressions in `packages/spana/src/core/perf-v08.test.ts` assert zero repeated wildcard scans for warm indexed scopes and text-only changes, and exercise insertion/move/removal, late `attachShadow`, nested ShadowRoot scopes and iframe scope boundaries. Before the optimization, three of those scan-count assertions fail. A pre-existing fake mutation record was updated to include realistic added/removed nodes.

## Reproduce

Use the repository's Bun version and install its locked dependencies first. Install the pinned Playwright browser if necessary:

```sh
bun install --frozen-lockfile
bun packages/spana/node_modules/playwright-core/cli.js install chromium
```

Keep Kurogo and its Effect version **outside this workspace**, so the benchmark does not introduce another Effect identity into Spana's type/lint graph:

```sh
mkdir -p /tmp/spana-kurogo-deps
(cd /tmp/spana-kurogo-deps && bun init -y && bun add --exact kurogo@0.1.0 effect@4.2.0)
git clone https://github.com/fiws/kurogo.git /tmp/spana-kurogo-source
(cd /tmp/spana-kurogo-source && git checkout 1d7bc51caea3ca7538799164eff7c4a5a064c63d)
ln -s /tmp/spana-kurogo-deps/node_modules /tmp/spana-kurogo-source/node_modules
```

Extract the baseline runtime with its relative imports intact, then remove the temporary source file:

```sh
baseline_source=$(mktemp "$PWD/packages/spana/src/channels/.kurogo-baseline-XXXXXX.ts")
git show 982e266d1539488fad0f100f06b3ee473e79bb5a:packages/spana/src/channels/dom-channel.ts > "$baseline_source"
BASELINE_SOURCE="$baseline_source" bun -e 'const { SPANA_INJECTED_RUNTIME_SCRIPT } = await import(process.env.BASELINE_SOURCE); await Bun.write("/tmp/spana-baseline-runtime.js", SPANA_INJECTED_RUNTIME_SCRIPT)'
rm "$baseline_source"

KUROGO_DIR=/tmp/spana-kurogo-deps \
KUROGO_SOURCE=/tmp/spana-kurogo-source/packages/kurogo/src/index.ts \
KUROGO_REVISION=1d7bc51caea3ca7538799164eff7c4a5a064c63d \
SPANA_BASELINE_RUNTIME=/tmp/spana-baseline-runtime.js \
bun benchmarks/kurogo/run.ts
```

Set `SPANA_HEADLESS_SHELL_PATH` to select the exact Chromium executable for **both** implementations. The recorded run used the Playwright `chromium_headless_shell-1255` executable; the harness prints the actual browser version. Optional controls: `BENCH_ROUNDS=7`, `BENCH_ITERATIONS=100`, `BENCH_NODES=10000`. Omit `KUROGO_SOURCE` and `KUROGO_REVISION` to compare the isolated npm `kurogo@0.1.0` installation instead; omit `SPANA_BASELINE_RUNTIME` for an after-versus-Kurogo comparison only. Do not run benchmarks alongside browser tests.

## Verification

- Full package suite: **1,225 passed, 19 skipped, zero failures** with Bun 1.4.5 and Chromium 159. Platform/opt-in skips remain skips, not verified platforms.
- Lint, lint debt ratchet, workspace type checks, and unused-code check were run. Knip's existing exported-symbol/type warnings remain a triage backlog, not a clean warning-free result.
- Verification exposed an unrelated pre-existing queue-test race: a parallel HTTP request's index is not a guarantee of claim order. The test now checks the first claim sequentially, then checks the concurrent remainder's exact unique members and one exhausted response without requiring completion order.
