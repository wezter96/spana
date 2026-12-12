# Effect-native and focused transport measurements

These fixtures measure isolated work, **not whole-E2E performance or a framework ranking**.
Run them serially, never alongside browser tests. Use the repository-pinned Bun and explicitly
select Playwright headless-shell revision 1255 (159.0.8154.6).

## Partial-unroute Fetch refresh

Implementation: original code, inspired by Kurogo's protocol-native interception design; no
Kurogo code or dependencies are copied. See the pinned review in [../kurogo](../kurogo/README.md).

A broad RegExp route forces HTTP(S)-wide Fetch interception. Before this fix, removing it while
a narrow route remained never re-enabled Fetch with the remaining narrow patterns. Unrelated
requests were still paused and continued in JavaScript. The fix refreshes existing enabled
sessions and active tabs. Removing a nonexistent matcher/handler is a no-op; removing the last
route disables interception unless HTTP authentication still needs it. Existing platform and
frame capability boundaries are unchanged.

Raw samples: [route-refresh-2026-12-12.json](./route-refresh-2026-12-12.json).

- Linux cloud sandbox, Bun 1.4.5, HeadlessChrome 159.0.8154.6.
- Seven rounds, order alternates before/after; 50 **serial** no-store fetches per sample.
- Every tenth request matches the remaining route; its fulfilled value is 2, the server's is 1.
  Both paths must return a sum of 55. Browser/context creation, page navigation, route setup and
  one warm request are outside the timed section. Fresh contexts isolate each sample.
- Baseline: actual driver source at `85a053abd932d823a22599489867ca48586a3230`, not a simulation.

| Metric, per 50 requests                  |    Before |     After |
| ---------------------------------------- | --------: | --------: |
| Median elapsed                           | 130.03 ms | 100.63 ms |
| Fetch.requestPaused events, every sample |        50 |         5 |
| Semantic result, every sample            |        55 |        55 |

That is **90% fewer pauses** and **22.6% less elapsed time in this fixture**. Network/server speed,
route density, parallel requests, caching and real page actions can change the elapsed-time
result. This is not a navigation, click, suite-scheduling or whole-E2E benchmark; there is no
machine-sensitive CI timing assertion. Deterministic tests cover pattern narrowing, handler
identity, no-op removal, deduplication, existing popup sessions and authentication retention.

### Reproduce

```sh
bun install --frozen-lockfile
bun packages/spana/node_modules/playwright-core/cli.js install chromium
export SPANA_HEADLESS_SHELL_PATH="$HOME/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell"
baseline=$(mktemp "$PWD/packages/spana/src/drivers/.route-baseline-XXXXXX.ts")
trap 'rm -f "$baseline"' EXIT
git show 85a053abd932d823a22599489867ca48586a3230:packages/spana/src/drivers/cdp-browser.ts > "$baseline"
SPANA_BASELINE_DRIVER="$baseline" \
SPANA_BASELINE_REVISION=85a053abd932d823a22599489867ca48586a3230 \
BENCH_OUTPUT=/tmp/spana-route-refresh.json \
bun packages/spana/scripts/benchmark-route-refresh.ts
```

Optional controls: `BENCH_ROUNDS=7`, `BENCH_REQUESTS=50`. The script records the actual browser
version and all samples. Remove the temporary source before lint/type/unused-code checks.

## Shared adaptive predicate waiting

The Promise and native APIs now use the same Effect-native host waiter: 25 ms startup probe
slots through 100 ms, then a monotonic-clock-aligned 100 ms cadence. Evaluations remain serial;
explicit `pollInterval` retains its fixed delay **after** evaluation. This trades a few early
protocol calls for faster detection of short UI transitions. Timings must be finite (`timeout`
nonnegative, `pollInterval` positive); zero timeout performs no evaluation. Navigation-context
failures retry and retain their cause on timeout; other driver errors pass through. A hanging
evaluation is bounded by the overall timeout, and native interruption stops future host probes
(no browser-side polling timer is left behind). An already-started Promise-backed driver call
still cannot be cancelled by the host waiter.

Seven rotating-order rounds, one pinned Chromium process and page, predicates become ready
after the listed browser-clock delay. Every result was checked for `label: "ready"`; the
predicate counted actual evaluations. Arming the browser clock is outside the timed region.
Baseline is actual pre-change `app.ts` at `ef777aacde1c4cffd88fed16db08e84bff17fb1f`.

| Readiness delay | Old default | New adaptive | Native adaptive | Explicit 100 ms | Calls old → adaptive |
| --------------: | ----------: | -----------: | --------------: | --------------: | -------------------: |
|            5 ms |   103.31 ms |     26.83 ms |        26.63 ms |       102.94 ms |                2 → 2 |
|           25 ms |   102.89 ms |     26.68 ms |        26.93 ms |       102.98 ms |                2 → 2 |
|           70 ms |   103.34 ms |     76.68 ms |        77.04 ms |       103.49 ms |                2 → 4 |
|          250 ms |   306.88 ms |    302.11 ms |       302.07 ms |       308.02 ms |                4 → 7 |
|          750 ms |   817.18 ms |    802.24 ms |       802.86 ms |       819.74 ms |               9 → 12 |

Short (5/25 ms) transitions were detected in about **26.7 ms vs 103 ms**, roughly 74% less
elapsed time in these fixtures; 70 ms transitions improved about 26%. Longer waits improved
only modestly here and used more protocol calls. This does **not** guarantee that every readiness
time improves: phase alignment, a slow remote CDP connection or expensive predicates can make
fixed polling preferable. Use `pollInterval` for that tradeoff. No wall-time threshold is in CI.

An earlier continuous-ramp prototype (`min(100, max(25, elapsed / 4))`) made the 750 ms case
worse (840.67 vs 820.25 ms, 15 vs 9 evaluations), so it was rejected in favor of bounded startup
slots. Its raw measurements are retained in
[predicate-wait-ramp-prototype-2026-12-12.json](./predicate-wait-ramp-prototype-2026-12-12.json).
Final raw samples: [predicate-wait-2026-12-12.json](./predicate-wait-2026-12-12.json).

```sh
baseline=$(mktemp "$PWD/packages/spana/src/api/.wait-baseline-XXXXXX.ts")
trap 'rm -f "$baseline"' EXIT
git show ef777aacde1c4cffd88fed16db08e84bff17fb1f:packages/spana/src/api/app.ts > "$baseline"
SPANA_BASELINE_APP="$baseline" \
SPANA_BASELINE_REVISION=ef777aacde1c4cffd88fed16db08e84bff17fb1f \
BENCH_OUTPUT=/tmp/spana-predicate-wait.json \
bun packages/spana/scripts/benchmark-predicate-wait.ts
```

Use the pinned Bun/browser environment from the previous section. `BENCH_ROUNDS` defaults to 7.
The native `waitForFunction` returns `unknown`; decode with an Effect Schema if a typed page
result is needed. The legacy Promise API keeps its existing generic signature.
