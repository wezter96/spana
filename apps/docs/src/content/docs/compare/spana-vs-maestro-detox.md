---
title: Spana vs Maestro & Detox
description: How Spana compares to Maestro and Detox for iOS, Android, React Native, and hybrid Capacitor E2E testing — authoring, speed, Linux CI, and physical devices.
---

Mobile teams looking for a faster alternative to Appium usually evaluate **Spana**, **Maestro**,
and **Detox**. Each takes a different architectural bet:

- **Spana** — typed **TypeScript** (or Gherkin) tests that run across **Web, iOS, Android, Electron,
  and Electrobun**, driven by lean native engines (on-device Android `app_process` agent, macOS
  Simulator HID `spana-ios-hid`, Linux `agent-sim`, and direct WDA/CDP/WebKit Inspector).
- **Maestro** — declarative **YAML** flows optimized for quick authoring and mobile QA teams.
- **Detox** — **gray-box** synchronization compiled into your **React Native** app for fast,
  flake-resistant RN simulator runs.

## Side-by-Side Comparison

| Dimension                               | Spana                                                                                            | Maestro                                       | Detox                               |
| --------------------------------------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------- | ----------------------------------- |
| **Test language**                       | TypeScript (`.flow.ts`) & Gherkin (`.feature`)                                                   | YAML (with inline JS hooks)                   | JavaScript / TypeScript (Jest)      |
| **Platforms**                           | Web, iOS, Android, Electron, Electrobun, WASM                                                    | iOS, Android, Chromium (partial)              | React Native (iOS & Android)        |
| **Android engine**                      | Lean `app_process` agent (**4–5 ms** finds, **56 ms** taps) + UiAutomator2 fallback              | Maestro driver (gRPC / UiAutomator2)          | Gray-box Instrumentation / Espresso |
| **iOS Simulator engine**                | macOS **`spana-ios-hid`** (**37.7 ms** taps) + Linux **`agent-sim`** (**78 ms** snapshots) + WDA | XCTest / WDA                                  | Gray-box EarlGrey / Detox sync      |
| **iOS & Android on Linux CI**           | **Yes** (KVM Android + Linux `agent-sim` iOS)                                                    | Android on Linux; iOS needs macOS / cloud     | Android on Linux; iOS needs macOS   |
| **Physical USB iPhones**                | **Built-in** (direct WDA + `iproxy`)                                                             | Cloud-gated (Maestro Cloud)                   | Limited / complex setup             |
| **Hybrid WebViews (Capacitor / Ionic)** | **First-class** (direct CDP, WebKit Inspector, `spana-bridge`)                                   | Accessibility-only (no direct DOM/JS channel) | Not designed for WebView apps       |
| **AI agent MCP server**                 | **Built-in** (`spana mcp`, ~273 tokens/screen)                                                   | CLI / Maestro Studio                          | None built-in                       |

## Why Spana is fast without gray-box app instrumentation

Detox gets its speed by compiling gray-box hooks into a React Native binary. Spana achieves
comparable or faster per-action speeds **without requiring React Native or custom app builds**:

- **Android:** `spana-android-agent.jar` (zero-APK `app_process` daemon) delivers **4–5 ms** 1-RTT
  native element lookups, **56 ms** taps, **303 ms** 250 ms swipes, **70 ms** JPEG screenshots, and
  **6 ms** warm daemon reconnects.
- **iOS macOS Simulator:** `spana-ios-hid` injects touch & gesture events directly into
  `CoreSimulator`/`SimulatorKit` (IndigoHID on Xcode 15–26, DTUHID on Xcode 27+) for **37.7 ms**
  taps and **127 ms** lossless `simctl` PNG screenshots.
- **iOS Linux CI:** `agent-sim` (`x86Sim`) + `simhid.sock` runs full iOS simulators on x86-64 Linux
  with **34–104 ms** JSON snapshots (including WKWebView content) and **~42 ms** taps, scaling to
  **4–8+ parallel phones** per Linux runner.

## When to pick Maestro or Detox instead

- Pick **Maestro** if non-engineers author most of your mobile tests and you prefer zero-code YAML
  files over TypeScript.
- Pick **Detox** if you test **only** a pure React Native app and specifically want Detox's gray-box
  RN JS-thread / timer synchronization.

[See the full 9-framework comparison →](/compare/) · [Spana vs Playwright →](/compare/spana-vs-playwright/) · [Linux iOS & Android CI guide →](/guides/linux-mobile-ci/)
