---
title: High-Scale Matrices, Emulators & Filmstrips
description: Validate hundreds of role/permission/data combinations in ~1 second using flowMatrix(), app.batch(), built-in SQLite CRUD/RBAC & AI chat emulators, and raw-RGBA step filmstrips.
---

When coding agents modify a complex UI, verifying a handful of happy paths is not enough: regressions
hide in the cross-product of **workspaces, roles, permissions, data states, and user journeys**.
Spana ships four zero-dependency building blocks designed for high-scale interface validation:

1. **FTLC-native compiled matrices** (`flowMatrix.batch()` / `flow.batch()`) with automatic
   `spana-ftlc` (`0.5.6`) handoff, worker-affinity scheduling, and transparent JS fallback.
2. **Imperative matrices & step batching** (`flowMatrix()` / `s.matrix()` + `app.batch()`) for
   flows that need dynamic JS closures between steps.
3. **Built-in SQLite API & AI chat emulators** (`createApiEmulator()`, `createAiChatEmulator()`).
4. **Every-step filmstrips & raw-RGBA video export** (`--filmstrip`, `artifacts.stepFrames`,
   `exportRawRgbaVideo()`).

```mermaid
flowchart LR
    A["flowMatrix.batch() / flow.batch()"] --> B["CompiledBatchPlan"]
    B --> C{"--result-cache check"}
    C -- "100% hit (150-199 ms)" --> D["Skip browser launch"]
    C -- "miss" --> E{"spana-ftlc installed?"}
    E -- "yes (default, --ftlc)" --> F["spana-ftlc cdp-batch (stdin JSON)"]
    E -- "no (--no-ftlc)" --> G["JS Direct CDP fallback"]
    F --> H["Blood Browser / Chromium"]
    G --> H
```

## 1. FTLC-native compiled matrices (`flowMatrix.batch` & `flow.batch`)

For deterministic DOM matrices, prefer `flowMatrix.batch()` (or `flow.batch()` for single flows).
Install the optional static accelerator once with `npx spana install ftlc` (pinned FTLC `0.5.6`),
and `spana test` automatically streams the compiled plan over stdin JSON to `spana-ftlc` — with
zero extra config and automatic fallback to JS Direct CDP (`--no-ftlc`):

```ts
import { flowMatrix } from "spana-test";

export default flowMatrix.batch(
  "Context Manager",
  {
    axes: {
      workspace: ["weyland", "tyrell", "stark", "cyberdyne"] as const,
      role: ["admin", "editor", "analyst", "viewer"] as const,
      dataState: ["empty", "seeded", "populated", "enterprise", "archived"] as const,
      journey: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] as const,
    },
    strategy: "cartesian",
    exclude: (c) => c.role === "viewer" && c.dataState === "archived" && c.journey === 9,
    affinityBy: "workspace",
    caseName: (c, idx) =>
      `CM #${String(idx).padStart(3, "0")} [${c.workspace}/${c.role}/${c.dataState}/j${c.journey}]`,
  },
  ({ case: c }) => [
    { op: "evaluate", label: "bootCase", expr: `window.__spanaBoot(${JSON.stringify(c)})` },
    { op: "expectVisible", selector: { testID: "cm-title" } },
    { op: "expectText", selector: { testID: "role-badge" }, text: c.role, exact: true },
  ],
);
```

Set `execution.ftlc.browsers: 2` in `spana.config.ts` on Blood Browser at 16+ workers (keep `1` on
Chromium). Measured 2026-12-30 on the 800-flow / `14,640`-op `hydrated` matrix (`800/800` passing,
raw data in
[`benchmarks/ftlc-ceiling/`](https://github.com/wezter96/spana/tree/main/benchmarks/ftlc-ceiling)):

- **Ryzen 7 255 (`16t`), Blood Browser `0.1.12`, FTLC `0.5.6`:** `--ftlc` `16w, browsers: 2` ran in
  **955 ms median / 927 ms best** (`785 ms` runner, **1.40×** vs `--no-ftlc` `1,339 ms`);
  `16w, browsers: 1` ran **1,069 ms median** (**1.25×**); `8w` ran **1,303 ms median** (**1.32×** vs
  `1,721 ms`); warm `--result-cache` hit in **199 ms** (**6.22×** vs `1,237 ms` cold seed).
- **Apple M4 Pro (`12c`), Chromium `headless-shell 159`, FTLC `0.5.6`:** `--ftlc` `12w, browsers: 1`
  ran in **1,310 ms median** (**1.29×** vs `--no-ftlc` `1,685 ms`); warm `--result-cache` hit in
  **150 ms** (**9.05×** vs `1,358 ms` cold seed).

### Imperative combinatorial matrices (`flowMatrix` & `s.matrix`)

When a case needs dynamic TypeScript logic or non-batchable helpers between steps, use imperative
`flowMatrix()` (or `s.matrix()` inside a `suite()`):

```ts
import { flowMatrix } from "spana-test";

