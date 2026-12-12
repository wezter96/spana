#!/usr/bin/env bun
/**
 * Oxlint debt ratchet.
 *
 * The rules in `.oxlint-debt.json` are off in `.oxlintrc.json` and recorded in
 * `.oxlint-debt-baseline.json`. This script lints with the debt config and fails when a
 * rule reports more hits than its baseline. Fixing hits is always allowed; run with
 * `--update` to lower the baseline after a fix.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const baselinePath = join(root, ".oxlint-debt-baseline.json");
const update = process.argv.includes("--update");

interface Diagnostic {
  code?: string;
  filename?: string;
  labels?: Array<{ span?: { line?: number; column?: number } }>;
}

/** `effecttsgo(rule-name)` -> `effecttsgo/rule-name`. */
function normalizeCode(code: string): string {
  const match = /^([\w-]+)\((.+)\)$/.exec(code);
  return match ? `${match[1]}/${match[2]}` : code;
}

function countDiagnostics(diagnostics: Diagnostic[]): Map<string, Diagnostic[]> {
  const byRule = new Map<string, Diagnostic[]>();
  for (const diagnostic of diagnostics) {
    if (!diagnostic.code) continue;
    const rule = normalizeCode(diagnostic.code);
    const list = byRule.get(rule) ?? [];
    list.push(diagnostic);
    byRule.set(rule, list);
  }
  return byRule;
}

function formatLocation(diagnostic: Diagnostic): string {
  const line = diagnostic.labels?.[0]?.span?.line;
  return `${diagnostic.filename ?? "?"}${line === undefined ? "" : `:${line}`}`;
}

const runner = join(root, "node_modules", ".bin", "effect-tsgo");
const process_ = Bun.spawn(
  [runner, "--tsrs-lint", "oxlint", "-c", join(root, ".oxlint-debt.json"), ".", "-f", "json"],
  { cwd: root, stdout: "pipe", stderr: "inherit" },
);
const output = await new Response(process_.stdout).text();
const exitCode = await process_.exited;
if (exitCode !== 0 && exitCode !== 1) {
  console.error(`lint-ratchet: oxlint exited ${exitCode}`);
  process.exit(exitCode);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseDiagnostics(raw: unknown): Diagnostic[] {
  if (!isRecord(raw) || !Array.isArray(raw["diagnostics"])) return [];
  const out: Diagnostic[] = [];
  for (const item of raw["diagnostics"]) {
    if (!isRecord(item)) continue;
    const labels: Array<{ span?: { line?: number; column?: number } }> = [];
    if (Array.isArray(item["labels"])) {
      for (const lbl of item["labels"]) {
        if (!isRecord(lbl)) continue;
        const span = isRecord(lbl["span"])
          ? {
              line: typeof lbl["span"]["line"] === "number" ? lbl["span"]["line"] : undefined,
              column: typeof lbl["span"]["column"] === "number" ? lbl["span"]["column"] : undefined,
            }
          : undefined;
        labels.push({ span });
      }
    }
    out.push({
      code: typeof item["code"] === "string" ? item["code"] : undefined,
      filename: typeof item["filename"] === "string" ? item["filename"] : undefined,
      labels,
    });
  }
  return out;
}

const rawOutput: unknown = JSON.parse(output);
const allDiagnostics = parseDiagnostics(rawOutput);
const byRule = countDiagnostics(allDiagnostics);
const counts = new Map([...byRule].map(([rule, diagnostics]) => [rule, diagnostics.length]));

if (update) {
  const sorted = Object.fromEntries(
    [...counts].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  writeFileSync(baselinePath, `${JSON.stringify(sorted, null, 2)}\n`);
  console.log(
    `lint-ratchet: baseline updated (${counts.size} rules, ${allDiagnostics.length} hits)`,
  );
  process.exit(0);
}

const rawBaseline: unknown = JSON.parse(readFileSync(baselinePath, "utf8"));
const baseline: Record<string, number> = {};
if (isRecord(rawBaseline)) {
  for (const [k, v] of Object.entries(rawBaseline)) {
    if (typeof v === "number") baseline[k] = v;
  }
}
let regressions = 0;
const improvements: string[] = [];

for (const [rule, diagnostics] of byRule) {
  const allowed = baseline[rule] ?? 0;
  if (diagnostics.length > allowed) {
    regressions += 1;
    console.error(`lint-ratchet: ${rule}: ${diagnostics.length} hits, baseline ${allowed}`);
    for (const diagnostic of diagnostics.slice(0, 3))
      console.error(`  ${formatLocation(diagnostic)}`);
  } else if (diagnostics.length < allowed) {
    improvements.push(`${rule}: ${allowed} -> ${diagnostics.length}`);
  }
}
for (const [rule, allowed] of Object.entries(baseline)) {
  if (!byRule.has(rule)) improvements.push(`${rule}: ${allowed} -> 0`);
}

for (const improvement of improvements) console.log(`lint-ratchet: improved ${improvement}`);
if (regressions > 0) {
  console.error(
    `lint-ratchet: ${regressions} rule(s) above baseline; fix them or justify a baseline update`,
  );
  process.exit(1);
}
console.log(`lint-ratchet: ok (${allDiagnostics.length} known hits across ${counts.size} rules)`);
