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
