---
title: Quick Start
description: Install spana, configure it, and run your first flow.
---

Start with a running web app and Node.js 20+ or [Bun](https://bun.sh). This guide runs a browser test first, then shows how to add mobile targets.

## 1. Install

```bash
npm install -D spana-test
# or
bun add -d spana-test
```

## 2. Create a config file

Create `spana.config.ts` at the root of your project. Set `url` to your running app.

```ts
import { defineConfig } from "spana-test";

export default defineConfig({
  apps: {
    web: { url: "http://localhost:3000" },
    android: { packageName: "com.example.app" },
    ios: { bundleId: "com.example.app" },
  },
  platforms: ["web"],
});
```

Start with `platforms: ["web"]` while getting familiar with the framework, then add `"android"` and `"ios"` once your device targets are set up.

## 3. Write a flow

Create `flows/checkout.flow.ts`. Replace the test IDs with the IDs of a button in your app and an element that appears after you tap it.

```ts
import { flow } from "spana-test";

export default flow("Checkout", async ({ app, expect }) => {
  await app.tap({ testID: "checkout" });
  await expect({ testID: "order-confirmation" }).toBeVisible();
});
```

The `testID` selector maps to `data-testid` on web, `accessibilityIdentifier` on iOS, and `resource-id` on Android. It is the preferred selector type.

## 4. Run

```bash
npx spana test
```

This discovers all `*.flow.ts`, `*.test.ts`, and `*.feature` files under `./flows` (or the `flowDir` in your config) and runs them against the configured platforms. Other `.ts` files in the folder are not picked up as flows.

### Run a single file

```bash
npx spana test flows/checkout.flow.ts
```

### Target a specific platform

```bash
npx spana test --platform android
```

### Filter by tag

```bash
npx spana test --tag smoke
```

## 5. View results

By default, results print to the console. To get structured JSON output:

```bash
npx spana test --reporter json
```

On failure, spana captures screenshots and diagnostics under `spana-output/` by default (configurable via `artifacts.outputDir`).

## Next steps

- [Configuration](/getting-started/configuration/) — all `defineConfig` options
- [Flows](/writing-tests/flows/) — `flow()` API, tags, timeouts
- [Selectors](/writing-tests/selectors/) — all selector types
- [CLI Commands](/cli/commands/) — all flags
