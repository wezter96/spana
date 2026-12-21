# Check a Panorama reducer replay

Generate a single-round report with Panorama's headless runner. In a Panorama checkout with the selected engines configured, run

```sh
node scripts/wasm/run.mjs examples/fieldnotes/portable.pna.json < examples/fieldnotes/replay.json > replay.json
```

In a Spana flow, read the report from your test artifacts and check all intermediate states. The matcher records one step and also supports expect.soft.wasmReplay.

```ts
import { readFile } from "node:fs/promises";

const report: unknown = JSON.parse(await readFile("replay.json", "utf8"));
await expect.wasmReplay(report, {
  engines: ["v8", "wasmtime", "clever"],
  states: [1, 1, 2, 3],
  sha256: "a43bc78eaeda8df4b441e751738c2c6c1f10d1899e8e19bf061621320c869b8e",
});
```

Use the exported assertWasmReplay(report, expected) for a synchronous check outside a flow. The optional digest identifies the exact input bundle. Every requested engine must appear, and every reported engine must match the expected states. The report is trusted test output. The matcher does not launch a runner, authenticate reports or execute guest code.