export default flowMatrix(
  "Context Manager",
  {
    axes: {
      workspace: ["weyland", "tyrell", "stark", "cyberdyne"] as const,
      role: ["admin", "editor", "analyst", "viewer"] as const,
      dataState: ["empty", "seeded", "populated", "enterprise", "archived"] as const,
      journey: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] as const,
    },
    // Use "pairwise" for a compact 2-wise covering array instead of all combinations.
    strategy: "cartesian",
    // Optional filters:
    exclude: (c) => c.role === "viewer" && c.dataState === "archived" && c.journey === 9,
    // Keep same-workspace flows grouped on the same worker for warm caches/data locality.
    affinityBy: "workspace",
    caseName: (c, idx) =>
      `CM #${String(idx).padStart(3, "0")} [${c.workspace}/${c.role}/${c.dataState}/j${c.journey}]`,
  },
  async ({ app, expect, case: c, workerIndex }) => {
    // Runs as a normal flow with typed `c.workspace`, `c.role`, `c.dataState`, `c.journey`.
    await app.launch();
    await expect({ testID: "role-badge" }).toHaveText(c.role);
  },
);
```

- `affinityBy` attaches worker-affinity hints consumed by Spana's parallel scheduler
  (`core/scheduling.ts` and multi-process worker queues) so workers pull adjacent matching cases
  first.
- `where` and `exclude` prune invalid combinations before scheduling (and before pairwise pair
  coverage is computed).

## 2. Compiled in-page step batching (`app.batch`)

For deterministic DOM flows with dozens of checks, step-by-step IPC pays one round-trip per action
and assertion. `app.batch(ops)` sends a compiled list of operations to Direct CDP's injected runtime
(`window.__spanaRt.runBatch(...)`) in **one round-trip per flow**, while falling back cleanly to
step-by-step execution on non-CDP drivers:

```ts
import type { BatchStepOp } from "spana-test";

const ops: BatchStepOp[] = [
  {
    op: "evaluate",
    label: "bootCase",
    expr: `window.__spanaBoot(${JSON.stringify({ workspace, role, dataState, slot })})`,
  },
  { op: "expectVisible", selector: { testID: "cm-title" } },
  { op: "expectText", selector: { testID: "role-badge" }, text: role, exact: true },
  { op: "expectEnabled", selector: { testID: "btn-add-context" } },
  { op: "tap", selector: { testID: "btn-add-context" } },
  { op: "fill", selector: { testID: "input-ctx-title" }, text: "Spec #1" },
  { op: "tap", selector: { testID: "btn-save-context" } },
  { op: "expectText", selector: { testID: "toast" }, text: "Spec #1", exact: false },
];

await app.batch(ops);
```

Supported `BatchStepOp` entries: `evaluate`, `tap`, `fill`, `pressKey`, `expectVisible`,
`expectHidden`, `expectText`, `expectEnabled`, `expectDisabled`, `expectValue`, and `expectCount`.
Every entry is still recorded in the flow's step timeline and fails with the failing step index and
command details.

On our 800-flow / 16,240-state benchmark (32-core Linux, `hydrated`), `app.batch()` cut median
suite wall time from **6,486 ms** (`native`) and **3,464 ms** (`dom`) down to **1,377 ms** median
(**1,046 ms** best cold CLI / **687 ms** in-runner) on Chromium, and down to **555 ms** on Blood
Browser (`engine: "blood-browser"`). `app.batch()` also accepts a fluent `BatchBuilder` callback
(`app.batch((b) => b.tap(...).expectText(...))`), works with `spana-test/effect`, and dispatches
natively on Direct CDP, Firefox BiDi, Safari WebDriver, Playwright WebKit, Blood WASM, O-negative,
`android-agent`, `apksim`, `wda`, `native-bridge`, and desktop persistent daemons.

For zero-wait unchanged reruns, enable fail-closed content-addressed caching via
`execution.resultCache: { enabled: true }` or `--result-cache` (`--no-result-cache` bypasses it),
dropping warm 800-flow reruns to **150 ms** on M4 Pro Chromium and **199 ms** on Linux Blood Browser
with `spana-ftlc` `0.5.6` (or **114 ms** in Bun on Ryzen 9 9950X3D). For every-step filmstrips, set
`artifacts.stepFrames.captureMode: "screencast"` to use push-based JPEG ring-buffer capture
(**3.49× faster** on Chromium 50-flow slices; **4,147 ms** for all 16,240 steps on Blood Browser).
See [High-Scale & Blood Benchmarks](/compare/high-scale-and-blood/).

## 3. Zero-dependency SQLite API & AI chat emulators

`spana-test` ships zero-runtime-dependency emulators (`packages/spana/src/emulator/`) so frontends
can test full CRUD, RBAC permissions, and streaming AI chats locally without external services.

### SQLite API emulator (`createApiEmulator`)

Backed by `bun:sqlite` (with `PRAGMA synchronous=OFF`, `journal_mode=MEMORY`, `temp_store=MEMORY`,
cached prepared statements, and automatic `node:sqlite`/in-memory fallbacks). Each worker slot gets
an isolated database with sub-millisecond `serialize`/`deserialize` snapshots and built-in
`/__spana/{reset,seed,snapshot/:name,restore/:name,requests}` control endpoints:

```ts
import { createApiEmulator } from "spana-test";

