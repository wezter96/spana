---
title: Quick Start
description: Install spana (zero runtime dependencies), configure it, and run your first fast flow in under 2 minutes.
---

Start with a running web app and Node.js 20+ or [Bun](https://bun.sh). `spana-test` ships with
**zero required runtime dependencies** — no Playwright or Appium install is required for Chromium,
Electron, Android, or iOS.

:::tip[Already have a Playwright Test suite?]
Skip manual rewrites: run `npx spana migrate --dry-run --out spana` to preview an automatic
conversion of your specs and `playwright.config.ts`. See
[Migrating from Playwright](/guides/migrating-from-playwright/).
:::

## 1. Install

```bash
npm install -D spana-test
# or
bun add -d spana-test
```

Need a headless browser binary? Spana can fetch Chromium's `headless-shell` (or Blood Browser) for
you directly:

```bash
npx spana install
```

## 2. Create a config file

Create `spana.config.ts` at the root of your project (or run `npx spana init`). Set `url` to your
running app:

```ts title="spana.config.ts"
import { defineConfig } from "spana-test";

export default defineConfig({
  apps: {
    web: { url: "http://localhost:3000" },
    android: { packageName: "com.example.app" },
    ios: { bundleId: "com.example.app" },
  },
  platforms: ["web"],
  defaults: {
    instantAnimations: true, // ~6% faster with zero behavior change unless testing motion
  },
});
```

Start with `platforms: ["web"]`, then add `"android"` and `"ios"` once your emulator or simulator is
ready.

## 3. Write a flow

Create `flows/checkout.flow.ts`. Replace the test IDs with a button in your app and an element that
appears after you tap it:

```ts title="flows/checkout.flow.ts"
import { flow } from "spana-test";

export default flow("Checkout", async ({ app, expect }) => {
  await app.tap({ testID: "checkout" });
  await expect({ testID: "order-confirmation" }).toBeVisible();
});
```

The `testID` selector maps to `data-testid` on web, `accessibilityIdentifier` on iOS, and
`resource-id` on Android. It is the fastest and most resilient selector across platforms.

## 4. Run

```bash
npx spana test
```

Spana discovers all `*.flow.ts`, `*.test.ts`, and `*.feature` files under `./flows` (or `flowDir`
in your config) and runs headless local web suites in parallel automatically using Direct CDP.

### Common commands

```bash
npx spana test flows/checkout.flow.ts       # Run a single flow
npx spana test --platform android           # Target Android (no Appium needed)
npx spana test --tag smoke --workers 4      # Filter by tag with 4 workers
npx spana test --virtual-clock              # Skip page debounces & toast timers
npx spana test --last-failed                # Rerun only failures
npx spana test --debug-on-failure           # Open interactive REPL on first failure
```

## 5. View results & spot slow waits

By default, results print to the console along with a **time-sink report** showing the exact
`file:line` of any fixed sleeps or timed-out waits slowing your suite down.

```bash
npx spana test --reporter console,html,junit
```

On failure, Spana captures screenshots, DOM/accessibility hierarchies, console logs, and a
structured `failure-bundle.json` under `spana-output/` (`artifacts.outputDir`).

## Next steps

- **[Optimize your E2E suite](/getting-started/fastest-path/)** — 5-step playbook and copy-paste fast configs
- **[Write fast flows](/guides/fast-flows/)** — lessons from moving 500+ real Playwright flows to Spana
- **[Migrating from Playwright](/guides/migrating-from-playwright/)** — convert existing suites with `spana migrate`
- **[Virtual Clock](/guides/virtual-clock/)** — skip debounces, toasts, and session timeouts cleanly
- **[CI/CD Integration](/guides/ci-integration/)** — PR filtering (`--changed-since`), balanced sharding, and GitHub summaries
- **[Configuration](/getting-started/configuration/)** · **[Flows](/writing-tests/flows/)** · **[Selectors](/writing-tests/selectors/)** · **[CLI Commands](/cli/commands/)**
