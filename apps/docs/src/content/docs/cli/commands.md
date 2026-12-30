---
title: CLI Commands
description: Full command and flag reference for the spana CLI.
---

The `spana` binary is the entry point for running flows, validating projects, inspecting live UI state, and scaffolding new tests.

## `spana test`

Run discovered flows or a specific file.

```bash
spana test [path] [options]
```

`path` is optional. If omitted, Spana discovers flows from `flowDir` in `spana.config.ts`.

### Filtering and targeting

| Flag                    | Description                                                                                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `--platform <list>`     | Restrict the run to one or more platforms (`web,android,ios,electron,electrobun,macos,windows,linux,wasm,android-tv,tvos,harmonyos`) |
| `--tag <tag1,tag2>`     | Run only flows with matching tags                                                                                                    |
| `--grep <pattern>`      | Run only flows whose names match the pattern                                                                                         |
| `--device <id>`         | Run on one specific local device                                                                                                     |
| `--devices <id1>,<id2>` | Run on specific devices in parallel mode                                                                                             |

### Parallelism and execution control

| Flag                             | Description                                                                                                                                                |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--parallel`                     | Auto-discover devices and run flows in parallel                                                                                                            |
| `--workers <n>`                  | Max workers per platform in parallel mode                                                                                                                  |
| `--processes <m>`                | Split the workers over `m` OS processes that share one longest-first flow queue                                                                            |
| `--max-contexts-per-browser <n>` | Web: at most `n` workers in one browser process. Overrides `execution.web.maxContextsPerBrowser`                                                           |
| `--virtual-clock`                | Web: turn on [`defaults.virtualClock`](/getting-started/configuration/#virtual-clock), so `app.waitForIdle()` jumps over debounce and toast timers         |
| `--retries <n>`                  | Retry failed flows `n` times                                                                                                                               |
| `--bail <n>`                     | Stop scheduling new flows after `n` final failures, counted over all worker processes. Flows that already started finish; the rest are reported as skipped |
| `--shard <current>/<total>`      | Run one deterministic CI shard                                                                                                                             |
| `--shard-weights <w1,w2>`        | Relative machine capacities in shard order                                                                                                                 |
| `--shard-plan`                   | Print the partition ID and flow counts without starting the app                                                                                            |
| `--shard-plan-id <id>`           | Stop before execution if the partition differs                                                                                                             |
| `--debug-on-failure`             | Open an interactive REPL on the first failure                                                                                                              |

### Iteration helpers

| Flag                    | Description                                                                                                                                                                |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--watch`               | Re-run when flows or config change                                                                                                                                         |
| `--changed`             | Run only changed flow files from git                                                                                                                                       |
| `--changed-since <ref>` | Run the `filters` from `spana.config.ts` against the git diff from `<ref>`. Without `filters`, it warns and runs all flows                                                 |
| `--last-failed`         | Re-run only flows that failed in the last run                                                                                                                              |
| `--update-baselines`    | Rewrite screenshot and file-based ARIA snapshot baselines                                                                                                                  |
| `--strict-cache`        | Replay `agent.act()` steps from the cache only: fail on a missing or stale recording, never call the model (see [Replay Cache](/cli/agent-commands/))                      |
| `--no-cache`            | Ignore replay recordings and run `agent.act()` steps live; they are recorded again once verified                                                                           |
| `--cache-dir <path>`    | Replay cache directory (default `.spana/cache`)                                                                                                                            |
| `--result-cache`        | Replay unchanged passing flows from the fail-closed content-addressed result cache (skips browser launch when every flow hits; accelerated by `spana-ftlc` when installed) |
| `--no-result-cache`     | Bypass the content-addressed flow result cache for this run                                                                                                                |
| `--ftlc`                | Require the native FTLC/C++23 runner (`spana-ftlc`) for statically compiled `flow.batch()` / `flowMatrix.batch()` suites                                                   |
| `--no-ftlc`             | Disable the native FTLC runner and force the JS/TS runner fallback                                                                                                         |

### Output and configuration

| Flag                 | Description                                                                                                                                                                                                  |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--reporter <names>` | Comma-separated reporters: `console`, `json`, `junit`, `html`, `allure`, `github`, or a custom module path (default `console`)                                                                               |
| `--js-coverage`      | Save JavaScript coverage for Chromium web flows                                                                                                                                                              |
| `--filmstrip`        | Capture every-step frames (actions + assertions) and write suite-wide `filmstrip.html` (alias `--step-frames`; set `artifacts.stepFrames.captureMode: "screencast"` for push-based JPEG ring-buffer capture) |
| `--profile`          | Collect performance profile metrics and emit budget summaries                                                                                                                                                |
| `--config <path>`    | Use a non-default config file                                                                                                                                                                                |
| `--validate-config`  | Validate config and exit before discovery                                                                                                                                                                    |
| `--quiet`, `-q`      | Suppress pass output and show failures plus summary                                                                                                                                                          |
| `--verbose`          | Print detailed failure diagnostics and hierarchy                                                                                                                                                             |

### Appium and cloud overrides

| Flag                       | Description                                                         |
| -------------------------- | ------------------------------------------------------------------- |
| `--driver <local\|appium>` | Override `execution.mode`                                           |
| `--appium-url <url>`       | Override `execution.appium.serverUrl`                               |
| `--appium-auto-start`      | Spawn a local Appium server in Appium mode (ignores any Appium URL) |
| `--caps <path>`            | Load Appium capabilities from JSON                                  |
| `--caps-json <json>`       | Inline Appium capabilities JSON                                     |
| `--no-provider-reporting`  | Skip BrowserStack/Sauce Labs session result reporting               |

### Examples

```bash
# Run the whole suite
spana test

