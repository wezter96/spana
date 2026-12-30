---
title: Autonomous E2E Guardian Agent
description: Set up a self-hosted, budget-bounded Spana agent backed by SQLite telemetry to triage failures, auto-heal selector drift, and continuously optimize your E2E suite over time.
---

Running a fast E2E suite once is easy. Keeping it **fast and green six months later** — as product
teams rename buttons, add debounces, and ship new flows — usually falls on manual firefighting.

You can automate that maintenance safely by pairing **Spana's structured telemetry** (`--reporter
json`, `--reporter time-sinks`, `failure-bundle.json`, and `spana mcp`) with a **single-file
SQLite telemetry store** and a **budget-bounded coding agent** (inspired by AgentSuite's AgentBots
architecture): hard call budgets, idempotent operation receipts, strict bug-vs-drift triage, and
human-approved PRs.

## Architecture

```text
  CI / Nightly Schedule
          │
          ▼
  spana test --reporter console,json:spana-output/report.json,time-sinks:spana-output/sinks.json
          │
          ▼
  scripts/spana-telemetry-ingest.ts  ──▶  .spana/telemetry.sqlite (WAL mode)
                                            ├── runs           (commit, wall time, time-sink totals)
                                            ├── flow_runs      (status, attempts, duration, sinks, error)
                                            ├── step_spans     (slowest app.*/expect.* call aggregates)
                                            └── bot_actions    (idempotent receipts, budgets, PR status)
          │
          ▼
  Scheduled Guardian Agent (Claude Code / Codex / Cursor / Antigravity / CI cron)
          │
          ├── 1. Query SQLite: top flaky flows, P95 regressions, top idle time-sinks
          ├── 2. Triage: real app regression → file issue (do NOT edit test)
          ├── 3. Auto-heal selector drift via `spana mcp` (verify live DOM/a11y)
          ├── 4. Optimize slow flows (remove sleeps, add `--virtual-clock` / `storageState`)
          └── 5. Prove 3/3 passes with `--retries 0` → open PR requiring human approval
```

No external observability SaaS or database cluster is required: a single WAL-mode SQLite file
(`bun:sqlite` or Node 22+ `node:sqlite`) holds months of run history and runs locally or in CI
(persisted via CI cache/artifact or a small self-hosted runner). Teams running dozens of repos can
point the same schema at Postgres.

---

## 1. Copy-paste prompt to scaffold the guardian

Paste this into Claude Code, Codex, Cursor, or Antigravity inside your repository:

```text
Set up a self-hosted Spana E2E Guardian (telemetry database + bounded auto-heal & optimization workflow) in this repository.

Reference architecture: https://spana.antonwester.se/guides/autonomous-e2e-agent/
Spana API & CLI reference: https://spana.antonwester.se/llms-full.txt

Build these four pieces:
1. Telemetry store (`scripts/spana-telemetry-db.ts`):
   - Single-file WAL-mode SQLite database at `.spana/telemetry.sqlite` (using `bun:sqlite`, or `node:sqlite` on Node 22+).
   - Tables: `runs`, `flow_runs`, `step_spans`, `bot_actions` (with unique `operation_id` receipts and weekly/per-run budget counters).
   - Privacy rule: NEVER store cookies, tokens, headers, screenshots, or typed user text in SQLite — store only flow names, file paths, durations, time-sink numbers, error categories, and sanitized step counts.
2. CI & local ingestion script (`scripts/spana-telemetry-ingest.ts`):
   - Reads Spana's `--reporter json:<file>` NDJSON (`flowPass`, `flowFail`, `runComplete`, per-flow `timings`, and `timeSinks`) and writes one atomic transaction into SQLite.
   - Prints a concise health summary: pass rate, flaky flows (7-day), P95 duration regressions (>30% vs 14-day baseline), and top idle time-sinks (`sleepMs`, `timedOutMs`, `slowEvaluateMs`).
3. Guardian runner prompt / workflow (`scripts/spana-guardian.md` + optional `.github/workflows/spana-guardian.yml` on a nightly schedule):
   - Hard budgets: max 3 attempts per failing flow, max 5 PRs per week; stop immediately if the budget ledger is exhausted.
   - Strict triage: inspect `failure-bundle.json` + recent `git log`. If the app itself regressed, open/update an issue with evidence and DO NOT modify the test.
   - Selector drift only: connect live via `spana mcp`, confirm the renamed/moved element, update to a stable `testID` or ARIA role, never weaken or remove assertions.
   - Continuous speed optimization: target the #1 idle time-sink or P95 regression from SQLite (replace fixed sleeps with `expect()`, add `--virtual-clock` / `app.waitForImages()` / `storageState`).
   - Proof gate: every change runs on an isolated branch/worktree, passes `npx spana validate`, and passes 3 consecutive runs with `--retries 0` before opening a draft PR that requires human approval (never auto-merge to `main`).
