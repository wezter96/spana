---
title: Drivers
description: Driver architecture — Playwright, direct CDP, UiAutomator2, WebDriverAgent, and the thin client model.
---

Drivers are Effect services: every operation returns `Effect<A, DriverError>`, and runtime resources are acquired and released through `Scope`s. Event sources exposed to flows are consumed as `Stream`s.

All platform interaction in spana flows through the `RawDriverService` interface. Platform-specific drivers implement this interface as thin clients (HTTP for UiAutomator2 / WebDriverAgent / Appium, CDP or Playwright for browsers and desktop webviews). The core methods carry no selection logic, no auto-wait, no retry — just raw platform calls.

## RawDriverService interface

```ts
// Simplified — see src/drivers/raw-driver.ts for the full interface.
interface RawDriverService {
  dumpHierarchy(): Effect.Effect<RawHierarchy, DriverError>;
  tapAtCoordinate(x: number, y: number): Effect.Effect<void, DriverError>;
  doubleTapAtCoordinate(x: number, y: number): Effect.Effect<void, DriverError>;
  longPressAtCoordinate(x: number, y: number, duration: number): Effect.Effect<void, DriverError>;
  swipe(
    startX: number,
    startY: number,
    endX: number,
    endY: number,
    duration: number,
  ): Effect.Effect<void, DriverError>;
  inputText(text: string): Effect.Effect<void, DriverError>;
  pressKey(key: string): Effect.Effect<void, DriverError>;
  hideKeyboard(): Effect.Effect<void, DriverError>;
  takeScreenshot(): Effect.Effect<Uint8Array, DriverError>;
  getDeviceInfo(): Effect.Effect<DeviceInfo, DriverError>;
  launchApp(bundleId: string, opts?: LaunchOptions): Effect.Effect<void, DriverError>;
  stopApp(bundleId: string): Effect.Effect<void, DriverError>;
  killApp(bundleId: string): Effect.Effect<void, DriverError>;
  clearAppState(bundleId: string): Effect.Effect<void, DriverError>;
  openLink(url: string): Effect.Effect<void, DriverError>;
  back(): Effect.Effect<void, DriverError>;
  evaluate<T>(
    script: string | ((...args: any[]) => T),
    ...args: unknown[]
  ): Effect.Effect<T, DriverError>;

  // Optional capabilities (present only on drivers that support them):
  // pinch / zoom / multiTouch, webview contexts, domChannel, network mocking,
  // cookies / auth state, tabs, console logs / JS errors / HAR, WebAuthn virtual authenticator.
  domChannel?: DomChannel;
}
```

The Smart Layer (`coordinator.ts`, `auto-wait.ts`, `element-matcher.ts`, `channel-resolver.ts`) is the main consumer of this interface. Flow authors do not normally use it directly (the debug REPL exposes it as `driver`). The optional `domChannel` is the one place selectors reach a driver: web drivers and the in-app `spana-bridge` use it to resolve and act on elements inside the page.

## Driver architecture

```mermaid
graph LR
    subgraph CLI process [CLI process — Bun/TS]
        RD[RawDriverService]
    end

    subgraph Android
        UA2[UiAutomator2 APK server\nport 6790 on device\nADB-forwarded to host port 8200+]
    end

    subgraph iOS
        WDA[WebDriverAgent XCTest\nport 8100+\niproxy-forwarded on physical devices]
    end

    subgraph Web
        PW[Chromium\nPlaywright or direct CDP]
    end

    RD -- HTTP --> UA2
    RD -- HTTP --> WDA
    RD -. CDP .-> PW
```

## Web drivers (Playwright, direct CDP, Lightpanda)

The web engine is selected with `execution.web.engine` (`resolveWebEngine()` in `src/runtime/local.ts`):

