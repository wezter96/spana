---
title: Introduction
description: What spana is, why it exists, its dual-channel web-first engine, and its core principles.
---

Spana is an end-to-end testing framework built on [Effect](/guides/effect/) with **zero required
runtime dependencies**. Write one TypeScript test and run it on Web, iOS, Android, Electron, and
Electrobun — locally and in CI, without Playwright or Appium required.

[Run your first test →](/getting-started/quick-start/) ·
[Optimize an existing suite →](/getting-started/fastest-path/) ·
[Migrate from Playwright →](/guides/migrating-from-playwright/)

## Why Spana

Suppose your checkout button appears on a website and in a React Native or Capacitor app. Give it
the same test ID in both places. The same test taps it and checks the result on every target:

```ts title="flows/checkout.flow.ts"
import { flow } from "spana-test";

export default flow("Checkout", async ({ app, expect }) => {
  await app.tap({ testID: "checkout" });
  await expect({ testID: "order-confirmation" }).toBeVisible();
});
```

Spana uses two channels to handle interactions that cross the boundary between a web page and the
operating system:

- **DOM queries** find elements inside the page, including Shadow DOM and same-origin frames. Spana
  watches for changes with `MutationObserver`.
- **Native actions** send touches through Spana's Lean Android Agent, Direct UiAutomator2,
  `spana-ios-hid`, or WebDriverAgent. Use [platform-specific actions](/writing-tests/platform-specific/)
  such as `systemUI()` to handle a permission dialog or OAuth sheet outside your app.

## Key principles

- **Zero required runtime dependencies.** `spana-test` installs with 0 transitive dependencies —
  safe for strict SBOM / lockfile audits. Add `playwright-core`, `axe-core`, or Gherkin packages
  only when you use those optional features.
- **Effect-native core.** Driver operations are `Effect`s with typed `DriverError`s, resources are
  acquired and released in `Scope`s, event sources are `Stream`s, and the Studio backend runs on
  `ManagedRuntime` + `Layer`.
- **Pure TypeScript (plus optional Gherkin / BDD).** Full autocomplete, imports, composable lazy
  fixtures (`createFlowWithFixtures`), named setups (`defineSetup`), and automatic Playwright
  conversion via `spana migrate`. Works on both Bun and Node.js 20+.
- **Engineered for speed out of the box.** Direct CDP by default on Chromium (no Playwright pipe),
  speculative CLI browser pre-launch, `"hot-cache"` per-flow isolation, built-in **time-sink
  profiling**, [`--virtual-clock`](/guides/virtual-clock/) for skipping page debounces/toasts,
  multi-process `--workers` / `--processes` pools with cross-process `--bail`, Rust SIMD visual
  diffs, and longest-first CI sharding.
- **Optional app bridge.** Works with zero app modification out of the box, and supports an opt-in
  `spana-bridge` WebSocket package for instant storage injection, fast reset, network mocking, and
  idle detection across hybrid mobile and desktop shells.
- **Agent-native workflow.** Ships a model-free stdio MCP server (`spana mcp`), a Verified Replay
  Cache (`.spana/cache/`), fail-open PR CI Filters (`filters` + `--changed-since`), and versioned
  `--json` envelopes on agent-facing commands.

## Platform support

| Platform      | Driver / DOM Channel                                                                                               | Notes                                                                               |
| ------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| Web / RN Web  | Direct CDP (default for Chromium), Firefox WebDriver BiDi, Safari WebDriver, Blood Browser, Obscura, or Playwright | Zero Playwright needed for Chromium; supports `wsEndpoint` for BrowserStack Web     |
| Android       | Spana Lean Agent (`app_process`, default), Direct UiAutomator2, or zero-VM `apksim` + Android CDP / `spana-bridge` | Beats WDIO warm in every AVD mode (3.31 s warm / 8.57 s cold); zero Appium required |
| iOS Simulator | Direct WDA + `spana-ios-hid` (macOS, 38 ms taps) or `agent-sim` (`x86Sim` on Linux CI) + WebKit Inspector / bridge | Bundled unsigned WDA; `simslim` cuts macOS simulator RAM by 3.36×                   |
| iOS Device    | Direct WDA + `iproxy` + WebKit / `spana-bridge`                                                                    | Re-signed via `codesign`; requires `iproxy`                                         |
| Electron      | Direct Electron CDP (`--remote-debugging-port`) + `spana-bridge`                                                   | 2.50× faster than WDIO; zero ChromeDriver                                           |
| Electrobun    | CEF / WebView2 CDP / WebKit Inspector + `spana-bridge`                                                             | Supports native & CEF renderers                                                     |
| Appium Cloud  | Direct W3C Appium client (no WebdriverIO required)                                                                 | First-class BrowserStack & Sauce Labs helpers                                       |

## Monorepo structure

- `packages/spana` (`spana-test`) — core library, drivers, smart coordinator, MCP server, migrator, CI filters, Studio server, and CLI
- `packages/spana-bridge` (`spana-bridge`) — optional in-app WebSocket bridge for hybrid/desktop targets
- `apps/docs` — documentation & landing page (`https://spana.antonwester.se`)
- `apps/studio` — Spana Studio web UI (embedded into `spana-test`)
- `benchmarks/` — reproducible head-to-head framework, scale, visual-diff, and mobile benchmarks
