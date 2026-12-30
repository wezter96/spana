<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/wezter96/spana/main/docs/assets/spana-readme-banner-dark.svg" />
  <img src="https://raw.githubusercontent.com/wezter96/spana/main/docs/assets/spana-readme-banner-light.svg" width="100%" alt="Spana. One test. Every screen." />
</picture>

<p align="center">
  <a href="https://github.com/wezter96/spana/actions/workflows/ci.yml"><img src="https://github.com/wezter96/spana/actions/workflows/ci.yml/badge.svg" alt="CI status" /></a>
  <a href="https://www.npmjs.com/package/spana-test"><img src="https://img.shields.io/npm/v/spana-test?color=f34120&amp;label=spana-test" alt="spana-test on npm" /></a>
  <a href="https://github.com/wezter96/spana/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-151616" alt="Apache 2.0 license" /></a>
  <a href="https://effect.website/"><img src="https://img.shields.io/badge/built%20with-Effect-151616" alt="Built with Effect" /></a>
  <a href="https://github.com/wezter96/spana/blob/main/packages/spana/package.json"><img src="https://img.shields.io/badge/runtime%20deps-0-151616" alt="0 required runtime dependencies" /></a>
</p>

<p align="center">
  <a href="https://spana.antonwester.se/">Docs</a> ·
  <a href="https://spana.antonwester.se/getting-started/fastest-path/">Optimize E2E</a> ·
  <a href="https://spana.antonwester.se/guides/migrating-from-playwright/">Migrate from Playwright</a> ·
  <a href="#benchmarks">Benchmarks</a> ·
  <a href="https://spana.antonwester.se/llms.txt">llms.txt</a> ·
  <a href="https://github.com/wezter96/spana/blob/main/.agents/skills/spana-testing/SKILL.md">Agent Skill</a>
</p>

**Enterprise capabilities. Startup speed.** Write one TypeScript E2E test for **Web, iOS, Android, macOS, Windows, Linux, Electron, Electrobun, and WebAssembly** (plus Android TV, tvOS, and HarmonyOS) with **0 required runtime dependencies**, Effect-native architecture, optional **FTLC `0.5.6`** native batch execution, zero-LLM property fuzzing, and a model-free stdio MCP server.

---

## Quick Start

```bash
npm install --save-dev spana-test   # or: bun add -d spana-test
npx spana install                   # managed headless Chromium
```

```ts
// spana.config.ts
import { defineConfig } from "spana-test";

export default defineConfig({
  apps: { web: { url: "http://localhost:3000" } },
  platforms: ["web"],
  reporters: ["console", "html"],
  artifacts: { outputDir: ".spana/artifacts", captureOnFailure: true },
});
```

```ts
// flows/login.flow.ts
import { flow } from "spana-test";

export default flow("user can log in", async ({ app, expect }) => {
  await app.tap({ testID: "email-input" });
  await app.inputText("user@example.com");
  await app.tap({ testID: "password-input" });
  await app.inputText("secret");
  await app.tap({ testID: "login-button" });
  await expect({ testID: "home-screen" }).toBeVisible();
});
```

```bash
npx spana validate-config
npx spana validate ./flows
npx spana test
```

> **Zero-dependency install:** `spana-test` ships with 0 required runtime dependencies. Add optional packages only when needed: `playwright-core` (Firefox/WebKit fallback, remote `wsEndpoint`, branded channels), `axe-core` (WCAG audits), `@cucumber/gherkin` + `@cucumber/messages` + `@cucumber/cucumber-expressions` (`.feature` files), or `effect` (types for custom Effect drivers).

---

## Migrate, Batch & Fuzz

### Migrate from Playwright (`spana migrate`)

```bash
npx spana migrate --dry-run --out spana
npx spana migrate --out spana
```

### Compiled Batch Flows (`flow.batch()` / `flowMatrix.batch()` + FTLC `0.5.6`)

Declare deterministic plans once and Spana automatically executes them via the native `spana-ftlc` binary over stdin JSON (`--no-ftlc` falls back transparently to JS/TS Direct CDP):

