---
title: Agent Commands & MCP Server
description: Model-free stdio MCP server (spana mcp), Verified Replay Cache, and agent CLI commands (selectors, hierarchy, validate, doctor).
---

spana is built for AI coding agents (Claude Code, Codex, Cursor, Antigravity) with both a **model-free stdio MCP server** (`spana mcp`) and structured `--json` CLI commands.

## `spana mcp` (Model-Free Stdio MCP Server)

Start Spana's stdio MCP server so any MCP-compatible agent can drive a live Web, iOS, Android, Electron, or Electrobun session and export the recorded steps as a `.flow.ts` file:

```json
{
  "mcpServers": {
    "spana": {
      "command": "npx",
      "args": ["spana", "mcp"]
    }
  }
}
```

### Exposed MCP tools

The server holds one session at a time. Each action tool that succeeds returns the matching `.flow.ts` line (`codeLine`) and records it for export.

| Tool                      | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spana_session_start`     | Connect to a target (`web`, `android`, `ios`, `electron`, `electrobun`). Options: `baseUrl`, `packageName`, `bundleId`, `device`, `headless`, `cdpUrl`. **Web:** launches the browser from `spana.config.ts` like `spana test` (Direct CDP engine by default, `chromiumSandbox`, `warmBrowser`; tool arguments win over the config, `headless` defaults to `true`). With `cdpUrl` it attaches to an already open browser and drives its current tab in the default context, so the browser's logins apply; stopping the session leaves the browser and its tabs open. Returns the first screen in compact form. Replaces any open session |
| `spana_observe`           | Return the screen. Default `format: "compact"`: `url`, `title`, then one line per element, `role "label" {selector}`; repeated `testID`s get `nth` (0-based), e.g. `{"testID":"result-link","nth":2}`. `format: "json"` returns the full objects with bounds plus the last 15 console logs and 10 JS errors. Default max 60 elements (`maxElements`)                                                                                                                                                                                                                                                                                      |
| `spana_tap`               | Tap an element by `{ testID }`, `{ text }`, or `{ accessibilityLabel }`, optionally with `nth` (add `"systemUI": true` for OS UI); records `app.tap(...)`. `observe: true` returns the next screen in the same result                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `spana_input_text`        | Type text into the focused control; records `app.inputText(...)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `spana_fill`              | Tap the element, then type `value`; records `app.fill(selector, value)`. Takes `observe: true`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `spana_open_link`         | Open a URL or deep link; records `app.openLink(...)`. Takes `observe: true`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `spana_back`              | Browser history back (web) or the Back key (mobile); records `app.back()`. Takes `observe: true`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `spana_batch`             | Run several steps in one call with the waits of a `.flow.ts`: `tap`, `fill`, `input_text`, `press_key`, `open_link`, `back`, `assert_visible`, `assert_text` (text contains `value`, records `toContainText`), `observe` (adds the screen at that point to the result, so one call can read a page and go on). Records each passing step, stops at the first failure (returns the step, the error and the screen), and ends with the compact screen unless `observe: false`                                                                                                                                                               |
| `spana_assert_visible`    | Check the current element list once (no auto-wait) for a `testID`, `text`, or `accessibilityLabel` match; records `expect(...).toBeVisible()`. On a miss, returns up to 20 available test IDs                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `spana_assert_accessible` | Record an `expect.screen().toBeAccessible(...)` line (`standard`, `failOnSeverity`). On web, it also returns up to 10 unlabeled controls as `quickIssues`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `spana_assert_screenshot` | Capture a PNG and record an `expect.screen().toMatchScreenshot(name, ...)` line (`mode`, `maxDiffPixelRatio`). It does not compare against a baseline                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

The flow `expect` API has no `expect.screen()` today, so lines recorded by `spana_assert_accessible` and `spana_assert_screenshot` must be edited before the exported flow runs. Use `expect(selector).toPassAccessibilityAudit()` and `expect(selector).toMatchScreenshot(name)` instead.
| `spana_screenshot` | Return a PNG screenshot of the current screen |
| `spana_diagnostics` | Return element and `testID` counts, the last 25 console logs, and the last 15 JS errors |
| `spana_export_flow` | Return the recorded steps as a `.flow.ts` file without disconnecting |
| `spana_session_stop` | Disconnect and return the generated `.flow.ts` file |
| `spana_run_flow` | Run an existing `.flow.ts` file (optional `platform`) and return `passed: true/false` |

### Fewer model turns

