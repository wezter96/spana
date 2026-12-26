# Playwright vs Spana, 800 flows

The same 800 UI flows (14,640 steps) from [`../scale-matrix`](../scale-matrix), run by Playwright,
Spana on Chromium and Spana on Blood Browser. Every step has the same selector, text and order in
both (`matrix-ops.mjs`). Playwright and Spana drive the same Chromium headless shell.

```bash
(cd ../../packages/spana && bun run build)
npm install --ignore-scripts --no-package-lock
bun run.ts                                # all variants, 3 rounds, writes results.json
BENCH_ONLY=pw-reuse,sp-hydrated bun run.ts # some of them, prints only
bun video.ts record && bun video.ts render # .video/race.mp4 from the frames of two real runs
```

| Group     | Playwright                           | Spana                          |
| --------- | ------------------------------------ | ------------------------------ |
| `fresh`   | new context per test (its default)   | `contextIsolation: "fresh"`    |
| `reuse`   | one page per worker, reset by hand   | `contextIsolation: "hydrated"` |
| `batch`   | flow hand-written in `page.evaluate` | `app.batch()`                  |
| `capture` | `page.screenshot()` after each step  | `--filmstrip`                  |

Read the numbers with this in mind:

- `batch` sends synthetic events in the page, on both sides. The other groups use real input.
- Blood Browser is a young engine, not Chromium. It shows how fast the loop can be, not that a page
  works in Chrome.
- Wall time includes starting the browsers. Rounds alternate the runners, because other work on the
  host changes the times.
- Spana reports 16,240 steps, since it also counts two launch steps per flow.