```ts
import { flowMatrix } from "spana-test";

export default flowMatrix.batch(
  "Context Manager",
  {
    axes: { workspace: ["weyland", "tyrell"] as const, role: ["admin", "viewer"] as const },
    affinityBy: "workspace",
  },
  ({ case: c }) => [
    { op: "evaluate", label: "bootCase", expr: `window.__spanaBoot(${JSON.stringify(c)})` },
    { op: "expectVisible", selector: { testID: "cm-title" } },
    { op: "expectText", selector: { testID: "role-badge" }, text: c.role, exact: true },
  ],
);
```

```bash
npx spana install ftlc
npx spana test --ftlc
```

### Zero-LLM Property Fuzzing (`spana fuzz`)

Checks built-in invariants (no page errors, no `console.error`, no HTTP 5xx, no broken images) or custom 3-valued LTL temporal specs from `spana-test/fuzz`, and shrinks any violation with `ddmin` into a standalone `.flow.ts` regression test:

```bash
npx spana fuzz --url http://127.0.0.1:3000 --steps 200 --export-flow flows/fuzz-repro.flow.ts
```

---

## Architecture & Supported Platforms

<p align="center">
  <img src="https://raw.githubusercontent.com/wezter96/spana/main/docs/assets/architecture-dual-channel.svg" alt="Spana dual-channel architecture routing flows through DOM and native lanes" width="100%" />
</p>

| Platform                  | Engines & DOM Channels                                                                                           |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| **Web / RN Web**          | Direct CDP (default Chromium), Blood Browser, Firefox BiDi, Safari WebDriver, Obscura, Lightpanda, or Playwright |
| **Android**               | Lean Agent (`app_process`, default), Direct UiAutomator2, or zero-VM `apksim` + Android CDP / `spana-bridge`     |
| **iOS**                   | Direct WDA + `spana-ios-hid` (macOS) or `agent-sim` (`x86Sim` on Linux CI) + WebKit Inspector / `spana-bridge`   |
| **macOS (native)**        | Persistent Swift AX/CGEvent daemon (`auto` / `native`), JXA, `computer-use`, Appium Mac2, or `o-negative`        |
| **Windows (native)**      | Persistent PowerShell UIA daemon (`auto` / `daemon`), per-call UIA, or WinAppDriver (`.exe` / UWP / MSIX)        |
| **Linux (native)**        | O-negative / Blood apps (`ONEG_TEST` v1) with shared headless `Xvfb` (generic AT-SPI not yet added)              |
| **Electron / Electrobun** | Direct Electron CDP / CEF / WebView2 / WebKit Inspector + `spana-bridge` (zero ChromeDriver)                     |
| **WASM**                  | `in-process` with linear-memory snapshots (`snapshotMemory: true`), `wasi`, or `wasmtime`                        |
| **TV & HarmonyOS**        | `android-tv`, `tvos`, and `harmonyos`                                                                            |