Agent time is mostly model time: each tool call that needs a new model turn costs seconds, and each screen costs tokens. The server's `initialize` reply carries instructions that tell the agent to send predictable steps together with `spana_batch`, to use `observe: true` on actions instead of a separate `spana_observe`, and to pick repeated elements with `nth`. Compact screens are about 5× smaller than the JSON form.

### A light engine for agent sessions

`spana mcp` builds its browser from the `spana.config.ts` in its working folder, so an agent that only reads pages can drive the [obscura](https://github.com/h4ckf0r0day/obscura) light engine instead of Chromium. Run `npx spana install obscura` once and set `execution.web.engine: "obscura"`; Spana starts obscura with the session and stops it with the session.

On a 6-step catalog task (search, open results, go back, page 2; claude-opus-5-5, jarvis-linux; medians of 15 runs; obscura measured as a container behind `cdpUrl`, and with `engine: "obscura"` the peak memory was the same in 3 checks) it took the same agent time as Chromium, with less memory and CPU:

| Browser behind `spana mcp` | Agent time | Local CPU | Peak memory (Spana + browser + agent CLI) |
| -------------------------- | ---------- | --------- | ----------------------------------------- |
| Chromium (Direct CDP)      | 6.78 s     | 1.37 s    | 361 MiB                                   |
| obscura 0.2.8              | 6.87 s     | 0.83 s    | 194 MiB                                   |

obscura is not a full browser: see [the gaps listed under fast flows](/guides/fast-flows/) before you use it for anything beyond reading pages.

`spana mcp` keeps stdout for JSON-RPC only; anything else that prints (for example the reporter of `spana_run_flow`) goes to stderr.

## Verified Replay Cache (`.spana/cache/` & `--strict-cache`)

Every flow gets an `agent` on its context. `agent.act(goal)` replays the recording for that goal from `.spana/cache/` with no model call. On a miss, it asks the model configured under `agent` in `spana.config.ts` (or `SPANA_AGENT_MODEL`, `SPANA_AGENT_BASE_URL`, `SPANA_AGENT_API_KEY`). Spana saves the new recording only after the flow passes or `agent.assert()` succeeds. A replay needs no model and no API key.

```ts
export default flow("checkout", async ({ agent, expect }) => {
  if (!agent) return; // only custom runners leave it out
  await agent.act("log in", {
    secrets: { password: secret("PASSWORD", { fromEnv: true }) },
  });
  await expect({ testID: "dashboard" }).toBeVisible();
  await agent.assert("the cart is empty");
  const order = await agent.extract("the order total", Schema.Struct({ total: Schema.Finite }));
});
```

| Flag / config                                   | Effect                                                                                                                                                                                                |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--strict-cache` / `replayCache.mode: "strict"` | Replay only. A missing recording throws `ReplayCacheError` with code `REPLAY_CACHE_MISS`, and one that no longer matches the screen throws `REPLAY_STALE`. It never calls the model and never writes. |
| `--no-cache` / `replayCache.mode: "refresh"`    | Ignore recordings and run every agent step live. A step is recorded again once it is verified.                                                                                                        |
| `replayCache.mode: "off"`                       | Ignore recordings and never record.                                                                                                                                                                   |
| `--cache-dir <path>` / `replayCache.dir`        | Use another cache directory (default `.spana/cache`).                                                                                                                                                 |

`--strict-cache` and `--no-cache` together are rejected. The flags reach `--processes` worker processes too. A `createFlowAgent()` you call inside a flow inherits them, and a strict run overrides the `cacheMode` you pass.

```bash
spana test --strict-cache            # CI: zero model calls, fail on drift
spana cache ls --cache-dir .spana/cache
spana cache clear --match checkout
```

`spana cache ls` marks each recording as verified or unverified and lists files in the directory that are not recordings.

## `spana selectors`

List all actionable elements on screen with suggested selectors.

```bash
spana selectors --platform <platform> [--config path] [--json] [--pretty]
```

Plain output is a JSON array. With `--json`, Spana wraps that array in a versioned machine-readable envelope.

```bash
spana selectors --platform android
```

```json
[
  {
    "suggestedSelector": { "testID": "login-button" },
    "elementType": "android.widget.Button",
    "text": "Sign In",
    "bounds": { "x": 24, "y": 480, "width": 328, "height": 48 },
    "id": "login-button"
  },
  {
    "suggestedSelector": { "text": "Forgot password?" },
    "elementType": "android.widget.TextView",
    "text": "Forgot password?",
    "bounds": { "x": 120, "y": 544, "width": 136, "height": 20 }
  }
]
```

Only visible elements with an `id`, `text`, or `accessibilityLabel` are listed. Fields without a value are left out.

`suggestedSelector` follows priority: `testID` (from `id`) > `accessibilityLabel` > `text`. Feed this output directly to an agent to choose which element to interact with.

### Filtering with `jq`

```bash
# Elements that have a testID
spana selectors --platform web | jq '.[] | select(.id != null)'

# Just the suggested selectors
spana selectors --platform ios | jq '[.[].suggestedSelector]'
```

## `spana hierarchy`

Dump the full UI element tree as structured JSON.

```bash
spana hierarchy --platform <platform> [--config path] [--json] [--pretty]
```

Plain output is the raw hierarchy JSON. With `--json`, Spana wraps it in a versioned machine-readable envelope.

```bash
spana hierarchy --platform web --pretty
```

```json
{
  "elementType": "body",
  "bounds": { "x": 0, "y": 0, "width": 375, "height": 812 },
  "children": [
    {
      "elementType": "main",
      "bounds": { "x": 0, "y": 0, "width": 375, "height": 812 },
      "children": [
        {
          "elementType": "textbox",
          "id": "email-input",
          "bounds": { "x": 24, "y": 200, "width": 328, "height": 44 }
        }
      ]
    }
  ]
}
```

On web, `elementType` is the ARIA role, or the HTML tag when there is no role. Each node can have `id`, `text`, `value`, `accessibilityLabel`, `resourceId`, `elementType`, `bounds`, `enabled`, `visible`, `clickable`, `focused`, `attributes`, and `children`.

Use `spana hierarchy` when `spana selectors` does not include the element you need, or to understand the structural relationship between elements.

## `spana validate`

Validate flow files without a device connection. Catches common mistakes before running tests.

```bash
spana validate [path] [--json]
```

`path` defaults to `./flows`. Exits `0` if all flows are valid, non-zero if any errors found. Does not execute the flows.

**Checks performed:**

- Every flow loads and has a `name` and `fn`
- No duplicate flow names across files
- Platform values are valid (`web`, `android`, `ios` only)
- Flow directory exists and contains flow files

```bash
spana validate
# ✓ 5 flow(s) valid

spana validate flows/
# ✗ flows/login.flow.ts: Duplicate flow name "Login test" (also in flows/auth.flow.ts)
# ✗ flows/broken.flow.ts: Invalid platform "windows" - must be web, android, or ios
# ✗ flows/empty.flow.ts: Invalid flow definition: missing name or fn
```

Use `spana validate` in CI preflight or as part of an agent loop before committing generated flow files.

## Agent workflow

The typical agent-driven authoring loop:

```bash
# 1. Navigate the app to the screen you want to test, then discover elements
spana selectors --platform android | jq '.[] | select(.id != null)'

# 2. Generate and write a flow file (done by the agent)

# 3. Validate the flow without a device
spana validate flows/my-new-flow.ts

# 4. Run the flow and capture JSON results (one JSON event per line)
spana test flows/my-new-flow.ts --reporter json

# 5. Read failures from the JSON events and iterate
spana test flows/my-new-flow.ts --reporter json | jq -R 'fromjson? | select(.event == "flowFail")'
```

This loop requires no manual interaction. `spana validate` catches structural errors before device time is spent. `--reporter json` gives the agent machine-readable pass/fail data with error messages.

```mermaid
graph LR
    A[Agent] -->|spana selectors| B[Discover elements]
    B -->|generate code| C[Write flow.ts]
    C -->|spana validate| D[Validate schema]
    D -->|spana test --reporter json| E[Execute on device]
    E -->|read JSON errors| F[Fix and retry]
    F --> C
```

## Agent skill file

spana ships with a ready-made skill file for AI coding agents at `.agents/skills/spana-testing/SKILL.md` in the repo. It covers element discovery, flow writing patterns, selectors, validation, error handling, and platform-specific notes.

**To use it with your AI agent:**

1. Copy the skill file into your project:

   ```bash
   mkdir -p .agents/skills/spana-testing
   cp node_modules/spana-test/.agents/skills/spana-testing/SKILL.md .agents/skills/spana-testing/
   ```

2. Or reference it in your `CLAUDE.md` / `AGENTS.md`:

   ```markdown
   ## Testing

   For writing E2E tests, follow the spana testing skill at:
   .agents/skills/spana-testing/SKILL.md
   ```

3. Or point your agent to it directly:
   ```
   Read .agents/skills/spana-testing/SKILL.md and use it to write a test for the login flow.
   ```

The skill file is self-contained — it includes the full API reference, workflow loop, and common patterns so the agent can start writing tests immediately.
