---
title: Migrating from Playwright
description: Convert a Playwright Test suite to Spana with spana migrate. Flags, output files, config mapping, TODO diagnostics and a step-by-step rollout.
---

`spana migrate` turns Playwright Test files into Spana flows. It reads your files, never runs them, and
keeps the originals. It does the repetitive part. You finish the calls it marks as `TODO`.

Not sure yet? Read [Spana vs Playwright](/compare/spana-vs-playwright/) first.

## Quick start

```bash
npm install --save-dev spana-test
npx spana migrate --dry-run --out spana    # show the plan, write nothing
npx spana migrate --out spana              # write to ./spana
npx spana validate-config spana/spana.config.ts
npx spana test --config spana/spana.config.ts
```

Use `--out` when your specs are named `*.test.ts`. Spana also picks up `.test.ts` files, so it would
find the Playwright originals next to the new flows.

## Options

```bash
spana migrate [targetDir] [options]
```

| Option              | What it does                                                                                |
| ------------------- | ------------------------------------------------------------------------------------------- |
| `targetDir`         | Folder to convert (default: the current folder)                                             |
| `--from playwright` | Source framework. `playwright` is the default and the only value                            |
| `--dry-run`         | Print the planned files and `TODO`s, write nothing                                          |
| `--write`           | Write the files. This is the default, and you cannot combine it with `--dry-run`            |
| `--out <dir>`       | Write to this folder with the same folder structure. Without it, flows go next to the specs |
| `--no-config`       | Convert the specs only. Use it when you already have a `spana.config.ts`                    |
| `--overwrite`       | Replace files that already exist. Without it they are reported as `skipped`                 |
| `--json`            | Print one JSON report for scripts and agents                                                |

`--overwrite` also replaces edits you made by hand. Commit first, or use `--out` with a new folder.

## What you get

| Source                   | Without `--out`     | With `--out spana`                         |
| ------------------------ | ------------------- | ------------------------------------------ |
| `e2e/login.spec.ts`      | `e2e/login.flow.ts` | `spana/e2e/login.flow.ts`                  |
| `playwright.config.ts`   | `spana.config.ts`   | `spana/spana.config.ts`                    |
| Helpers and page objects | Not changed         | Not copied; imports point to the originals |

It converts `*.spec` and `*.test` files (`.ts`, `.tsx`, `.js`, `.jsx`, `.mts`, `.cts`, `.mjs`, `.cjs`)
that import `@playwright/test`. It ignores `node_modules`, `dist`, `build`, `coverage`, `test-results`,
`playwright-report` and folders that start with a dot.

### Example

```ts title="e2e/login.spec.ts"
import { test, expect } from "@playwright/test";

test("user can sign in", async ({ page }) => {
  await page.goto("/login");
  await page.getByLabel("Email").fill("user@example.com");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByTestId("home")).toBeVisible();
});
```

```ts title="spana/e2e/login.flow.ts"
import { flow, byLabel, byRole } from "spana-test";

export default flow("user can sign in", async ({ app, expect }) => {
  await app.openLink("/login");
  await app.fill(byLabel("Email"), "user@example.com");
  await app.tap(byRole("button", { name: "Sign in" }));
  await expect({ testID: "home" }).toBeVisible();
});
```

A file with several tests exports a list of flows.

### Common calls

| Playwright                                          | Spana                                                 |
| --------------------------------------------------- | ----------------------------------------------------- |
| `page.goto()`                                       | `app.openLink()`                                      |
| `locator.click()`                                   | `app.tap()`                                           |
| `getByTestId("x")`                                  | `{ testID: "x" }`                                     |
| `getByRole()`, `getByLabel()`, `getByPlaceholder()` | `byRole()`, `byLabel()`, `byPlaceholder()`            |
| `page.locator("css")`                               | `byCss("css")`                                        |
| `page.frameLocator()`                               | `inFrame()`                                           |
| `test.describe()`, `test.beforeEach()`              | `suite()` and its hooks                               |
| `page.clock`                                        | `app.clock` ([Virtual Clock](/guides/virtual-clock/)) |

## Config

Playwright Test starts each test in a new browser context. The new config keeps that guarantee:

```ts
execution: { web: { freshContextPerFlow: true, contextIsolation: "fresh", autoLaunch: false } }
```

| Playwright                                                                      | Spana                                              |
| ------------------------------------------------------------------------------- | -------------------------------------------------- |
| `testDir`                                                                       | `flowDir`                                          |
| `timeout`                                                                       | `export const settings = { timeout }` in each file |
| `workers`, `retries`                                                            | `defaults.workers`, `defaults.retries`             |
| `use.baseURL`                                                                   | `apps.web.url`                                     |
| `use.actionTimeout`                                                             | `defaults.waitTimeout`                             |
| `use.headless`, `use.viewport`                                                  | `execution.web.headless`, `execution.web.viewport` |
| `webServer` (`command`, `url`, `port`, `timeout`, `reuseExistingServer`)        | `webServer`                                        |
| `projects` (name, folder, workers, retries, browser, `baseURL`, `storageState`) | `projects`                                         |

- Only simple values are copied: literals, `process.env.X || "default"` and `process.env.CI ? 2 : 0`.
- Other options, such as `trace`, `reporter`, `fullyParallel` and `...devices["Desktop Chrome"]`, become
  a `TODO`.
- Firefox and WebKit projects use the Playwright engine. Install `playwright-core` for them.
- With `--out`, check `webServer`. Its command runs in the folder where you start Spana.

## `TODO`s and warnings

The report gives the file, line and reason for each open item:

```text
written  e2e/reports.spec.ts → /work/shop/spana/e2e/reports.flow.ts
  e2e/reports.spec.ts:5  Convert page.waitForEvent manually.
written  playwright.config.ts → /work/shop/spana/spana.config.ts
  playwright.config.ts:8  Map Playwright option use.trace manually.
```

In a flow, a call that Spana cannot convert becomes a comment and an error:

```ts
const download = (() => {
  // TODO(spana-migrate): Convert page.waitForEvent manually.
  // page.waitForEvent("download")
  throw new Error("Incomplete Playwright migration");
})();
```

So an unfinished flow fails. It never passes because a step is missing. Find what is left with:

```bash
grep -rn "TODO(spana-migrate)" spana
```

Expect manual work for these:

- **Other fixtures** (`context`, `request`, `browser`): use `app.newContext()`, `app.request` or
  [Spana fixtures](/writing-tests/flows/).
- **`test.extend()`**: the whole file becomes one `fixme` flow with your source in comments. `fixme`
  flows are skipped, not failed, so do not miss them.
- **Page objects**: imports still point to your helpers. A helper that takes a Playwright `page` needs a
  new version that takes `app`.
- **Downloads, popups and other `waitForEvent()` calls.**
- **`toHaveText()` with an array.** Check each item, or the list count and its text.

`TODO`s do not change the exit code. It is `1` only when a file cannot be read, converted or written. In
CI, read `data.todos` from `--json`.

## Roll out in steps

1. **Measure.** Run `--dry-run` on the whole suite. The number of `TODO`s shows the manual work.
2. **Convert once.** `spana migrate --out spana` writes everything to a separate folder. Your Playwright
   suite does not change.
3. **Start with one folder.** Choose flows that are slow and run often:
   `spana test spana/e2e/checkout --config spana/spana.config.ts`. Fix its `TODO`s, compare each flow
   with its original, and run it a few times with `--retries 0` to find unstable steps.
4. **Run both in CI.** Keep the Playwright job as the required check. Let Spana report without blocking
   for a week or two.
5. **Switch that folder.** Make Spana the required check, then delete the Playwright files for it.
   Continue with the next folder.
6. **Then tune.** Change `contextIsolation` from `fresh` to `hot-cache` and replace fixed sleeps. See
   [Write fast flows](/guides/fast-flows/). Do this after the switch, so a failure has one cause.

If a Playwright spec changes in the meantime, delete its flow and run `spana migrate --out spana` again.
Files that still exist are skipped, so your other edits stay.

Keep Playwright for specs that must run on Firefox or WebKit if those results matter to you. The two
suites can live in one repository.

## Related

- [`spana migrate` in the command reference](/cli/commands/#spana-migrate)
- [Spana vs Playwright](/compare/spana-vs-playwright/)
- [Virtual Clock](/guides/virtual-clock/)