4. Verify end-to-end by running our Spana suite once with `--reporter console,json:spana-output/report.json`, running the ingest script, and printing the first SQLite health report.
```

---

## 2. SQLite telemetry schema

Spana's JSON reporter already records everything a guardian agent needs (`timings`, `timeSinks`,
per-step wait/dispatch breakdowns, and `error.category`). Store only low-risk operational telemetry
— matching Spana's Effect span redaction rules (no cookies, tokens, headers, or typed input):

```sql title="scripts/spana-telemetry.sql"
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS runs (
  run_id           TEXT PRIMARY KEY,
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  git_sha          TEXT NOT NULL,
  branch           TEXT NOT NULL,
  host             TEXT NOT NULL,
  workers          INTEGER NOT NULL DEFAULT 1,
  total            INTEGER NOT NULL,
  passed           INTEGER NOT NULL,
  failed           INTEGER NOT NULL,
  skipped          INTEGER NOT NULL,
  flaky            INTEGER NOT NULL DEFAULT 0,
  duration_ms      REAL NOT NULL,
  idle_ms          REAL NOT NULL DEFAULT 0,
  sleep_ms         REAL NOT NULL DEFAULT 0,
  timed_out_ms     REAL NOT NULL DEFAULT 0,
  slow_evaluate_ms REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS flow_runs (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id              TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  flow_name           TEXT NOT NULL,
  file_path           TEXT,
  platform            TEXT NOT NULL,
  status              TEXT NOT NULL, -- passed | failed | skipped
  attempts            INTEGER NOT NULL DEFAULT 1,
  duration_ms         REAL NOT NULL,
  setup_ms            REAL NOT NULL DEFAULT 0,
  body_ms             REAL NOT NULL DEFAULT 0,
  user_code_ms        REAL NOT NULL DEFAULT 0,
  sleep_ms            REAL NOT NULL DEFAULT 0,
  timed_out_ms        REAL NOT NULL DEFAULT 0,
  slow_evaluate_ms    REAL NOT NULL DEFAULT 0,
  error_category      TEXT,
  error_summary       TEXT,
  failure_bundle_path TEXT
);

CREATE INDEX IF NOT EXISTS idx_flow_runs_name_time
  ON flow_runs(flow_name, platform, id DESC);

CREATE TABLE IF NOT EXISTS step_spans (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id     TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  flow_name  TEXT NOT NULL,
  method     TEXT NOT NULL, -- e.g. app.tap, expect.toBeVisible, app.evaluate
  call_count INTEGER NOT NULL,
  total_ms   REAL NOT NULL
);

-- AgentBots-style durable receipts & hard budget ledger
CREATE TABLE IF NOT EXISTS bot_actions (
  operation_id TEXT PRIMARY KEY, -- idempotent key, e.g. "heal:<sha>:<flow_name>"
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  kind         TEXT NOT NULL,    -- triage_issue | heal_pr | optimize_pr
  flow_name    TEXT NOT NULL,
  status       TEXT NOT NULL,    -- pending | needs_approval | merged | rejected | failed
  attempts     INTEGER NOT NULL DEFAULT 1,
  pr_url       TEXT,
  summary      TEXT
);
```

---

## 3. Zero-dependency ingestion script

Run your normal CI or nightly suite with `--reporter json:spana-output/report.json`, then feed the
NDJSON file into SQLite:

```bash
npx spana test --reporter console,json:spana-output/report.json,time-sinks:spana-output/sinks.json
bun scripts/spana-telemetry-ingest.ts spana-output/report.json
```

```ts title="scripts/spana-telemetry-ingest.ts"
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";

const reportPath = process.argv[2] ?? "spana-output/report.json";
const dbPath = process.env.SPANA_TELEMETRY_DB ?? ".spana/telemetry.sqlite";
mkdirSync(dirname(dbPath), { recursive: true });

const db = new Database(dbPath, { create: true });
db.exec(readFileSync("scripts/spana-telemetry.sql", "utf8"));

const lines = readFileSync(reportPath, "utf8")
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line));

const summary = lines.find((e) => e.event === "runComplete");
if (!summary) throw new Error(`No runComplete event found in ${reportPath}`);

