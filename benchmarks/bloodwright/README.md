# Spana against `raihankhan-rk/bloodwright` (2026-12-29)

`bloodwright-core@0.2.0` against Spana at `a4721b8`. The same 60 tests (10 files of one packing-list
page), a fresh context per test unless the row says hot cache. Median wall time of the whole
command in ms, runs interleaved, all 60 tests passing in every run. Ryzen 7 255, 8 pinned CPUs,
offline container, host load 2–5.

| Browser             | Workers | Spana (Bun) | Spana (Node) | Spana (Bun, hot cache) | bloodwright (Node) |
| ------------------- | ------: | ----------: | -----------: | ---------------------: | -----------------: |
| Blood Browser 0.1.1 |       1 |         698 |          725 |                    676 |            **580** |
| Blood Browser 0.1.1 |       2 |     **447** |          471 |                    429 |                486 |
| Blood Browser 0.1.1 |       4 |     **362** |          389 |                    330 |                426 |
| Chromium            |       1 |    **2124** |         2157 |                   1110 |               2386 |
| Chromium            |       2 |    **1320** |         1344 |                    830 |               1528 |
| Chromium            |       4 |    **1123** |         1146 |                    720 |               1197 |

Blood Browser rows: 9 rounds. Chromium rows: 5 rounds. Bold is the fastest fresh-context tool.

## Follow-up pass on Blood Browser 0.1.12 (2026-12-29)

After landing the direct Promise hot path (bypassing Effect fibers for web actions/assertions),
splitting `flow-core` (`1,562 → 71.8 KB`), lazy-loading cold modules (`pngjs`, `trace-viewer`,
`video-recorder`, `cdp-har`, `hermes`, `failure-bundle`), minifying shared DOM helpers, skipping
redundant post-fill DOM rescans and tap-guard hit-tests, and updating Blood Browser to `0.1.12`
(7 interleaved rounds, same Ryzen 7 255 8-CPU offline container, load 3.4):

| Browser              | Workers | Spana `6453d04` (Bun) | Spana new (Bun) | Spana new (Node) | bloodwright (Node) |
| -------------------- | ------: | --------------------: | --------------: | ---------------: | -----------------: |
| Blood Browser 0.1.12 |       1 |                   693 |             610 |              694 |            **583** |
| Blood Browser 0.1.12 |       2 |                   444 |         **393** |              417 |                496 |
| Blood Browser 0.1.12 |       4 |                   361 |         **327** |              363 |                440 |

- **1 worker:** gap to `bloodwright` dropped from **110 ms → 27 ms** (`693 → 610 ms`, `-12%`, best `587 ms`).
- **2 workers:** **393 ms** vs `496 ms` (**26.2% faster**; Node `417 ms` also beats `bloodwright` by `79 ms`).
- **4 workers:** **327 ms** vs `440 ms` (**34.6% faster**; Node `363 ms` also beats `bloodwright` by `77 ms`).

**Where bloodwright still wins:** one worker on Blood Browser, by about 120 ms (2 ms per test).
Spana starts faster and loses the time inside each test. In one traced run each, a test took 11.3 ms
on average against 7.6 ms (navigation to navigation; tracing adds a little to both).

Measured on bare pages, with and without our page script: the 74 KB script adds 0.8–1.2 ms to every
new document (compiling and running it together). Sending the close of the old context just before
the next navigation adds about 0.1 ms. The rest we did not split further; the traces also show a
separate tap guard call (0.36 ms per test) and slower fills (1.9 against 1.2 ms per call).

## Tried and dropped

Do not repeat these without a new Blood Browser version or a much smaller page script:

- Compiling the page script early in the spare page (`runImmediately`, `Runtime.evaluate`,
  `Runtime.compileScript`): no gain, the next document compiles it again.
- One script per method, sending the script after load, or V8 caching: no gain.
- A pipe in place of the WebSocket: 0.014 against 0.021 ms per round trip, under 0.2 ms per test.
- Pooled masks and joined writes in the Node WebSocket client: equal at 1 and 2 workers, 2% at 4.
- Not enabling the `Network` and `Runtime` domains: no change in navigation time.

## Trap when you measure Node

In the Playwright image `/tmp/node-compile-cache` belongs to root. Run as another user, Node then
silently has no compile cache, which costs Spana about 60 ms per run. Set `TMPDIR` to a folder the
user can write.

## What we took from `collective-sw/bloodwright` 0.1.2 (2027-01-02)

Bloodwright spaces out its looks at a page by what each look costs. Spana looked again after every DOM
change, so an open wait could starve an app that keeps rendering. Now a look of 1 ms or more first
leaves the page twice its own time. The same work showed that the first `el.labels` of every button
walks the whole document, so a role lookup reads the labels once instead.

400 renders of a page with 2,000 rows while `expect({ role, name }).toBeVisible()` waits for the last
one. Medians of 5 alternating runs on a Ryzen 9 9950X3D, Chromium:

| Rows           | No wait | Before              | After              |
| -------------- | ------: | ------------------- | ------------------ |
| Plain buttons  |  134 ms | 1523 ms, 72 ms late | 230 ms, 2 ms late  |
| Buttons + icon |  134 ms | 1949 ms, 90 ms late | 209 ms, 13 ms late |

`testID`, `text` and `tap` waits did not change. Small pages do not get faster from this.

Not taken: its one-frame rest check. Spana already waits zero frames when nothing moves, and two when
something may: an animation library can stand still in its first frame.
