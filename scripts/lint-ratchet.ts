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

const parsed = JSON.parse(output) as { diagnostics?: Diagnostic[] };
const byRule = countDiagnostics(parsed.diagnostics ?? []);
const counts = new Map([...byRule].map(([rule, diagnostics]) => [rule, diagnostics.length]));

if (update) {
  const sorted = Object.fromEntries([...counts].toSorted(([a], [b]) => a.localeCompare(b)));
  writeFileSync(baselinePath, `${JSON.stringify(sorted, null, 2)}\n`);
  console.log(`lint-ratchet: baseline updated (${counts.size} rules, ${parsed.diagnostics?.length ?? 0} hits)`);
  process.exit(0);
}

const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as Record<string, number>;
let regressions = 0;
const improvements: string[] = [];

for (const [rule, diagnostics] of byRule) {
  const allowed = baseline[rule] ?? 0;
  if (diagnostics.length > allowed) {
    regressions += 1;
    console.error(`lint-ratchet: ${rule}: ${diagnostics.length} hits, baseline ${allowed}`);
    for (const diagnostic of diagnostics.slice(0, 3)) console.error(`  ${formatLocation(diagnostic)}`);
  } else if (diagnostics.length < allowed) {
    improvements.push(`${rule}: ${allowed} -> ${diagnostics.length}`);
  }
}
for (const [rule, allowed] of Object.entries(baseline)) {
  if (!byRule.has(rule)) improvements.push(`${rule}: ${allowed} -> 0`);
}

for (const improvement of improvements) console.log(`lint-ratchet: improved ${improvement}`);
if (regressions > 0) {
  console.error(`lint-ratchet: ${regressions} rule(s) above baseline; fix them or justify a baseline update`);
  process.exit(1);
}
console.log(`lint-ratchet: ok (${parsed.diagnostics?.length ?? 0} known hits across ${counts.size} rules)`);
