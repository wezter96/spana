---
title: Reporters
description: Built-in reporters for test output — console, JSON, JUnit, HTML, Allure, and GitHub.
---

Spana ships six reporters. Use one or combine several to get both human-readable output and machine-readable artifacts from the same run.

## Enabling reporters

**CLI flag** (comma-separated; if you repeat `--reporter`, only the last one is used):

```bash
spana test --reporter console,html
```

**Config file** (`spana.config.ts`):

```ts
export default defineConfig({
  reporters: ["console", "html"],
});
```

The CLI flag replaces `reporters` from the config. With neither set, Spana uses `console`. Multiple reporters run simultaneously. Each receives the same flow results as they complete.

---

## Console (default)

Human-readable terminal output with pass/fail symbols, per-platform summaries, and failure details.

**Enable:** active by default. Explicitly: `--reporter console`.

**Output:** stdout.

```
  ✓ login flow (1243ms)
  ✗ [android] login flow (3891ms)

web (Playwright)              ✓  1/1 passed (1.2s)
android (UiAutomator2)        ✗  0/1 passed (3.9s)

--- Failures ---
✗ [android] login flow
  Category: timeout
  Timed out waiting for selector "welcome-text"

1/2 passed, 1 failed (3.9s)
```

Flaky tests (passed on retry) are tagged `[flaky, passed on attempt N]` and listed with `~` in a "Flaky" section. Scenario steps (Given/When/Then) are printed inline when using Gherkin-style flows.

**When to use:** local development and quick CI feedback.

---

## JSON

Streams newline-delimited JSON events to stdout. Each line is a self-contained JSON object.

**Enable:** `--reporter json`

**Output:** stdout (one JSON object per line). Each event holds every field of the `FlowResult` or `RunSummary`, plus `event`.

Events emitted:

| Event         | When                                           |
| ------------- | ---------------------------------------------- |
| `flowPass`    | A flow finishes successfully                   |
| `flowFail`    | A flow fails                                   |
| `runComplete` | All flows have finished; includes full summary |

```json
{"event":"flowPass","name":"login flow","platform":"web","status":"passed","durationMs":1243}
{"event":"flowFail","name":"login flow","platform":"android","status":"failed","durationMs":3891,"error":{"message":"Timed out","category":"timeout"}}
{"event":"runComplete","total":2,"passed":1,"failed":1,"skipped":0,"flaky":0,"durationMs":3891}
```

Since 0.26, `flowPass` and `flowFail` also carry `timings`: where the flow's time went.

```json
"timings": {
  "setupMs": 4.1, "hooksMs": 0, "bodyMs": 1180.5, "artifactsMs": 0.6, "userCodeMs": 212.3,
  "calls": { "app.tap": { "count": 20, "ms": 410.2 }, "app.evaluate": { "count": 25, "ms": 30.8 } }
}
```

`setupMs` is spana's per-flow reset and setup, `calls` counts every `app` / `expect` call by name
(steps and non-step calls such as `evaluate`, `isVisible` or `count`), and `userCodeMs` is the
body time outside those calls: the flow's own code and waits. Each step in `steps` has its own
`timings` too (`wait`, split into `mainFrame` / `frames` when iframes are searched, and for taps
`dispatch`, `guard`, `settle` and `attempts`), also on a failed step.

### The time-sink report in JSON

`runComplete` (or the file, with `--reporter json:<file>`) has `timeSinks`: where the run's flow
time went, the same numbers the console prints under "Where flow time went". It has the idle
buckets (`sleepMs`, `timedOutMs`, `slowEvaluateMs`, `idleMs`), the other buckets
(`navigationMs`, `actionMs`, `assertionMs`, `otherMs`), the labeled waits (`labeledWaitMs` and
`waits`, by label, since 0.30.1) and `topFlows`, the 10 most idle flows with a fix hint each.

```json
"timeSinks": {
  "flows": 53, "flowMs": 101700, "idleMs": 3100, "sleepMs": 2900, "timedOutMs": 200,
  "slowEvaluateMs": 0, "navigationMs": 12000, "actionMs": 9000, "assertionMs": 14000,
  "otherMs": 1400, "labeledWaitMs": 62200,
  "waits": { "lock": { "count": 40, "ms": 51000 }, "backend job": { "count": 12, "ms": 11200 } },
  "topFlows": [ … ]
}
```

To get only this report as its own file, for example to collect it from every CI shard, add the
**time-sinks** reporter (since 0.30.1):

