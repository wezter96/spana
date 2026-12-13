#!/usr/bin/env bun
/**
 * Oxlint debt ratchet.
 *
 * The rules in `.oxlint-debt.json` are off in `.oxlintrc.json` and recorded in
 * `.oxlint-debt-baseline.json`. This script lints with the debt config and fails when a
 * rule reports more hits than its baseline. Fixing hits is always allowed; run with
 * `--update` to lower the baseline after a fix.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const root = join(scriptDir, "..");
const baselinePath = join(root, ".oxlint-debt-baseline.json");

interface DiagnosticSpan {
  line?: number;
  column?: number;
}

interface DiagnosticLabel {
  span?: DiagnosticSpan;
}

interface Diagnostic {
  code?: string;
  filename?: string;
  labels?: DiagnosticLabel[];
}

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue };
type JsonObject = { readonly [key: string]: JsonValue };

function validate(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

function parseLabel(label: JsonValue): DiagnosticLabel | null {
  if (!isJsonObject(label)) return null;
  const rawSpan = label["span"];
  if (!isJsonObject(rawSpan)) return { span: undefined };
  return {
    span: {
      line: typeof rawSpan["line"] === "number" ? rawSpan["line"] : undefined,
      column: typeof rawSpan["column"] === "number" ? rawSpan["column"] : undefined,
    },
  };
}

function parseDiagnosticItem(item: JsonValue): Diagnostic | null {
  if (!isJsonObject(item)) return null;
  const rawLabels = item["labels"];
  const labels: DiagnosticLabel[] = [];
  if (Array.isArray(rawLabels)) {
    for (const rawLabel of rawLabels) {
      const parsed = parseLabel(rawLabel);
      if (parsed !== null) labels.push(parsed);
    }
  }
  return {
    code: typeof item["code"] === "string" ? item["code"] : undefined,
    filename: typeof item["filename"] === "string" ? item["filename"] : undefined,
    labels,
  };
}

function decodeDiagnostics(raw: JsonObject): Diagnostic[] {
  const rawDiagnostics = raw["diagnostics"];
  if (!Array.isArray(rawDiagnostics)) return [];
  const out: Diagnostic[] = [];
  for (const item of rawDiagnostics) {
    const parsed = parseDiagnosticItem(item);
    if (parsed !== null) out.push(parsed);
  }
  return out;
}

function decodeBaseline(raw: JsonObject): Map<string, number> {
  const baseline = new Map<string, number>();
  for (const [rule, value] of Object.entries(raw)) {
    if (typeof value === "number") baseline.set(rule, value);
  }
  return baseline;
}

function runOxlintDebt(): string {
  const runner = join(root, "node_modules", ".bin", "effect-tsgo");
  const proc = spawnSync(
    runner,
    ["--tsrs-lint", "oxlint", "-c", join(root, ".oxlint-debt.json"), ".", "-f", "json"],
    {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  const exitCode = proc.status ?? 1;
  if (exitCode !== 0 && exitCode !== 1) {
    console.error(`lint-ratchet: oxlint exited ${exitCode}`);
    process.exit(exitCode);
  }
  return proc.stdout;
}

function parseJson<T>(text: string, decoder: (raw: JsonObject) => T): T {
  const parsed: unknown = JSON.parse(text);
  return validate(parsed) ? decoder(parsed) : decoder({});
}

function writeUpdatedBaseline(counts: Map<string, number>, totalHits: number): void {
  const sorted = Object.fromEntries(
    [...counts].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  writeFileSync(baselinePath, `${JSON.stringify(sorted, null, 2)}\n`);
  console.log(`lint-ratchet: baseline updated (${counts.size} rules, ${totalHits} hits)`);
}

function checkAgainstBaseline(
  byRule: Map<string, Diagnostic[]>,
  baseline: Map<string, number>,
): number {
  let regressions = 0;
  const improvements: string[] = [];

  for (const [rule, diagnostics] of byRule) {
    const allowed = baseline.get(rule) ?? 0;
    if (diagnostics.length > allowed) {
      regressions += 1;
      console.error(`lint-ratchet: ${rule}: ${diagnostics.length} hits, baseline ${allowed}`);
      for (const diagnostic of diagnostics.slice(0, 3)) {
        console.error(`  ${formatLocation(diagnostic)}`);
      }
    } else if (diagnostics.length < allowed) {
      improvements.push(`${rule}: ${allowed} -> ${diagnostics.length}`);
    }
  }
  for (const [rule, allowed] of baseline) {
    if (!byRule.has(rule)) improvements.push(`${rule}: ${allowed} -> 0`);
  }

  for (const improvement of improvements) console.log(`lint-ratchet: improved ${improvement}`);
  return regressions;
}

function main(): void {
  const update = process.argv.includes("--update");
  const output = runOxlintDebt();
  const allDiagnostics = parseJson(output, decodeDiagnostics);
  const byRule = countDiagnostics(allDiagnostics);
  const counts = new Map([...byRule].map(([rule, diagnostics]) => [rule, diagnostics.length]));

  if (update) {
    writeUpdatedBaseline(counts, allDiagnostics.length);
    process.exit(0);
  }

  const baseline = parseJson(readFileSync(baselinePath, "utf8"), decodeBaseline);
  const regressions = checkAgainstBaseline(byRule, baseline);

  if (regressions > 0) {
    console.error(
      `lint-ratchet: ${regressions} rule(s) above baseline; fix them or justify a baseline update`,
    );
    process.exit(1);
  }
  console.log(`lint-ratchet: ok (${allDiagnostics.length} known hits across ${counts.size} rules)`);
}

main();
