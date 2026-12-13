---
title: Introduction
description: What spana is, why it exists, its dual-channel web-first engine, and its core principles.
---

Spana is an end-to-end testing framework built on [Effect](/guides/effect/). Run the same TypeScript test on the web, iOS, Android, Electron, and Electrobun. Start with a browser and add devices as you need them. You can run all five targets locally without Appium.

[Run your first test →](/getting-started/quick-start/)

## Why Spana

Suppose your checkout button appears on a website and in a React Native app. Give it the same test ID in both places. The test can tap it and check the result on either platform.

```ts title="flows/checkout.flow.ts"
import { flow } from "spana-test";

export default flow("Checkout", async ({ app, expect }) => {
  await app.tap({ testID: "checkout" });
  await expect({ testID: "order-confirmation" }).toBeVisible();
});
```

Spana uses two channels to handle interactions that cross the boundary between a web page and the operating system.

- **DOM queries** find elements inside the page, including Shadow DOM and same-origin frames. Spana watches for changes with `MutationObserver`.
- **Native actions** send touches through UiAutomator2 or WebDriverAgent. Use [platform-specific actions](/writing-tests/platform-specific/) such as `systemUI()` to handle a permission dialog outside your app.

## Key principles

- **Effect-native core.** Driver operations are `Effect`s with typed `DriverError`s, resources are acquired and released in `Scope`s, event sources are `Stream`s, and the Studio backend runs on `ManagedRuntime` + `Layer`.
- **Pure TypeScript (plus optional Gherkin / BDD).** Full autocomplete, imports, composable lazy fixtures (`createFlowWithFixtures`), and named setups (`defineSetup`). Works with both Bun and Node.js 20+.
- **Optional app bridge.** Works with zero app modification out of the box, and supports an opt-in `spana-bridge` WebSocket package for instant storage injection, fast reset, network mocking, and lazy idle detection across hybrid mobile and desktop shells.
- **Agent integration.** Ships a model-free stdio MCP server (`spana mcp`), a Verified Replay Cache for agentic steps (`.spana/cache/`), pluggable CI Filters (`filters` + `--changed-since`, including an optional LLM decision judge), and versioned `--json` envelopes on agent-facing commands.
- **Performance.** Speculative CLI browser pre-launch, an opt-in direct CDP web engine (no Playwright pipe), persistent warm Chromium/WDA/UA2 daemons, multi-context browser worker pools, `app.fill()` one-call form fills, `MutationObserver` reactive waits + optional `failFastWhenIdle`, `instantAnimations`, `blockResources`, and auto-persisted longest-first `--parallel` scheduling.

## Platform support

| Platform      | Driver / DOM Channel                                                                             | Notes                                                      |
| ------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| Web / RN Web  | Direct CDP (default for Chromium since 0.22), Playwright (`engine: "playwright"`), or Lightpanda | Also supports `wsEndpoint` for BrowserStack Automate Web   |
| Android       | Direct UiAutomator2 + Android CDP / `spana-bridge` (`adb reverse`)                               | Bundled APK server, persistent warm daemon                 |
| iOS Simulator | Direct WDA (warm session reuse) + WebKit Inspector / `webinspectord` / `spana-bridge`            | Bundled unsigned XCTest bundle                             |
| iOS Device    | Same WDA bundle + `iproxy` + WebKit / `spana-bridge`                                             | Re-signed via `codesign`; requires `iproxy`                |
| Electron      | Electron CDP (`--remote-debugging-port`) + `spana-bridge`                                        | Launches entry/binary or attaches via `cdpUrl` / `cdpPort` |
| Electrobun    | CEF / WebView2 CDP / WebKit Inspector + `spana-bridge`                                           | Supports native & CEF renderers                            |
| Appium Cloud  | Direct W3C Appium client (no WebdriverIO required)                                               | First-class BrowserStack & Sauce Labs helpers              |

## Monorepo structure

- `packages/spana` (`spana-test`) — core library, drivers, smart coordinator, MCP server, CI filters, Studio server, and CLI
- `packages/spana-bridge` (`spana-bridge`) — optional in-app WebSocket bridge for hybrid/desktop targets
- `apps/docs` — documentation & landing page (`https://spana.antonwester.se`)
- `apps/studio` — Spana Studio web UI (embedded into `spana-test`)
- `benchmarks/` — reproducible head-to-head framework and MCP agent benchmarks
