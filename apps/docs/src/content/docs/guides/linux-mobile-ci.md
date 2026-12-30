---
title: Running iOS & Android on Linux CI Runners
description: Run 99% of your iOS and Android E2E suite super fast on x86-64 Linux CI runners using Spana's lean Android agent and agent-sim (x86Sim), saving macOS & physical devices for final release gates.
---

Yes — Spana lets you run **both Android and iOS native E2E tests on x86-64 Linux CI runners**, so
99% of PR and branch testing runs fast and cheaply on Linux emulators/simulators while physical
devices (or macOS runners) stay reserved for the final 1% release gate.

## Architecture: 99% Fast Simulators/Emulators + 1% Physical Devices

| Platform           | Fast CI / Dev Engine (99%)                                                                                                                        | Physical Device Gate (1%)                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| **Android**        | KVM Android Emulator + **Spana Lean Agent** (`spana-android-agent.jar`, zero-APK `app_process`, 4–5 ms finds, 56 ms taps, 70 ms JPEG screenshots) | USB Android device with the same lean agent (auto-fallback to UiAutomator2)                                 |
| **iOS (Linux CI)** | **`agent-sim`** (`x86Sim`) + persistent **`simhid.sock`** (~42 ms taps, 78 ms JSON snapshots, multi-phone `agent-sim pool`)                       | USB iPhone via direct WDA + `iproxy` (W3C `/actions` tap + cached window size) or BrowserStack / Sauce Labs |
| **iOS (macOS)**    | **macOS Simulator + `spana-ios-hid`** (IndigoHID on Xcode 15–26, DTUHID on Xcode 27+, 38 ms taps, 127 ms `simctl` PNG screenshots)                | Same USB iPhone WDA path                                                                                    |

## Android on Linux CI (KVM + Lean Agent)

Spana enables its lean on-device `app_process` agent automatically (`apps.android.engine: "auto"`)
and uses fast in-process `am start -W --activity-clear-task` activity resets between flows instead
of cold-booting ART/Compose on every test. On our 6-flow Jetpack Compose AVD suite (`sokhem35`),
every Spana Android mode beats WebdriverIO + Appium's warm median (`16,800 ms`):

- **Zero-VM `apksim` (`engine: "apksim"`):** **1,309 ms** (**12.8× faster**, no 90 s AVD boot; Compose subset)
- **Warm Lean Agent (`reuseRunningApp: true, warmAgent: true`):** **3,313 ms** (**5.07× faster** than WDIO warm)
- **Cold Lean Agent (default, per-flow activity reset):** **8,566 ms** (**1.96× faster** than WDIO warm)
- **Cold Direct UiAutomator2 (`engine: "uiautomator2"`, zero Appium):** **10,708 ms** (**1.57× faster** than WDIO warm)

To get maximum speed on Linux KVM emulators:

```ts title="spana.config.ts"
import { defineConfig } from "spana-test";

export default defineConfig({
  defaults: {
    disableAnimations: true, // sets Android window/transition/animator scales to 0 in one ADB call
  },
  apps: {
    android: {
      packageName: "com.example.app",
      appPath: "./builds/app-debug.apk",
      engine: "auto", // uses spana-android-agent.jar, falls back to Direct UiAutomator2
      syncInput: false, // async ACTION_UP (default): 56 ms taps, 303 ms swipes
      screenshotFormat: "jpeg", // ~70 ms vs ~410 ms PNG
      screenshotQuality: 80,
      // Optional warm mode (5.07× faster than WDIO warm when flows share app state):
      // reuseRunningApp: true,
      // warmAgent: true,
    },
  },
  execution: {
    warmDaemons: { enabled: true }, // ~6 ms warm reconnect between CLI runs
  },
});
```

:::note[Warm Android daemon & `UiAutomation`]
When `execution.warmDaemons.enabled: true` is set on Android, `SpanaAgent` stays running after the
test run and holds the device's single `UiAutomation` connection (so `uiautomator dump`, Appium, or
another runner on the same device will fail until it is stopped). That is ideal on dedicated CI
emulators; on shared devices, stop it with:

```bash
adb -s <serial> shell pkill -f com.spana.agent.SpanaAgent
```
:::

## iOS on Linux CI (`agent-sim` / `x86Sim`)