# Run one file on web
spana test flows/login.flow.ts --platform web

# Run smoke flows on Android and iOS
spana test --tag smoke --platform android,ios

# Run the last failures only
spana test --last-failed

# Re-run automatically while editing flows
spana test --watch

# Parallelize across discovered devices
spana test --parallel --workers 2

# Pin the run to specific devices
spana test --platform android,ios --devices emulator-5554,SIM-1

# Refresh screenshot baselines
spana test --update-baselines
```

### Framework-app multi-device showcase

When you want a concrete local showcase run from this repo, start in `packages/spana` so the bundled framework demo config and flows resolve directly:

```bash
# Inspect the device IDs you can target
spana devices

# Iterate on one pinned device first
spana test ./flows/framework-app --config ./spana.config.ts --platform android --device emulator-5554

# Then fan out the same showcase flows across specific Android + iOS targets
spana test ./flows/framework-app \
  --config ./spana.config.ts \
  --platform android,ios \
  --devices emulator-5554,<ios-simulator-id> \
  --parallel \
  --workers 1
```

Use `--device` when you want one reproducible local target while debugging a flow, then switch to `--devices` plus `--parallel` when you want the framework-app demo to showcase the same suite across multiple local devices.

CLI flags override `spana.config.ts`. Filtering happens before sharding, so each shard sees a deterministic slice of the already-filtered flow list.

## `spana hierarchy`

Dump the current UI hierarchy from a live session.

```bash
spana hierarchy [--platform <web|android|ios>] [--config path] [--json] [--pretty]
```

`--platform` defaults to `web`.

Use this to inspect the raw element tree when selectors are not behaving as expected.

## `spana selectors`

List actionable elements and suggested selectors for the current screen.

```bash
spana selectors [--platform <web|android|ios>] [--config path] [--json] [--pretty]
```

This command connects to the running app, inspects the hierarchy, and returns the best selectors Spana can infer for each visible element.

For deeper examples of both commands, see [Agent Commands](/cli/agent-commands/).

## `spana validate`

Validate flow files without connecting to devices.

```bash
spana validate [path] [--json]
```

`path` defaults to `./flows`. Validation checks that flows load correctly and that project-level flow issues are surfaced before a real run.

## `spana validate-config`

Validate `spana.config.ts` without starting drivers or discovering flows.

```bash
spana validate-config [path] [--config path] [--json]
```

This is useful in CI or pre-commit hooks when you want a fast config sanity check.

## `spana doctor`

Check environment readiness before running tests.

```bash
spana doctor [options]
```

| Flag                                               | Description                             |
| -------------------------------------------------- | --------------------------------------- |
| `--platform <web,android,ios,electron,electrobun>` | Limit diagnostics to selected platforms |
| `--config <path>`                                  | Load a specific config file             |
| `--driver <local\|appium>`                         | Force local or Appium diagnostics       |
| `--appium-url <url>`                               | Override the Appium endpoint under test |
| `--caps <path>`                                    | Load Appium capabilities from a file    |
| `--caps-json <json>`                               | Inline Appium capabilities JSON         |
| `--json`                                           | Emit machine-readable doctor results    |
| `--pretty`                                         | Pretty-print JSON output                |

Use `doctor` before a new CI environment, after simulator/device setup changes, or when a session fails to start and you want a quick readiness report.

## `spana studio`

Launch the Studio UI for recording, inspection, and running flows.

```bash
spana studio [--config path] [--port 4400] [--no-open]
```

See [Studio](/cli/studio/) for the full workflow.

## `spana init`

Scaffold a new Spana project.

```bash
spana init [--preset <local-web|local-react-native|capacitor-web-first|browserstack|saucelabs>] [--force]
```

Only `capacitor-web-first` writes a preset config without prompts. The other preset names are accepted, but Spana runs the interactive wizard.

See [Init](/cli/init/) for the generated config and starter flow.

## `spana init-flow`

Generate a starter `.flow.ts` file.

```bash
spana init-flow <name> [options]
```

| Flag                            | Description                                           |
| ------------------------------- | ----------------------------------------------------- |
| `--platform <web,android,ios>`  | Add platform tags to the generated flow               |
| `--tag <tag1,tag2>`             | Add custom tags                                       |
| `--preset <blank\|smoke\|auth>` | Start from a built-in flow template (default `smoke`) |
| `--output <path>`               | Write to a custom file path                           |
| `--force`                       | Overwrite an existing file                            |

### Examples

```bash
spana init-flow "checkout smoke" --preset smoke --platform web,android --tag smoke
spana init-flow "login auth" --preset auth --output flows/auth/login.flow.ts
```

## `spana migrate`

Convert Playwright Test specs and `playwright.config` to Spana. It reads the files without running them
and keeps the originals.

```bash
spana migrate [targetDir] [options]
```

| Flag                | Description                                                                           |
| ------------------- | ------------------------------------------------------------------------------------- |
| `--from playwright` | Source framework (the default and only value)                                         |
| `--dry-run`         | Report the planned files and `TODO`s without writing                                  |
| `--write`           | Write `.flow.ts` files and `spana.config.ts` (default)                                |
| `--out <dir>`       | Write to this folder with the same structure. Use it for suites with `.test.ts` files |
| `--no-config`       | Skip the Playwright config                                                            |
| `--overwrite`       | Replace existing files; without it they are reported as `skipped`                     |
| `--json`            | Print a versioned JSON report                                                         |

### Examples

```bash
spana migrate --dry-run
spana migrate --out spana
spana migrate e2e/checkout --no-config --out spana/checkout
```

Calls that Spana cannot convert become a `TODO(spana-migrate)` comment and an error, so an unfinished
flow fails when you run it. `TODO`s do not change the exit code; a file that cannot be converted makes it
`1`. See [Migrating from Playwright](/guides/migrating-from-playwright/) for the config mapping and a
rollout plan.

## `spana fuzz`

Run zero-LLM property-based UI fuzzing with isolated state extractors, 3-valued LTL temporal
properties (`always`, `never`, `eventually().within()`, `next`, `until`), novelty-weighted actions,
and `ddmin` trace shrinking straight to a runnable `.flow.ts` regression test.

```bash
spana fuzz [spec.fuzz.ts] [options]
```

| Flag                                        | Description                                                          |
| ------------------------------------------- | -------------------------------------------------------------------- |
| `--url <url>`                               | Web start URL (default: `apps.web.url`)                              |
| `--platform <web\|android\|ios>`            | Target platform (default: `web`)                                     |
| `--device <id>`                             | Target device, simulator, or emulator ID                             |
| `--steps <n>`                               | Maximum actions to execute (default: `100`)                          |
| `--duration <ms>`                           | Wall-clock budget in milliseconds (default: `30000`)                 |
| `--seed <n>`                                | Deterministic 32-bit PRNG seed                                       |
| `--shrink` / `--no-shrink`                  | Shrink failing traces with `ddmin` (default: `--shrink`)             |
| `--shrink-timeout <ms>`                     | Wall-clock budget for shrinking (default: `30000`)                   |
| `--allow-origin <origin>`                   | Repeatable navigation boundary (defaults to the start URL origin)    |
| `--allow-console-errors`                    | Do not fail on `console.error` entries                               |
| `--export-flow <file>`                      | Write shrunk counterexample as a runnable `.flow.ts` regression test |
| `--output-dir <dir>`                        | Write `report.json` and optional `regression.flow.ts`                |
| `--engine <cdp\|blood-browser\|playwright>` | Web browser engine override                                          |
| `--headed`                                  | Show the browser window                                              |
| `--json`                                    | Emit a versioned `schemaVersion: 1` JSON envelope on stdout          |

Exits `0` when no property is violated and `1` on any violation or error. See the
[Property Fuzzing guide](/guides/property-fuzzing/) for custom specs and examples.

## `spana devices`

List connected devices and simulators.

```bash
spana devices [--json]
```

Spana checks web, Android, iOS, Electron, and Electrobun targets. Output includes platform, device name, device type, and connection state. This is the fastest way to confirm the IDs you should pass to `--device` or `--devices`.

## `spana install`

Download Chrome for Testing (`headless-shell`, `chrome`, or `all`), the pinned `obscura` light
engine, the pinned **Blood Browser** binary (`v0.1.12`, ~26 MB MIT-licensed browser written from
scratch in Blood, verified by SHA-256 checksum), or compile and verify **`spana-ftlc`** with
pinned FTLC `0.5.6` (with `clang++`/`g++` C++23 fallback):

```bash
spana install [headless-shell|chrome|all|obscura|blood-browser|ftlc] [--with-deps]
```

## `spana daemon`

Inspect or stop the warm WDA / UiAutomator2 daemons that Spana has registered (see `execution.warmDaemons`).

```bash
spana daemon [status|stop]
```

`status` (the default) lists each registered daemon with kind, device ID, host, port, and PID. `stop` stops all of them.

## `spana mcp`

Start the stdio MCP server for coding agents.

```bash
spana mcp
```

See [Agent Commands & MCP Server](/cli/agent-commands/) for the tool list.

## `spana version`

Print the installed CLI version.

```bash
spana version
```

## Exit codes

| Code | Meaning           |
| ---- | ----------------- |
| `0`  | Command succeeded |
| `1`  | Command failed    |
