---
title: High-Scale Matrices, Emulators & Filmstrips
description: Validate hundreds of role/permission/data combinations in ~1 second using flowMatrix(), app.batch(), built-in SQLite CRUD/RBAC & AI chat emulators, and raw-RGBA step filmstrips.
---

When coding agents modify a complex UI, verifying a handful of happy paths is not enough: regressions
hide in the cross-product of **workspaces, roles, permissions, data states, and user journeys**.
Spana ships four zero-dependency building blocks designed for high-scale interface validation:

1. **Combinatorial state matrices** (`flowMatrix()` / `s.matrix()`) with worker-affinity scheduling.
2. **Compiled in-page step batching** (`app.batch()`) — 1 CDP round-trip per flow.
3. **Built-in SQLite API & AI chat emulators** (`createApiEmulator()`, `createAiChatEmulator()`).
4. **Every-step filmstrips & raw-RGBA video export** (`--filmstrip`, `artifacts.stepFrames`,
   `exportRawRgbaVideo()`).

## 1. Combinatorial matrices (`flowMatrix` & `s.matrix`)

Use `flowMatrix()` (or `s.matrix()` inside a `suite()`) to expand named axes into deterministic
Spana flows with either full Cartesian coverage or a deterministic 2-wise **pairwise** covering
array:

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
dropping warm 800-flow reruns from **1,123 ms** to **114 ms** in Bun (or **9.24 ms** with the
optional static `spana-ftlc` sidecar). For every-step filmstrips, set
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
