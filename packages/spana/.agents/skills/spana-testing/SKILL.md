# Writing spana Tests

## When to use

Use this skill when setting up, writing, debugging, or iterating on **spana (`spana-test`)** E2E tests across **Web, Android (Capacitor/WebView & React Native), iOS (WKWebView & React Native), Electron, and Electrobun**. Spana uses pure TypeScript `flow()` files (plus optional Gherkin `.feature` files) with a dual-channel web-first engine — zero Appium required locally.

For a **bug bash** (find defects across an app or a branch with `spana explore`), go to [Bug bash](#bug-bash-spana-explore).

Full online docs & LLM reference: `https://spana.antonwester.se/llms-full.txt`

---

## Preferred Agent Workflow: `spana mcp` (Model-Free Stdio MCP Server)

Use `spana mcp --compact` for one tool, `spana_step`. Start with
`{"platform":"web","baseUrl":"http://localhost:3000"}`, then send
`{"base":1,"steps":[{"action":"tap","selector":{"testID":"save"}}]}`.
Use the latest revision as the next base. Send `{"stop":true}` separately to export the flow and disconnect.

The default compact reply uses `observe: "delta"`. Standard `spana_observe` and
`spana_batch` also accept this mode. Read the first content block as JSON.
A full screen replaces the previous head, elements and tail. For a delta,
delete removed refs, merge upsert rows by ref, apply order if present, and
replace any supplied head or tail. Refs identify display rows. Use the selector
in the line for actions. A mismatched base returns a full screen.
Use `observe: "full"` to resync or `observe: "none"` to skip the final screen.
The first full screen can cost more bytes than plain text.

For fresh managed Chromium set `execution.web.cdpPipe: true` with `engine: "cdp"`
to avoid a listening debug port. This disables warm reuse. External CDP URLs
still use their own transport.

To test keyboard focus, capture equal-size PNGs before and after a real key press
on a still page. Call `assertFocusRing(before, after, { bounds, scale: 2, offset: 1, width: 2 })`
from `spana-test`. Use the focused border box in screenshot-relative CSS pixels
and the actual device scale, outline offset and width. `measureFocusRing` reports
each edge's changed fraction. At least 90% of each edge must change by default.
These helpers only read supplied PNGs. Animation or unrelated changes can affect results.

The standard server exposes these tools:

| MCP Tool                                                       | Purpose                                                                                                                                                                                                       |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spana_session_start`                                          | Start a live session (`web`, `android`, `ios`, `electron`, `electrobun`); web uses `spana.config.ts`, `cdpUrl` attaches to an open browser; returns the first screen                                          |
| `spana_observe`                                                | Compact screen: `url`, `title`, one line per element with its selector (`nth` for repeated `testID`s); `format: "json"` for the old full objects                                                              |
| `spana_tap` / `spana_fill` / `spana_input_text` / `spana_back` | Verified actions; `observe: true` returns the next screen in the same call                                                                                                                                    |
| `spana_batch`                                                  | Several steps in one call (`tap`, `fill`, `input_text`, `press_key`, `open_link`, `back`, `assert_visible`, `assert_text`, `observe` for a screen on the way), flow waits between steps, ends with the screen |
| `spana_assert_visible`                                         | Check an element is visible now (`assert_text` is a `spana_batch` step)                                                                                                                                       |
| `spana_assert_accessible`                                      | Run live `axe-core` WCAG accessibility audit on the current screen                                                                                                                                            |
| `spana_assert_screenshot`                                      | Run Rust-accelerated visual regression diff against saved baselines                                                                                                                                           |
| `spana_diagnostics`                                            | Fetch browser console logs & uncaught JS errors (~0.8 ms)                                                                                                                                                     |
| `spana_screenshot`                                             | Capture PNG screenshot when visual inspection is needed                                                                                                                                                       |
| `spana_export_flow`                                            | Export the verified action trace as a deterministic `.flow.ts` file                                                                                                                                           |
| `spana_run_flow` / `spana_session_stop`                        | Execute existing `.flow.ts` files and cleanly tear down                                                                                                                                                       |

---

## CLI Discovery & Execution Loop

```bash
# 1. Check environment readiness (web, Android/iOS WebView, WDA/UA2, Electron, Electrobun)
spana doctor --json

# 2. Discover interactable elements with suggested selectors
spana selectors --platform web
spana selectors --platform android
spana selectors --platform ios
spana hierarchy --platform web --pretty

# 3. Validate flows without a device/browser
spana validate-config
spana validate flows/

# 4. Migrate existing Playwright suites (zero runtime deps, non-destructive)
spana migrate --dry-run --out spana
spana migrate --out spana

# 5. Run & optimize tests (fast parallel + virtual clock + time-sink telemetry)
spana test flows/login.flow.ts --reporter json
spana test --platform web --workers 8 --processes 2 --max-contexts-per-browser 8 --bail 1
spana test --virtual-clock --reporter console,time-sinks:spana-output/sinks.json
spana test --changed-since origin/main --reporter console,junit,github
spana test --last-failed
spana test --result-cache   # SHA-256 skip for unchanged flows
spana test --strict-cache   # 0-LLM verified replay cache in CI

# 6. Native FTLC acceleration for compiled batch suites (auto-used when installed)
spana install ftlc
spana test --ftlc           # force native spana-ftlc runner for flow.batch() / flowMatrix.batch()
spana test --no-ftlc        # bypass spana-ftlc and run JS/TS fallback

# 7. Zero-LLM property-based UI fuzzing (auto-shrinks failures to .flow.ts)
spana fuzz --url http://127.0.0.1:3000 --steps 200 --export-flow flows/fuzz-repro.flow.ts

# 8. Manage persistent warm daemons (Chromium / WDA / UiAutomator2)
spana daemon status
spana daemon stop
```

---

## Writing Flows

### Standard `.flow.ts`

```ts
import { flow, systemUI } from "spana-test";

export default flow(
  "SSO sign-in across WebView and native sheet",
  { tags: ["smoke", "auth"], platforms: ["web", "android", "ios"], timeout: 30_000 },
  async ({ app, expect, platform }) => {
    await app.tap({ testID: "sign-in" }); // ~1 ms DOM lookup -> real native touch
    if (platform !== "web") {
      await app.tap(systemUI({ text: "Continue" })); // SFSafariViewController / Chrome Custom Tabs
    }
    await expect({ testID: "profile-id" }).toBeVisible();
  },
);
```

### Composable Lazy Fixtures & Named Setups

```ts
import { createFlowWithFixtures, defineSetup } from "spana-test";

const adminSetup = defineSetup("admin", {
  storage: { localStorage: { auth_token: "test-admin-jwt" } },
});

const testFlow = createFlowWithFixtures({
  setups: { admin: adminSetup },
  fixtures: {
    seededOrder: async ({ app }, use) => {
      const orderId = "ord_123";
      await use(orderId);
    },
  },
});

export default testFlow(
  "admin inspects order",
  { setup: "admin" },
  async ({ app, expect, seededOrder }) => {
    await app.openLink(`/orders/${seededOrder}`);
    await expect({ testID: "order-status" }).toContainText("Paid");
  },
);
```

### Compiled Batch Flows (`flow.batch` & `flowMatrix.batch`)

For deterministic DOM flows and combinatorial matrices, declare a static `BatchStepOp[]` plan with `flow.batch()` or `flowMatrix.batch()` so Spana hands the entire run directly to the native `spana-ftlc` binary (`spana install ftlc`, FTLC `0.5.6`) over stdin JSON and falls back transparently to JS/TS Direct CDP (`--no-ftlc`) when absent or incompatible:

```ts
import { flow, flowMatrix } from "spana-test";

export const single = flow.batch("smoke checkout", { url: "/" }, [
  { op: "expectVisible", selector: { testID: "cm-title" } },
  { op: "tap", selector: { testID: "btn-add-context" } },
  { op: "fill", selector: { testID: "input-ctx-title" }, text: "Spec #1" },
  { op: "tap", selector: { testID: "btn-save-context" } },
  { op: "expectText", selector: { testID: "toast" }, text: "Spec #1", exact: false },
]);

export default flowMatrix.batch(
  "Context Manager",
  {
    axes: {
      workspace: ["weyland", "tyrell"] as const,
      role: ["admin", "viewer"] as const,
    },
    affinityBy: "workspace",
  },
  ({ case: c }) => [
    { op: "evaluate", label: "bootCase", expr: `window.__spanaBoot(${JSON.stringify(c)})` },
    { op: "expectVisible", selector: { testID: "cm-title" } },
    { op: "expectText", selector: { testID: "role-badge" }, text: c.role, exact: true },
  ],
);
```

---

## Selector Priority & Dual-Channel Rules

1. **`{ testID: "..." }`** (preferred) — maps to `data-testid` / `testID` (Web, Shadow DOM, same-origin `<iframe>`, Capacitor WebView, Electron, Electrobun), `resource-id` (Android), and `accessibilityIdentifier` (iOS).
2. **`systemUI({ text: "..." })` / `systemUI({ accessibilityLabel: "..." })`** — routes straight to native OS UI (permission sheets, OAuth `SFSafariViewController`, Chrome Custom Tabs) and skips DOM channels.
3. **`{ accessibilityLabel: "..." }`** — OS accessibility label / `aria-label`.
4. **`{ text: "..." }`** — visible text match.
5. **Relative selectors:** `{ selector: { text: "Edit" }, below: { testID: "user-row-1" } }` (`below`, `above`, `leftOf`, `rightOf`, `childOf`).
6. **`{ point: { x, y } }`** — last resort only.

### Common `app` & `expect` APIs

- **Actions:** `app.tap()`, `app.doubleTap()`, `app.longPress()`, `app.inputText()`, `app.pressKey()`, `app.dismissKeyboard()`, `app.scrollUntilVisible()`, `app.backUntilVisible()`, `app.openLink()`, `app.takeScreenshot()`, `app.evaluate()`
- **Network mocks:** `app.mockNetwork()` and `app.blockNetwork()` work on the web, in debuggable Android WebViews, and in WebViews using `spana-bridge`. They do not intercept native HTTP clients.
- **Web helpers:** `app.setNetworkConditions()`, `app.saveAuthState()`, `app.loadAuthState()`, `app.getConsoleLogs()`, `app.getJSErrors()`, `app.openStory()`
- **Assertions (auto-waiting with MutationObserver reactive waits on web):** `toBeVisible()`, `toBeHidden()`, `toHaveText()`, `toContainText()`, `toMatchText()`, `toHaveValue()`, `toBeEnabled()`, `toBeDisabled()`, `toHaveAttribute()`, `toMatchScreenshot({ mode: "layout-tolerant" })`, `toPassAccessibilityAudit()`
- **Flow modifiers:** use `skip` or `fixme` with `{ platform, reason }`, `flow.only()` to focus local runs, and `retries` to override the project or CLI repeat count.
- **Custom checks:** `expect.soft(selector)` collects failures, `expect.poll(fn, options).toBe(value)` retries a returned value, and `expect(fn).toPass(options)` retries a throwing assertion callback. On Playwright web use `toMatchAriaSnapshot()` for ARIA YAML; use `--js-coverage` for Chromium coverage artifacts.
- **Device emulation:** use `app.setGeolocation()`, `app.grantPermission()` (one name or a list; grants add up per origin) / `app.denyPermission()`, and `app.setOrientation()` on supported targets. Use `app.setSystemTime()` on Playwright, `app.simulateBiometric()` on supported emulators/simulators, and `app.sendPushNotification()` on iOS simulators.

---

## Fast Configuration & CI Filters (`spana.config.ts`)

```ts
import {
  defineConfig,
  decisionFilter,
  createLogprobDecisionJudge,
  pathRuleFilter,
} from "spana-test";

export default defineConfig({
  apps: {
    web: { url: "http://localhost:3000" },
    android: { packageName: "com.example.app", appPath: "./builds/app.apk" },
    ios: { bundleId: "com.example.app", appPath: "./builds/MyApp.app" },
  },
  execution: {
    ftlc: {
      enabled: true, // auto-handoff flow.batch() / flowMatrix.batch() to spana-ftlc (0.5.6)
      browsers: 1, // use 2 for Blood Browser at 16+ workers
    },
    web: {
      browser: "chromium", // or engine: "cdp" | "lightpanda" with cdpUrl, or wsEndpoint for BrowserStack Automate Web
      headless: true,
      warmBrowser: true,
      instantAnimations: true,
      blockResources: ["image", "font", "media"],
    },
  },
  defaults: {
    waitTimeout: 5000,
    failFastWhenIdle: false, // set true on web to fail missing selectors once page is idle
  },
  filters: [
    pathRuleFilter({
      rules: [{ matchFlow: { tag: "billing" }, watchPaths: ["src/billing/"] }],
    }),
    decisionFilter({
      alwaysRunTags: ["smoke"],
      judge: createLogprobDecisionJudge({
        provider: "openai",
        baseUrl: "http://127.0.0.1:8000/v1",
        model: "typesafe-ai/jev",
      }),
    }),
  ],
  reporters: ["console", "html"],
});
```

---

## Failure Investigation & Fixing Application Bugs

When a flow fails, decide first whether the bug is in the **test** or in the **application under test** — never paper over real app bugs with `sleep()` or loosened assertions:

1. **Inspect `failure-bundle.json` and `report.html` playback** in `.spana/artifacts/` (or `spana-output/`): check the visual timeline frames + click-ripple position, failed step, nearby selectors, inline `consoleLogs`, and uncaught `jsErrors`.
2. **Fix missing `data-testid` / `testID` in the app** when an interactive control has no stable selector (`spana_observe` shows unlabelled buttons/inputs) — add `data-testid` to the component rather than relying on fragile text/coordinate selectors.
3. **Fix hydration / overlay races in the app** when taps wait on obscured overlays or fire before client state boots — set `window.__SPANA_APP_READY__ = true` once hydration/auth settles (Spana automatically awaits it) and guard async tab/filter fetches with `AbortController` or a request sequence counter so stale responses cannot overwrite newer UI state.
4. **Fix accessibility violations in the app** when `spana_assert_accessible` / `toPassAccessibilityAudit()` reports WCAG failures — repair missing `aria-label`s, `<label htmlFor>`, button semantics, and color contrast in the component source rather than excluding rules.
5. **Eliminate flaky test setup** — use `app.fill()` (atomic 1-RTT clear+type), `definePersona()` / `PersonaAuthCache` / `createApiFixture()` instead of repeated UI login, `execution.web.engine: "auto"` (Direct CDP with automatic OOPIF iframe support), `artifacts.video: "retain-on-failure"` + `artifacts.playback: true` for visual debugging, and always run `spana validate` before `spana test`.

---

## Property Fuzzing (`spana fuzz`)

Run zero-LLM property-based UI exploration without authoring a script first. `spana fuzz` checks four built-in invariants (no uncaught page errors, no `console.error`, no HTTP 5xx, no broken images), picks novelty-weighted actions inside the start origin, and shrinks violations with delta debugging (`ddmin`) into a runnable `.flow.ts` regression file:

```bash
spana fuzz --url http://127.0.0.1:3000 --steps 200 --duration 30000 --export-flow flows/fuzz-repro.flow.ts
```

For domain rules and temporal liveness checks (`always`, `never`, `eventually().within()`, `next`, `until`), author a `.fuzz.ts` spec using `spana-test/fuzz`:

```ts
import { always, defineFuzzSpec, eventually, extract, now, weighted } from "spana-test/fuzz";

const total = extract("total", (s) => Number(s.custom["total"] ?? 0));
const status = extract("status", (s) => String(s.custom["status"] ?? "idle"));

export default defineFuzzSpec({
  name: "shop-invariants",
  extractors: [total, status],
  properties: {
    "cart-total-non-negative": always(() => total.current >= 0),
    "checkout-settles": always(() =>
      now(() => status.current === "submitting").implies(
        eventually(() => status.current === "idle").within(1, "seconds"),
      ),
    ),
  },
  actions: weighted([
    [5, { kind: "tap", selector: { testID: "add" } }],
    [2, { kind: "tap", selector: { testID: "checkout" } }],
  ]),
});
```

---

## Bug bash (`spana explore`)

A bug bash runs many `spana explore` sessions, one per **charter**, and turns each finding into a **repro** flow. A finding counts as a bug only when its repro goes red on the defect.

`spana explore` needs a model: `agent` in `spana.config.ts`, or `SPANA_AGENT_API_KEY` (plus `SPANA_AGENT_BASE_URL` / `SPANA_AGENT_MODEL` for a non-OpenAI provider).

1. **Write 5–10 charters.** Read the routes/screens and, for a branch, `git diff <base>...HEAD`. A charter is one sentence: an area plus a posture ("Check out as a first-time buyer with an expired card"; postures: first-time user, power user, edge input, slow network, interrupted flow). Done when every changed screen (or every top-level route) is in at least one charter.
2. **Run the explores**, at most 4 at a time, each with its own `--output-dir`. On iOS/Android each parallel run needs its own `--device`; with one device, run them in sequence.

   ```bash
   spana explore "<charter>" --output-dir .spana/bugbash/<n> --max-steps 20 [--changed-since origin/main] [--session auth.json] [--platform ios --device <udid>]
   ```

   Each run writes `report.md` + `report.json` (findings with severity, URL, screenshot) and exits 1 when it found an `issue`. Pass already-reviewed findings with `--context` so later runs skip them.

3. **Triage.** Merge findings across reports and drop duplicates. Reject a finding with a known cause: an explorer limit (it mis-tapped or misread), the local environment, intended design, or seed data. Record the reason.
4. **Write a repro per remaining finding**: a normal `.flow.ts` with `tags: ["bugbash"]` that asserts the correct behaviour. Run it (`spana test <file>`). Red on the defect → confirmed bug. Green → reject the finding.
5. **Report** in this order: confirmed bugs (repro path, screenshot, steps), unverifiable risks, rejected findings with reasons, warnings.

Keep repros out of the merge gate until the bug is fixed: `spana test --grep-invert @bugbash`.
