---
title: Spana vs Appium & WebdriverIO
description: Detailed mobile & hybrid E2E comparison of Spana's lean Android agent, macOS Simulator HID, and Linux agent-sim against Appium and WebdriverIO.
---

Teams migrating from **WebdriverIO + Appium** to Spana usually hit the same bottleneck: every test
step pays extra HTTP proxy hops (`client → Appium server → UiAutomator2 / WDA`) and slow
XCTest / UiAutomator2 gesture waits.

Spana eliminates the Appium server entirely and replaces the slow OS automation paths with lean
native engines on **Android**, **macOS iOS Simulators**, and **Linux iOS Simulators**, while keeping
direct WDA/UiAutomator2 support for physical USB devices.

## Real-World 95-Flow Hybrid App Suite (Capacitor 9)

Same devices, binaries, timeouts (`30s`), `retries: 0`, `workers: 1`, and identical assertions —
measured against an existing production WebdriverIO + Appium suite:

| Platform                |       Spana (`0.34.0`, pre-async/HID) | WebdriverIO + Appium | Result                                                                       |
| ----------------------- | ------------------------------------: | -------------------: | ---------------------------------------------------------------------------- |
| **Android 16 Emulator** |   **736 s** (91 pass, 0 fail, 3 skip) |                860 s | **14.4% faster** out of the box (even before `0.34.2` async gestures + JPEG) |
| **iOS 27 Simulator**    | **1,154 s** (91 pass, 2 fail, 2 skip) |              1,198 s | **Faster** with identical pass/fail parity (before `0.35.0` Simulator HID)   |

## Per-Operation Speed: Spana Lean Engines vs Appium (UiAutomator2 / WDA)

### Android Emulator (`spana-android-agent` vs UiAutomator2)

| Operation                  |    Spana Lean Agent (`0.34.2+`) | Appium + UiAutomator2 | Speedup            |
| -------------------------- | ------------------------------: | --------------------: | ------------------ |
| **Startup / reconnect**    | **362 ms** cold / **6 ms** warm |       ~1,040–3,000 ms | **3–170× faster**  |
| **Hierarchy dump**         |             **21–83 ms** (JSON) |     ~250–600 ms (XML) | **5–10× faster**   |
| **Native element find**    |              **4–5 ms** (1-RTT) |           ~150–400 ms | **30–80× faster**  |
| **Tap**                    |   **56 ms** (async `ACTION_UP`) |           ~180–350 ms | **3–6× faster**    |
| **Swipe (250 ms gesture)** |                      **303 ms** |       ~1,366–3,892 ms | **4.5–12× faster** |
| **Screenshot**             | **70 ms** JPEG / **410 ms** PNG |       ~450–900 ms PNG | **6–12× faster**   |

### iOS Simulator (macOS `spana-ios-hid` & Linux `agent-sim` vs Appium + WDA)

| Operation            | Spana macOS (`spana-ios-hid`) |            Spana Linux (`agent-sim`) | Appium + WDA / XCTest |
| -------------------- | ----------------------------: | -----------------------------------: | --------------------: |
| **Hierarchy dump**   |             ~200–560 ms (WDA) |   **34–104 ms** (median **77.7 ms**) |           ~200–600 ms |
| **Tap**              |    **37.7 ms** (16.9 ms fast) | **~42 ms** `simhid.sock` / 82 ms CLI |           ~350–500 ms |
| **Swipe**            | **243.5 ms** (200 ms gesture) |          **290 ms** (300 ms gesture) |         ~700–1,200 ms |
| **Screenshot (PNG)** |    **127.3 ms** (`simctl io`) |                       **143–154 ms** |           ~250–600 ms |
| **Linux CI Runners** |                    macOS only |          **Yes (4–8+ phones / box)** |            macOS only |

## Architecture Differences

| Capability                      | Spana                                                                                                            | WebdriverIO + Appium                                  |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| **Appium server required**      | No (direct native engines; Appium optional for clouds)                                                           | Yes (for mobile)                                      |
| **Hybrid WebView DOM**          | Dual-channel: native + direct CDP / WebKit Inspector / `spana-bridge` without manual `switchContext` boilerplate | Manual context switching (`NATIVE_APP` ↔ `WEBVIEW_*`) |
| **iOS & Android on Linux CI**   | Yes ([Linux Mobile CI guide](/guides/linux-mobile-ci/))                                                          | Android only on Linux; iOS requires macOS             |
| **Real Safari / Selenium Grid** | Uses Playwright WebKit (not Safari WebDriver)                                                                    | Full real Safari & Selenium/Appium Grid               |

## When to pick WebdriverIO + Appium instead

- You already have a large Appium Grid or require **real Safari WebDriver**, **tvOS**, **Roku**,
  or **macOS/Windows native desktop** drivers.
- Your team writes tests in **Java, Python, C#, or Ruby** rather than TypeScript.

[See the full 9-framework comparison →](/compare/) · [Spana vs Playwright →](/compare/spana-vs-playwright/)