```bash
spana test --reporter console,time-sinks:reports/time-sinks.json
```

It writes `{ "timeSinks": { … } }` (`null` when no flow has timings) to that path, or to
`<outputDir>/time-sinks.json` with plain `--reporter time-sinks`.

**When to use:** piping results into other tools, custom dashboards, or CI scripts that parse structured output.

---

## JUnit

Generates a JUnit XML file compatible with Jenkins, GitHub Actions, GitLab CI, and most CI systems that consume test reports.

**Enable:** `--reporter junit`

**Output:** `<outputDir>/junit-report.xml` (default `./spana-output/junit-report.xml`).

```xml
<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="spana" tests="2" failures="1" time="3.891">
  <testsuite name="web" tests="1" failures="0" skipped="0" time="1.243">
    <testcase name="login flow" classname="spana.web" time="1.243"/>
  </testsuite>
  <testsuite name="android" tests="1" failures="1" skipped="0" time="3.891">
    <testcase name="login flow" classname="spana.android" time="3.891">
      <failure message="Timed out waiting for selector">...</failure>
    </testcase>
  </testsuite>
</testsuites>
```

Results are grouped by platform into `<testsuite>` elements. Scenario steps, driver steps, and attachments are included in `<system-out>` when present.

**When to use:** CI pipelines that display JUnit test results (GitHub Actions `test-reporter`, Jenkins JUnit plugin, GitLab test reports).

---

## HTML

![HTML Report](../../../assets/html-report.png)

Single-file HTML report with a dark theme, responsive layout, and embedded screenshots (base64-inlined).

**Enable:** `--reporter html`

**Output:** `<outputDir>/report.html` (default `./spana-output/report.html`).

The report includes:

- **Summary cards** -- passed/total, total time, platform count.
- **Per-platform sections** -- status badge, duration, driver and scenario steps.
- **Step screenshots** -- inline images from each step that captured a screenshot.
- **Final-state screenshots** -- side-by-side comparison of the final screen on each platform.
- **Failure details** -- error messages displayed inline.
- **Video and playback** -- when `artifacts.video` is `"on"` or `"retain-on-failure"`, a video player for the flow recording, and a step-by-step visual playback timeline when frames were captured (`artifacts.playback`). Videos up to 8 MB are inlined; larger videos are linked by a relative path, so keep them next to `report.html`.

**When to use:** sharing results with teammates, reviewing visual state after a run, or archiving test evidence.

---

## Allure

Generates [Allure](https://allurereport.org/) result files for rich CI dashboards with history, trends, and categorized failures.

**Enable:** `--reporter allure`

**Output:** `allure-results/` directory (relative to the current working directory; not configurable from the CLI or config), containing `*-result.json` files and an `environment.properties` file.

```bash
# Run tests with Allure reporter
spana test --reporter console,allure

# Generate and open the Allure report
npx allure generate allure-results --clean -o allure-report
npx allure open allure-report
```

The reporter produces:

- **Result files** — one JSON file per flow with UUID, history ID, labels, steps, and timing
- **Attachments** — screenshots and hierarchy dumps copied into the output directory
- **Environment properties** — platform, framework name, pass/fail counts
- **Flaky detection** — tests that pass on retry are tagged as `flaky` with attempt count
- **Step mapping** — spana steps (tap, assertVisible, etc.) map to Allure test steps with status and duration

**When to use:** CI dashboards that support Allure (Jenkins Allure Plugin, GitHub Actions with `allure-report` action, GitLab with Allure integration).

---

## GitHub

Writes a Markdown run summary for GitHub Actions job summaries and pull request comments: pass/fail/skip counts, a per-platform table, and collapsible failure details with suggestions.

**Enable:** `--reporter github`

**Output:** `<outputDir>/github-pr-summary.md` (default `./spana-output/github-pr-summary.md`). When `$GITHUB_STEP_SUMMARY` is set, the same Markdown is also appended to the job summary. With `--changed-since`, the filter notes are included.

**When to use:** GitHub Actions runs where you want results in the job summary, or a file to post as a PR comment.

---

## Combining reporters

A common setup for CI:

```ts
export default defineConfig({
  reporters: ["console", "junit", "html"],
});
```

This gives you live terminal feedback, a JUnit file for CI test-result ingestion, and an HTML report to upload as a build artifact.

---

## Custom reporters

Need a reporter that isn't built in? See [Custom Reporters](/reference/custom-reporters/) to learn how to write your own using spana's `Reporter` interface.