See [ARCHITECTURE.md](https://github.com/wezter96/spana/blob/main/ARCHITECTURE.md) and the [online architecture docs](https://spana.antonwester.se/architecture/overview/).

---

## Benchmarks

### Cross-Platform Real-CLI Suite (8 Frameworks)

<p align="center">
  <img src="https://raw.githubusercontent.com/wezter96/spana/main/docs/assets/benchmark-cross-platform.svg" alt="Cross-Platform E2E Benchmark — Spana vs Playwright Test vs WebdriverIO" width="100%" />
</p>

- **Web 40 flows (Linux x64, 4w):** Spana `hot-cache` **1,066 ms** (**2.20×** PW) · `fresh` **2,107 ms** (**1.11×** PW) · `hydrated*` **933 ms** (**2.51×** PW) vs Playwright **2,340 ms** and WDIO **4,126 ms**
- **Electron 35 (10 flows, M4 Pro):** Spana **2,217 ms** vs WDIO **5,537 ms** (**2.50× faster**)
- **Android Compose (6 flows, M4 Pro):** Spana `apksim` **1,309 ms** (0 s VM boot) · Lean Agent warm **3,313 ms** (**5.07×** WDIO warm) · Lean Agent cold **8,566 ms** (**1.96×** WDIO warm) · Direct UA2 cold **10,708 ms** (**1.57×** WDIO warm) vs WDIO + Appium **16,800 ms**
- **iOS Simulators:** `simslim` cuts RAM **4.6×** on macOS; `agent-sim` (`x86Sim`) passes 5/5 on Linux x64 in **21.2 s**

### Scale & FTLC `0.5.6` Native Batch API (800 Compiled Flows)

<p align="center">
  <img src="https://raw.githubusercontent.com/wezter96/spana/main/docs/assets/benchmark-scale-ftlc.svg" alt="Scale and FTLC 0.5.6 Native Batch API 800-flow benchmark chart" width="100%" />
</p>

- **Linux x64 · Blood Browser `0.1.12` (16t):** `--ftlc` **954.5 ms median / 927 ms best** (`16w, 2b`, **1.40×** JS fallback) · raw `cdp-batch` **794.35 ms** (**1,007.1 flows/s**) · warm `--result-cache` **199 ms** (**6.22×** cold)
- **Apple M4 Pro · Chromium 159 (12c):** `--ftlc` **1,310 ms median** (`12w, 1b`, **1.29×** JS fallback) · warm `--result-cache` **150 ms** (**9.05×** cold)

Interactive explorer, raw runs, and reproduction scripts: [spana.antonwester.se/compare/](https://spana.antonwester.se/compare/).

---

## Coding Agents & MCP Server

Register the model-free stdio MCP server in Claude Code, Codex, Cursor, or Antigravity:

```json
{
  "mcpServers": {
    "spana": { "command": "npx", "args": ["spana", "mcp"] }
  }
}
```

Use `spana mcp --compact` for a single delta-compressed `spana_step` tool. Bundled agent resources:

- **Skill file:** `node_modules/spana-test/.agents/skills/spana-testing/SKILL.md`
- **LLM index:** [https://spana.antonwester.se/llms.txt](https://spana.antonwester.se/llms.txt)
- **Full single-file docs:** [https://spana.antonwester.se/llms-full.txt](https://spana.antonwester.se/llms-full.txt)

---

## Key CLI Commands

| Command                                         | Description                                              |
| ----------------------------------------------- | -------------------------------------------------------- |
| `spana test [path]`                             | Run `.flow.ts` / `.feature` suites (default: `./flows`)  |
| `spana migrate [--dry-run] [--out <dir>]`       | Convert Playwright Test suites to Spana                  |
| `spana install [chromium\|blood-browser\|ftlc]` | Install managed Chromium, Blood Browser, or `spana-ftlc` |
| `spana fuzz --url <url> [--spec <file>]`        | Zero-LLM property fuzzing + `ddmin` shrink-to-`.flow.ts` |
| `spana explore "<charter>"`                     | Autonomous charter-driven bug-bash explorer              |
| `spana mcp [--compact]`                         | Start the model-free stdio MCP server                    |
| `spana daemon [status\|stop]`                   | Manage warm Chromium / WDA / UA2 daemons                 |
| `spana studio` / `spana test --ui`              | Launch Spana Studio or interactive trace runner          |
| `spana doctor --json`                           | Inspect environment and driver readiness                 |
| `spana selectors` / `spana hierarchy`           | Inspect elements and suggested `{ testID }` selectors    |
| `spana validate [path]` / `validate-config`     | Validate flows and config without launching a target     |

Common CI flags: `--changed-since origin/main`, `--shard 1/4 --timings ci.json`, `--workers 8 --processes 2 --max-contexts-per-browser 8 --bail 1`, `--virtual-clock`, `--ftlc` / `--no-ftlc`, `--result-cache`, `--strict-cache`, `--reporter console,junit,github`.

## Documentation & License

- Documentation: [spana.antonwester.se](https://spana.antonwester.se/)
- 5-step optimization playbook: [fastest-path](https://spana.antonwester.se/getting-started/fastest-path/)
- Repository & changelog: [github.com/wezter96/spana](https://github.com/wezter96/spana)
- License: Apache-2.0
