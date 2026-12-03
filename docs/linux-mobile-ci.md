# Running All Platforms (Web, Android, iOS) on Linux CI

Spana can execute **Web**, **Android**, and **iOS** E2E suites entirely on x86-64 Linux (`ubuntu-24.04`) runners — avoiding slow software Android emulators and expensive macOS CI runners.

## Architecture Summary

| Platform               | Optimal Linux CI Engine                                                           | Boot Time             | Needs KVM?                                   | Needs GPU?                  | How Spana Connects                                                                                     |
| :--------------------- | :-------------------------------------------------------------------------------- | :-------------------- | :------------------------------------------- | :-------------------------- | :----------------------------------------------------------------------------------------------------- |
| **Web**                | Direct CDP (`chrome-headless-shell`)                                              | ~0.2 s                | No                                           | No                          | Native CDP WebSocket + multi-context pool                                                              |
| **Android**            | **Redroid** (`execution.android.engine: "redroid"`)                               | **~10–15 s**          | **No** (native host kernel + `binder_linux`) | No (`guest` GL)             | `adb connect 127.0.0.1:<port>` -> existing `UiAutomator2` + WebView CDP + `spana-bridge`               |
| **Android (fallback)** | KVM Android Emulator (`engine: "emulator"`)                                       | ~25–45 s              | Yes (`/dev/kvm`)                             | No (`swiftshader_indirect`) | `adb` -> `UiAutomator2` + WebView CDP                                                                  |
| **iOS (experimental)** | **`agent-sim`** or **`x86Sim`** (`execution.ios.engine: "agent-sim" \| "x86sim"`) | **~12–30 s** (cached) | **No** (Darling + dynarmic)                  | No (`lavapipe` CPU Vulkan)  | Out-of-process CLI (`snapshot --json`, `tap`, `type`, `swipe`, `screenshot`) + optional `spana-bridge` |

> **Why not WebAssembly Android (Undroid / Unkernel) on Linux?**
> Undroid compiles Linux to WebAssembly + emulates ARM64 user space so Waydroid's LineageOS images can run in a _browser tab_. On Linux you already have a native Linux kernel: Redroid (or native Waydroid) runs at native CPU speed in ~10–15 s with full `adb` + `UiAutomator2` + WebView CDP support and zero Wasm/emulation overhead.

---

## Configuration (`spana.config.ts`)

```ts
import { defineConfig } from "spana-test";

export default defineConfig({
  apps: {
    web: { url: "http://127.0.0.1:3000" },
    android: {
      packageName: "com.example.app",
      appPath: "./builds/app-release.apk",
    },
    ios: {
      bundleId: "com.example.app",
      // Accepts a simulator .app, unencrypted .ipa, .xcarchive, .tar.gz/.zip, or URL
      appPath: "./builds/MyApp.app",
    },
  },
  platforms: ["web", "android", "ios"],
  parallelPlatforms: true,
  execution: {
    web: {
      engine: "cdp",
      headless: true,
      maxContextsPerBrowser: 4,
    },
    android: {
      engine: "redroid", // or "auto" (uses connected ADB -> AVD -> Redroid)
      disableAnimations: true,
      redroid: {
        image: "redroid/redroid:14.0.0-latest",
        width: 1080,
        height: 2400,
        dpi: 420,
        gpuMode: "guest",
      },
    },
    ios: {
      // "auto" uses WDA on macOS and automatically picks `agent-sim` or `x86sim` on Linux
      engine: "auto",
      linuxSimulator: {
        usePool: true, // leases phones from `agent-sim pool up N` / `x86sim pool up N`
        fidelity: "fast", // 2x rendering + reduced motion for faster CI
        dataDir: process.env.X86SIM_DATA, // e.g. "/mnt/x86sim" on GitHub Actions
      },
    },
  },
});
```

---

## Android on Linux CI (Redroid)

1. Load the Linux kernel binder driver (one-time per runner boot):
   ```bash
   sudo apt-get install -y "linux-modules-extra-$(uname -r)"
   sudo modprobe binder_linux devices="binder,hwbinder,vndbinder"
   ```
2. Verify readiness with Spana:
   ```bash
   spana doctor --platform android
   ```
3. Run single or parallel workers:
   ```bash
   # Spana automatically boots 2 Redroid containers on loopback ports 5555 & 5556,
   # disables animations, runs UiAutomator2 + WebView CDP in parallel, and removes them on exit:
   spana test --platform android --parallel --workers 2
   ```

If your Linux runner kernel does not provide `binder_linux`, Spana falls back cleanly to standard KVM emulators (`execution.android.engine: "emulator"`).

---

## iOS on Linux CI (`agent-sim` / `x86Sim`)

1. Install [`agent-sim`](https://github.com/Developing-Gamer/agent-sim) (recommended for headless CI — includes phone pools with KSM memory sharing, 2x fast fidelity, and built-in GitHub Action) or [`x86Sim`](https://github.com/x86sim/x86sim) on an x86-64 Ubuntu 24.04+ host.
2. Verify readiness:
   ```bash
   spana doctor --platform ios
   ```
3. Boot a warm pool and run Spana in parallel:
   ```bash
   agent-sim pool up 2
   spana test --platform ios --parallel --workers 2
   ```

### Important Operational & Licensing Notes for Linux iOS

- **Apple EULA:** `x86Sim` / `agent-sim` downloads Apple's real iOS Simulator runtime (~8 GB compressed, ~27 GB unpacked) directly from Apple's public catalog onto Linux. Apple's Xcode/SDK license restricts Apple runtimes to Apple-branded hardware. Spana does not bundle or redistribute any Apple software and only invokes your local `agent-sim`/`x86sim` binary out-of-process — ensure your usage complies with your organization's legal policy (or use macOS runners / Appium cloud farms where required).
- **Resource sizing:** Plan ~2.5–3 GB RAM per booted phone (3 phones share ~6.8 GB with KSM enabled) and ~45 GB free disk during first-time runtime unpack (`/mnt` on GitHub-hosted runners). Because the unpacked runtime (~27 GB) exceeds GitHub Actions' default 10 GB cache cap, use a self-hosted Linux runner or raise the repository cache quota for sub-minute CI runs.
- **Hybrid WebView apps:** Adding `spana-bridge` to your test build unlocks ~1 ms DOM queries and ~40 ms fast state resets on Linux iOS just like on macOS WDA.
- **GPL separation:** `x86Sim` is GPL-3.0-or-later; Spana invokes it strictly out-of-process as an external CLI tool.

---

## Reference GitHub Actions Workflow

See `.github/workflows/linux-mobile-e2e.yml` for a complete, ready-to-run all-Linux (`ubuntu-24.04`) workflow covering Web, Android (Redroid with automatic KVM fallback), and iOS (`agent-sim` pool).
