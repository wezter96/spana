---
title: Explore
description: Goal-driven exploratory testing that reports findings, plus the bug-bash workflow.
---

`spana explore` gives a model a goal instead of a test file. Each step it looks at the screen, takes up to four actions, and records **findings**. It stops when the goal is covered or the budget ends, then writes an assessment.

```bash
spana explore "Explore the checkout flow like a first-time buyer and report anything off"
```

## Model

Set `agent` in `spana.config.ts`, or the environment variables `SPANA_AGENT_API_KEY` (or `OPENAI_API_KEY`), `SPANA_AGENT_BASE_URL` and `SPANA_AGENT_MODEL`. Any OpenAI-compatible Chat Completions endpoint works.

## Options

| Option                           | What it does                                                                                                                                                                                                                                                                  |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--platform <web\|ios\|android>` | Target (default `web`). iOS/Android use the same runtime as `spana test`: the app is launched, and the model sees the webview DOM and the native hierarchy, so system sheets are visible too Mobile explore is new and not yet proven on a real device: please report issues. |
| `--device <id>`                  | Device, simulator or emulator (see `spana devices`); it must match `--platform`. Give each parallel run its own device.                                                                                                                                                       |
| `--url <url>`                    | Web start URL (default `apps.web.url`).                                                                                                                                                                                                                                       |
| `--session <file>`               | Web only: start signed in from a saved storage state JSON.                                                                                                                                                                                                                    |
| `--changed-since <ref>`          | Explore what changed since `<ref>`. The model gets the changed files, the diff (capped) and the commit messages. Only defects the change could cause count as `issue`. A docs/test-only change is skipped and exits 0.                                                        |
| `--context <text>`               | Vocabulary, and findings already reviewed that the model should skip.                                                                                                                                                                                                         |
| `--max-steps <n>`                | Planning steps (default 8, max 100).                                                                                                                                                                                                                                          |
| `--timeout <ms>`                 | Wall-clock budget (default 600000, max 7200000). Checked between actions; a hung model call is aborted.                                                                                                                                                                       |
| `--output-dir <dir>`             | Report and finding screenshots (default `.spana/explore/<time>`).                                                                                                                                                                                                             |
| `--output <file>`                | Also write the executed actions as a `.flow.ts` draft.                                                                                                                                                                                                                        |
| `--json`                         | Print the full result as JSON on stdout. Without `--json` or `--output`, stdout gets the `.flow.ts` draft. Progress always goes to stderr.                                                                                                                                    |
| `--headed`                       | Web: show the browser.                                                                                                                                                                                                                                                        |

## Output

- Progress per step on stderr, each finding as it is found (`ISSUE` or `warning`, with the URL).
- `report.md` and `report.json` in the output dir: assessment, findings (severity, detail, URL, screenshot), end reason, tokens, and cost when the provider reports one.
- If the run fails part way (device lost, driver error), the report is still written with the findings so far.
- Exit code 1 when an `issue` is found or the run fails. In CI, set `continue-on-error: true` to use findings as a review aid rather than a merge gate.

Severity: `issue` is a real defect (broken behaviour, an error, wrong data, a crash). `warning` is minor or uncertain (copy, layout, slowness).

## Bug bash

A bug bash runs many explores in parallel, one per area, then confirms each finding with a repro flow. The `spana-testing` agent skill shipped with the package has the full steps for a coding agent:

1. Write 5–10 one-sentence charters (an area plus a posture such as first-time user or edge input).
2. Run one `spana explore` per charter, up to four at a time, each with its own `--output-dir` (and `--device` on mobile).
3. Merge findings; reject those with a known cause (explorer limit, local environment, intended design, seed data).
4. Write a `.flow.ts` repro per remaining finding, tagged `bugbash`. A finding is confirmed only when its repro fails on the defect.
5. Keep repros out of the merge gate: `spana test --grep-invert @bugbash`.

Screenshots are not masked: check them before sharing a report. The model sees screen text and, with `--changed-since`, the diff and commit messages; it may only open links on the start origin, so injected text cannot send it to another site.