const api = createApiEmulator({
  resources: {
    contexts: {
      path: "/api/contexts",
      seed: [{ id: "ctx-1", title: "Brand Voice", workspaceId: "weyland" }],
      permissions: {
        list: ["admin", "editor", "analyst", "viewer"],
        create: ["admin", "editor"],
        update: ["admin", "editor"],
        delete: ["admin"],
      },
      validate: (body) => (typeof body["title"] === "string" ? null : "title is required"),
    },
  },
});

const started = await api.start(); // or pass api.toRouteHandler() to app.route(...)
console.log(started.url);
```

### Deterministic AI chat emulator (`createAiChatEmulator`)

Stream repeatable assistant turns, tool calls, citations, HTTP errors, or mid-stream failures across
5 wire formats: `"openai"`, `"anthropic"`, `"vercel-ai"`, `"raw-sse"`, and `"ndjson"`:

```ts
import { createAiChatEmulator } from "spana-test";

const ai = createAiChatEmulator({
  format: "openai",
  turns: [
    {
      match: /brand context/i,
      content: "Summary complete.",
      toolCalls: [{ name: "lookup_context", arguments: { scope: "brand" } }],
      citations: [{ id: "src-1", title: "Brand Guidelines" }],
    },
  ],
  fallback: { content: "Default emulated answer." },
});

// Mount inside a server via `ai.handleRequest(...)` or intercept browser calls:
// await app.route("**/api/chat", ai.toRouteHandler());
```

## 4. Every-step filmstrips & raw-RGBA video export

Enable `artifacts.stepFrames` or pass `--filmstrip` (alias `--step-frames`) to capture every action
and assertion as a dark HUD-annotated frame (`filmstrip.html` + `filmstrip-manifest.json`):

```ts
// spana.config.ts
export default defineConfig({
  artifacts: {
    stepFrames: {
      enabled: true,
      mode: "all", // "all" (actions + assertions) or "actions"
      format: "png", // default "jpeg" ("png" when annotate or visualDiff is enabled)
      quality: 72,
      deduplicate: true, // skip consecutive identical frames by FNV-1a hash
      annotate: true, // burn bottom HUD strip + click ring via Rust native accel
      visualDiff: false, // compare each step against baselinesDir via Rust native diff
      baselinesDir: ".spana/step-baselines",
      exportMp4: false,
      appLabel: "My App",
    },
  },
});
```

```bash
npx spana test --filmstrip
```

- Multi-process worker runs forward `--filmstrip` / `--profile`, rewrite frame paths relative to the
  output root, and merge all worker manifests into one suite-wide `filmstrip.html`.
- `filmstrip.html` renders all labels safely with `textContent` and groups consecutive duplicate
  states detected via FNV-1a hashing.
- For programmatic video capture without PNG/JPEG temp files, use `exportRawRgbaVideo(frames, width, height, outputPath, { fps, useNvenc })`
  which pipes raw RGBA8888 buffers straight into `ffmpeg` (`h264_nvenc` with automatic `libx264`
  fallback).

:::tip[Separate fast validation from full visual capture]
Every-step Chromium PNG screenshot capture runs at roughly **254 frames/s** (~60 s projected for
16,240 full PNG frames). Keep full-matrix runs in assertion-only `app.batch()` mode (~1–1.4 s for
16,240 states) and turn on `--filmstrip` on representative slices, failed flows, or targeted PR
checks.
:::