:::caution[Apple Xcode & macOS licence]
Apple's Xcode and macOS software licences restrict running the iOS Simulator to Apple-branded
hardware. Teams with strict licence compliance reviews should keep iOS CI on macOS runners (using
Spana's `spana-ios-hid` + `simctl clone` pools below) and use Linux runners for Web and Android.
:::

Spana integrates directly with
[`Developing-Gamer/agent-sim`](https://github.com/Developing-Gamer/agent-sim) (built on `x86Sim`),
which runs Apple's iOS Simulator runtime natively on x86-64 Linux without a Mac or GPU.

### 1. Host requirements

- **CPU:** x86-64 Linux, 8+ cores (Zen 4/5 or recent Intel recommended; 16–32 threads can run a
  parallel pool of 4–8 phones).
- **RAM & Disk:** 16+ GB RAM, 60+ GB free disk (one-time `agent-sim setup` downloads ~8 GB of
  Apple's iOS runtime and takes ~20–30 min).
- **OS:** Ubuntu 24.04 LTS recommended.
  - _Ubuntu 26.04 note:_ `darlingserver` currently links against `libxml2.so.2`, while Ubuntu 26.04
    ships `libxml2.so.16`. Providing a `libxml2.so.2` compat library in `/usr/local/lib` +
    `ldconfig` resolves it.

### 2. Install & boot on your Linux runner

```bash
curl -fsSL https://raw.githubusercontent.com/Developing-Gamer/agent-sim/main/install.sh | bash
agent-sim setup      # one-time (~20–30 min): installs x86Sim, iOS runtime, default phone "p"
agent-sim up         # boots to home screen in ~12–19 s on Zen 5
```

For parallel CI shards on a multi-core Linux host, pre-boot a pool of phones and pass `--workers N` — Spana automatically checks out phones via `agent-sim pool take` and releases them on teardown:

```bash
agent-sim pool up 4                      # keep 4 booted iOS simulators ready in parallel
npx spana test --platform ios --workers 4 # Spana auto-takes 4 pool phones & releases on exit
```

### 3. Configure Spana

On Linux, `apps.ios.engine: "auto"` automatically selects `agent-sim` when it is on `PATH` (or
pin it explicitly with `engine: "agent-sim"`):

```ts title="spana.config.ts"
import { defineConfig } from "spana-test";

export default defineConfig({
  defaults: {
    disableAnimations: true, // Web instantAnimations + Android animation_scale=0 + iOS ReduceMotion
  },
  apps: {
    ios: {
      bundleId: "com.example.app",
      appPath: "./builds/MyApp.ipa", // .ipa (auto-converted) or simulator .app / .tar.gz / .zip
      engine: "auto", // selects agent-sim on Linux, WDA + spana-ios-hid on macOS
      agentSimDevice: process.env.AGENT_SIM_DEVICE ?? "p",
    },
  },
});
```

Spana automatically reads the phone's exact logical screen dimensions from x86Sim's `sim.env`,
streams touches/swipes/pinches directly over `simhid.sock` (falling back to the `agent-sim` CLI if
unavailable), and maps `agent-sim snapshot --json` elements (native + WebKit WebContent) onto
Spana's `XCUIElementType*` model so existing iOS selectors work unchanged.

### 4. Honest caveats for Linux iOS CI

- **Hybrid WKWebView JS `evaluate()`:** `agent-sim` does not yet expose Safari Web Inspector
  (`webinspectord`). Native + WebKit accessibility elements (`snapshot`, `tap`, `type`, `swipe`)
  work out of the box; if your hybrid Capacitor/Ionic flows need direct DOM `evaluate()` or
  network interception on Linux, include [`spana-bridge`](/guides/fast-toolchain/) in your test
  build.
- **Early-stage runtime & Apple EULA:** `x86Sim` / `agent-sim` is actively evolving (some subcommands
  like `pinch` / `location` / `privacy` require newer `agent-sim` builds), and running Apple's iOS
  runtime on non-Apple hardware has Apple licensing considerations — check your organization's
  policy and keep a macOS / physical-device release gate for final App Store sign-off.

## iOS on macOS Runners (`spana-ios-hid`)

When running on Apple Silicon macOS runners or developer Macs, Spana automatically accelerates iOS
Simulators without any extra setup:

```ts title="spana.config.ts"
export default defineConfig({
  apps: {
    ios: {
      bundleId: "com.example.app",
      inputEngine: "auto", // spana-ios-hid (~38 ms taps, Xcode 15-26 IndigoHID & Xcode 27+ DTUHID)
      tapStrategy: "actions", // W3C POST /actions fallback for physical devices
      screenshotFormat: "png", // ~127 ms direct simctl PNG on Simulator; set "jpeg" for fast WDA JPEG
      reduceMotion: true, // optional: instant cross-fades instead of 350–500 ms iOS slide animations
    },
  },
});
```

Run `npx spana doctor --platform ios` to verify whether `ios-simulator-hid` (macOS) or
`ios-agent-sim` (Linux) is active.

See the full live-measured numbers across all runners on the [Comparison & Benchmarks page](/compare/#native-mobile-runners-spana-lean-engines-vs-uiautomator2-wdaxctest--appium).