| Engine                   | Driver                         | Notes                                                                                                                                                                                                                                                            |
| ------------------------ | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"playwright"` (default) | `src/drivers/playwright.ts`    | Uses `playwright-core`. Supports `chromium`, `firefox`, `webkit`, `channel`, `wsEndpoint`, and HAR recording.                                                                                                                                                    |
| `"cdp"`                  | `src/drivers/cdp-browser.ts`   | Launches Chromium itself (or attaches to `execution.web.cdpUrl`) and talks to it over a raw CDP WebSocket, with no Playwright client. Auto-attaches to cross-origin (out-of-process) iframes. Supports push-based `Page.startScreencast` ring-buffer filmstrips. |
| `"blood-browser"`        | `src/drivers/blood-browser.ts` | Downloads (`spana install blood-browser`, pinned SHA-256) and launches Blood Browser (~26 MB MIT browser written in Blood, zero Chromium), driven over Direct CDP. Defaults to `8` targets per front process.                                                    |
| `"obscura"`              | `src/drivers/obscura.ts`       | Downloads (`spana install obscura`, pinned SHA-256) and launches the obscura light engine over Direct CDP.                                                                                                                                                       |
| `"bidi"`                 | `src/drivers/bidi-browser.ts`  | Standalone direct W3C WebDriver BiDi client for Firefox (zero `playwright-core`), with optional `warmBrowser: true` daemon reuse and `app.batch()`.                                                                                                              |
| `"lightpanda"`           | `src/drivers/cdp-browser.ts`   | Connects over CDP to an already-running Lightpanda server at `execution.web.cdpUrl` (default `http://127.0.0.1:9222`). spana does not start Lightpanda.                                                                                                          |
| `"auto"`                 | —                              | Picks `"cdp"` when the browser is Chromium and neither `wsEndpoint` nor `channel` is set; otherwise `"playwright"`.                                                                                                                                              |

- The `playwright` and `cdp` engines launch the browser (or attach to `cdpUrl` / `wsEndpoint`); all engines navigate to `apps.web.url` (default `http://localhost:3000`) and expose the page via the `RawDriverService` interface.
- `dumpHierarchy()` walks the DOM inside the page (`page.evaluate` on Playwright, `Runtime.evaluate` on CDP) and returns it as structured JSON.
- Coordinate taps are issued via `page.mouse.click(x, y)` on Playwright and `Input.dispatchMouseEvent` on CDP.
- Both drivers expose a DOM channel, so the Smart Layer can resolve selectors inside the page.

Desktop targets use the same web parser: Electron (`src/drivers/electron-cdp.ts`: starts Electron with `--remote-debugging-port` and drives it with the Direct CDP engine; `apps.electron.engine: "playwright"` uses `src/drivers/electron.ts` and `_electron`) and Electrobun (`src/drivers/electrobun.ts`, CDP or WebKit inspector).

## Android driver (UiAutomator2)

The Android driver is a pure HTTP client that talks to the UiAutomator2 APK server running on the device.

**Setup sequence** (`src/drivers/uiautomator2/installer.ts`):

1. spana installs the UiAutomator2 server and test APKs via ADB if they are not already on the device. The APKs come from `appium-uiautomator2-server`, which spana-test does not ship: install it next to spana-test (`bun add -d appium-uiautomator2-server`) or put the APKs in a local `drivers/android/` directory.
2. It starts the server on the device with `adb shell am instrument` (port 6790).
3. ADB port-forwarding maps device port 6790 to a local port (allocated from 8200).
4. The driver sends HTTP requests to `http://localhost:<forwarded-port>`.

With `execution.warmDaemons.enabled`, a healthy server from an earlier run is reused instead.

**Key endpoints** (all under `/session/:id`):

- `GET /source` — returns the full UI hierarchy as XML
- `POST /appium/gestures/click` — taps at coordinates
- `POST /appium/device/activate_app` — launches the app by package name

The driver parses the XML hierarchy in TypeScript and produces the unified `Element` tree. No XML parsing happens in the APK.

## iOS driver (WebDriverAgent)

The iOS driver is a pure HTTP client that talks to the WebDriverAgent (WDA) XCTest bundle running on the simulator or device.

spana finds the WDA Xcode project in `appium-webdriveragent`, which spana-test does not ship (install it next to spana-test with `bun add -d appium-webdriveragent`, or use a local `drivers/ios/WebDriverAgent/` directory), and builds it with `xcodebuild` (`src/drivers/wda/installer.ts`).

**Simulator setup:**

1. On first use for a simulator, spana runs `xcodebuild build-for-testing` without code signing and caches the build in `.wda-builds/<udid>`.
2. It starts WDA with `xcodebuild test-without-building` on a port allocated from 8100.
3. The driver sends HTTP requests to `http://localhost:<port>`.

**Device setup:**

1. With `apps.ios.signing.teamId` set, spana builds WDA for the device with `DEVELOPMENT_TEAM` and `CODE_SIGN_IDENTITY` (default `"Apple Development"`), then starts it.
2. `iproxy` (from `libimobiledevice`) forwards the device port to a local port.
3. The driver connects to the forwarded port.

Without `signing`, spana assumes WDA is already running on the device and only opens the `iproxy` tunnel.

**Key endpoints** (all under `/session/:id`):

- `GET /source` — returns the full accessibility tree as XML
- `POST /wda/tap` — taps at coordinates
- `POST /wda/apps/launch` — launches the app by bundle ID

## In-app native bridge & persistent desktop/mobile daemons

