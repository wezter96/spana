---
title: HarmonyOS Testing (hdc + ArkWeb CDP + uitest)
description: Run Spana E2E tests on HarmonyOS emulators and phones using hdc, ArkWeb plain CDP over hdc fport, and uitest.
---

Spana includes a native **HarmonyOS** driver (`--platform harmonyos`) built directly on `hdc`,
`uitest`, and **ArkWeb plain CDP** — no Appium server required.

## How it works

- **Transport (`hdc`):** discovers emulators (`127.0.0.1:<port>`) and USB phones via
  `hdc list targets` and routes every command with `hdc -t <target>`.
- **Lifecycle:** installs signed `.hap` packages (`hdc install`), launches via
  `aa start -a <abilityName> -b <bundle>` (with `-U <url>` for deep links), stops via
  `aa force-stop`, and clears data via `bm clean -n <bundle> -d`.
- **DOM channel (ArkWeb plain CDP):** ArkWeb is Chromium-based and exposes DevTools on a fixed TCP
  port set by the app (`webDebuggingPort`). Spana forwards it automatically via
  `hdc -t <target> fport tcp:<hostPort> tcp:<webDebuggingPort>` and attaches its standard CDP DOM
  channel (`/json/version`, `/json/list`, CSS selectors, `evaluate()`, and secondary ArkWeb targets).
- **Native UI (`uitest`):** uses `uitest dumpLayout` (cached per step since dumps can take seconds
  on loaded hosts), `uitest uiInput click|doubleClick|longClick|swipe|text|keyEvent`, and
  `snapshot_display -f` for screenshots. System permission/update dialogs are dismissed via
  `acceptSystemAlert()` / `dismissSystemAlert()`.
- **Networking:** `hdc rport` automatically reverse-forwards `spana-bridge` when enabled; `hdcFport`
  and `hdcRport` are also exported for custom proxy setups.

## Configuration

```ts title="spana.config.ts"
import { defineConfig } from "spana-test";

export default defineConfig({
  apps: {
    harmonyos: {
      bundleId: "com.example.harmony",
      appPath: "./builds/entry-default-signed.hap",
      abilityName: "EntryAbility", // default
      webDebuggingPort: 9222, // ArkWeb DevTools TCP port forwarded via hdc fport
      // hdcTarget: "127.0.0.1:5555", // optional explicit target
    },
  },
});
```

Run tests and diagnostics:

```bash
npx spana doctor --platform harmonyos
npx spana test --platform harmonyos
```

:::tip[Sign-in flows on HarmonyOS]
On HarmonyOS, the external system browser runs outside the app's proxy configuration. For OAuth or
email/OTP sign-in flows under test, open the sign-in page inside an **in-app ArkWeb view** — it
appears as a second CDP target on `webDebuggingPort`, so Spana drives it directly over CDP without
leaving the app's network proxy.
:::