const git = (args: string[]) => {
  try {
    return execFileSync("git", args, { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
};

const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const sinks = summary.timeSinks ?? {};

const insertRun = db.prepare(`
  INSERT INTO runs (
    run_id, git_sha, branch, host, workers, total, passed, failed, skipped, flaky,
    duration_ms, idle_ms, sleep_ms, timed_out_ms, slow_evaluate_ms
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const insertFlow = db.prepare(`
  INSERT INTO flow_runs (
    run_id, flow_name, file_path, platform, status, attempts, duration_ms,
    setup_ms, body_ms, user_code_ms, sleep_ms, timed_out_ms, slow_evaluate_ms,
    error_category, error_summary
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const insertSpan = db.prepare(`
  INSERT INTO step_spans (run_id, flow_name, method, call_count, total_ms)
  VALUES (?, ?, ?, ?, ?)
`);

db.transaction(() => {
  insertRun.run(
    runId,
    process.env.GITHUB_SHA ?? git(["rev-parse", "--short", "HEAD"]),
    process.env.GITHUB_REF_NAME ?? git(["rev-parse", "--abbrev-ref", "HEAD"]),
    hostname(),
    Number(process.env.SPANA_WORKERS ?? 1),
    summary.total ?? 0,
    summary.passed ?? 0,
    summary.failed ?? 0,
    summary.skipped ?? 0,
    summary.flaky ?? 0,
    summary.durationMs ?? 0,
    sinks.idleMs ?? 0,
    sinks.sleepMs ?? 0,
    sinks.timedOutMs ?? 0,
    sinks.slowEvaluateMs ?? 0,
  );

  for (const ev of lines) {
    if (ev.event !== "flowPass" && ev.event !== "flowFail") continue;
    const t = ev.timings ?? {};
    const fs = t.sinks ?? {};
    insertFlow.run(
      runId,
      ev.name,
      ev.file ?? null,
      ev.platform ?? "web",
      ev.status,
      ev.attempts ?? 1,
      ev.durationMs ?? 0,
      t.setupMs ?? 0,
      t.bodyMs ?? 0,
      t.userCodeMs ?? 0,
      fs.sleepMs ?? 0,
      fs.timedOutMs ?? 0,
      fs.slowEvaluateMs ?? 0,
      ev.error?.category ?? null,
      ev.error?.message ? String(ev.error.message).slice(0, 240) : null,
    );
    for (const [method, stat] of Object.entries<any>(t.calls ?? {})) {
      insertSpan.run(runId, ev.name, method, stat.count ?? 0, stat.ms ?? 0);
    }
  }
})();

console.log(`Recorded run ${runId} into ${dbPath}`);
```

---

## 4. Queries your guardian agent runs every tick

Give the guardian read-only SQL queries so it picks the highest-leverage work automatically instead
of guessing:

```sql
-- 1. Flakiest flows over the last 14 days (fail or retry rate)
SELECT
  flow_name,
  platform,
  COUNT(*) AS runs,
  SUM(CASE WHEN status = 'failed' OR attempts > 1 THEN 1 ELSE 0 END) AS unstable,
  ROUND(AVG(duration_ms), 1) AS avg_ms
FROM flow_runs f
JOIN runs r USING (run_id)
WHERE r.created_at >= datetime('now', '-14 days')
GROUP BY flow_name, platform
HAVING unstable > 0
ORDER BY unstable DESC, avg_ms DESC
LIMIT 10;

-- 2. Biggest idle time-sinks (fixed sleeps, timed-out waits, slow evaluates)
SELECT
  flow_name,
  file_path,
  ROUND(AVG(sleep_ms), 1) AS avg_sleep_ms,
  ROUND(AVG(timed_out_ms), 1) AS avg_timeout_ms,
  ROUND(AVG(slow_evaluate_ms), 1) AS avg_slow_eval_ms
FROM flow_runs f
JOIN runs r USING (run_id)
WHERE r.created_at >= datetime('now', '-7 days')
GROUP BY flow_name, file_path
HAVING (avg_sleep_ms + avg_timeout_ms + avg_slow_eval_ms) > 250
ORDER BY (avg_sleep_ms + avg_timeout_ms + avg_slow_eval_ms) DESC
LIMIT 10;

-- 3. Weekly bot budget check (stop if >= 5 PRs already opened this week)
SELECT COUNT(*) AS weekly_prs
FROM bot_actions
WHERE kind IN ('heal_pr', 'optimize_pr')
  AND created_at >= datetime('now', '-7 days');
```

---

## 5. Non-negotiable guardrails (borrowed from AgentBots)

An autonomous test bot without strict bounds will happily delete failing assertions to make CI
green. Enforce these five rules in code and in your bot prompt:

1. **Hard budgets & idempotent receipts:** Record every proposed action in `bot_actions` with a
   deterministic `operation_id` before executing, and cap attempts (e.g. max 3 per flow, max 5 PRs
   per week). If the budget hits zero, exit cleanly and notify a human.
2. **Never hide a product bug:** Compare `failure-bundle.json` (DOM/a11y tree, console logs, JS
   errors) against recent commits (`git log -n 10`). If an API returned 500, an uncaught JS error
   fired, or an expected business outcome vanished, **open an issue — never edit the test**.
3. **Verify fixes live and 3× consecutively:** Use `spana mcp` (`spana_observe`, `spana_tap`,
   `spana_assert_visible`) to confirm the replacement `testID` or ARIA selector against the real app,
   then run the updated flow **3 consecutive times with `--retries 0`**.
4. **Human approval gate (`needs_approval`):** Every auto-heal or speed-optimization PR opens as a
   draft PR with before/after SQLite timings, `failure-bundle.json` diff, and 3/3 pass evidence. A
   human reviews and merges — never push directly to `main`.
5. **Localhost & secret hygiene:** Never write cookies, bearer tokens, passwords, or typed form
   values into SQLite or PR comments. If you expose a local status viewer for your telemetry DB,
   bind it to `127.0.0.1` only.

## Related

- [Optimize your E2E suite](/getting-started/fastest-path/)
- [CI/CD Integration](/guides/ci-integration/)
- [Reporters & Time-Sink JSON](/reference/reporters/#the-time-sink-report-in-json)
- [Effect Driver Spans](/guides/effect/#driver-spans)