- **`native-bridge` (`src/drivers/native-bridge/` + `native-bridge/SpanaNativeBridge.{swift,kt}`):** optional debug loopback TCP NDJSON bridge for iOS (SwiftUI/UIKit) and Android (Compose/View) delivering sub-millisecond hierarchy walks and 1-RTT `runBatch` without OS AX/XML dumps.
- **Persistent desktop daemons:** `src/drivers/macos/native-daemon.ts` (`macos-daemon/SpanaMacDaemon.swift`) and `src/drivers/windows/uia-daemon.ts` replace cold `osascript` / PowerShell subprocess spawns with persistent JSON-lines stdio workers (`macos.engine: "auto" | "native"`, `windows.engine: "auto" | "daemon"`).
- **Persistent `apksim` TCP & `android-agent` batching:** `src/drivers/apksim/driver.ts` reuses a keep-alive TCP socket (`warmApksim: true`), and `SpanaAgent.java` / `drivers/android-agent/` support 1-RTT `batch` RPCs.
- **Optional static FTLC accelerator (`packages/spana-ftlc/`, `include/spana/ftlc.hpp`):** installed via `spana install ftlc` (`src/core/ftlc-installer.ts`, pinned FTLC `0.5.6`, ~67 ms compile to a 285 KB ELF on Linux x64). `src/cli/ftlc-runner.ts` automatically hands `flow.batch()` and `flowMatrix.batch()` plans over stdin JSON (`src/core/ftlc-accel.ts`) for parallel `<ftl/sha256.h>` cache checks (`checkResultCacheWithFtlc`) and native multi-threaded Direct CDP execution (`runCdpBatchWithFtlc`), falling back transparently to JS/TS when absent or with `--no-ftlc`.

## O-negative native driver (Blood / Linux / macOS / mobile)

`src/drivers/o-negative/` speaks O-negative protocol v1 (`ONEG_TEST` JSON-lines over loopback TCP
with a CSPRNG auth token) to native Blood / O-negative apps on `linux`, `macos`, `ios`, and
`android`:

- Commands: `tree`, `tap`, `reach` (native scroll), `type`, `key`, `dark`, `idle`, `reset`, `shot`,
  and `pictures` (`EyeSeen` frame-phase profiler).
- Manages ref-counted shared headless `Xvfb` on Linux, per-worker isolated `ONEG_DIR` directories,
  live process reuse with `reset`, X11 `import` screenshot fallback, and duplicate `testID`
  detection (`extractDoubledTestIds()`).

## WebAssembly driver (linear-memory snapshots)

`src/drivers/wasm.ts` runs compiled `.wasm` modules via `"in-process"`, `"wasi"` (`node:wasi`), or
`"wasmtime"`. In `"in-process"` mode it caches compiled `WebAssembly.Module` instances and, with
`snapshotMemory: true` (default), snapshots initial linear memory after instantiation and restores
it in-place between flows instead of re-instantiating from scratch.

## Hierarchy parsing

Each platform returns a different hierarchy format:

| Platform                    | Format                          | Parser location                          |
| --------------------------- | ------------------------------- | ---------------------------------------- |
| Android                     | XML (UiAutomator ViewHierarchy) | `src/drivers/uiautomator2/pagesource.ts` |
| iOS                         | XML (WDA accessibility tree)    | `src/drivers/wda/pagesource.ts`          |
| Web / Electron / Electrobun | JSON (in-page DOM walk)         | `src/drivers/playwright-parser.ts`       |
| Linux / O-negative          | JSON (`ONEG_TEST` v1 `tree`)    | `src/drivers/o-negative/tree.ts`         |
| WASM                        | JSON (`spana_tree_json` export) | `src/drivers/wasm.ts`                    |

All parsers output the same unified `Element` type:

```ts
// Simplified from src/schemas/element.ts
interface Element {
  id?: string; // testID / resource-id / accessibility identifier
  text?: string;
  value?: string;
  accessibilityLabel?: string;
  resourceId?: string;
  elementType?: string;
  bounds: { x: number; y: number; width: number; height: number };
  enabled?: boolean;
  visible?: boolean;
  clickable?: boolean;
  focused?: boolean;
  attributes?: Record<string, string>;
  children?: Element[];
}
```

`element-matcher.ts` in the Smart Layer searches this tree for the selector — no platform-specific code required.

## Inspiration

The thin HTTP client approach used by the WDA and UiAutomator2 drivers was inspired by [maestro-runner](https://github.com/nicklassuperset/maestro-runner), a Go project that demonstrated how minimal HTTP clients can effectively drive device interaction without heavy abstractions. The web drivers follow a similar philosophy: the `cdp` engine speaks raw CDP over a WebSocket, and the `playwright` engine calls Playwright directly rather than wrapping it in additional layers.
