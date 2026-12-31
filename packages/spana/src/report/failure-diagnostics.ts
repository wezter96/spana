import { Option, Schema } from "effect";
import { readFileSync } from "node:fs";
import { whenItems } from "../core/compact.js";
import type { Attachment } from "./types.js";

export interface DiagnosticSection {
  title: string;
  body: string;
  path: string;
}

export interface DiagnosticSectionOptions {
  verbose?: boolean;
}

const JsonFromString = Schema.fromJsonString(Schema.Json);

function isJsonObject(value: Schema.Json | undefined): value is Schema.JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asJsonString(value: Schema.Json | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asJsonNumber(value: Schema.Json | undefined): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function asJsonBoolean(value: Schema.Json | undefined): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function clipText(value: string, maxLines: number, maxChars: number): string {
  const normalized = value.replaceAll("\r\n", "\n").trim();
  if (!normalized) return "";

  const lines = normalized.split("\n");
  let clipped = lines.slice(0, maxLines).join("\n");
  if (clipped.length > maxChars) {
    clipped = clipped.slice(0, maxChars).trimEnd();
  }

  if (clipped.length === normalized.length && lines.length <= maxLines) {
    return clipped;
  }

  return `${clipped}\n... truncated`;
}

function shorten(value: string, max = 48): string {
  return value.length <= max ? value : `${value.slice(0, max - 3)}...`;
}

function readAttachmentText(path: string): Option.Option<string> {
  let content: string | undefined;
  try {
    content = readFileSync(path, "utf8");
  } catch (err) {
    if (process.env["SPANA_DEBUG"]) {
      process.stderr.write(`[spana] Failed to read attachment ${path}: ${String(err)}\n`);
    }
  }
  return Option.fromNullishOr(content);
}

const IDENTITY_FIELDS: ReadonlyArray<readonly [key: string, label: string]> = [
  ["id", "testID"],
  ["text", "text"],
  ["accessibilityLabel", "label"],
  ["resourceId", "resourceId"],
  ["elementType", "type"],
];

function collectElementIdentity(element: Schema.JsonObject): string[] {
  const identity: string[] = [];
  for (const [key, label] of IDENTITY_FIELDS) {
    const val = asJsonString(element[key]);
    if (val) identity.push(`${label}="${shorten(val)}"`);
  }
  if (identity.length === 0) identity.push("element");
  return identity;
}

function formatElementBounds(rawBounds: Schema.Json | undefined): string {
  const bounds = isJsonObject(rawBounds) ? rawBounds : {};
  const bx = asJsonNumber(bounds["x"]) ?? 0;
  const by = asJsonNumber(bounds["y"]) ?? 0;
  const bw = asJsonNumber(bounds["width"]) ?? 0;
  const bh = asJsonNumber(bounds["height"]) ?? 0;
  return `bounds=${Math.round(bx)},${Math.round(by)} ${Math.round(bw)}x${Math.round(bh)}`;
}

function collectElementState(element: Schema.JsonObject): string[] {
  const state: string[] = [];
  if (asJsonBoolean(element["visible"]) === false) state.push("hidden");
  if (asJsonBoolean(element["enabled"]) === false) state.push("disabled");
  if (asJsonBoolean(element["clickable"])) state.push("clickable");
  if (asJsonBoolean(element["focused"])) state.push("focused");
  state.push(formatElementBounds(element["bounds"]));
  return state;
}

function describeElement(element: Schema.JsonObject): string {
  const identity = collectElementIdentity(element);
  const state = collectElementState(element);
  return `${identity.join(" ")} [${state.join(", ")}]`;
}

function summarizeHierarchy(root: Schema.JsonObject): string {
  const lines: string[] = [];
  const limit = 24;
  let visited = 0;

  const stack: Array<{ element: Schema.JsonObject; depth: number }> = [{ element: root, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) break;
    visited += 1;
    if (lines.length < limit) {
      lines.push(`${"  ".repeat(Math.min(current.depth, 6))}- ${describeElement(current.element)}`);
    }
    const children = current.element["children"];
    if (Array.isArray(children)) {
      for (let index = children.length - 1; index >= 0; index--) {
        const child = children[index];
        if (isJsonObject(child)) stack.push({ element: child, depth: current.depth + 1 });
      }
    }
  }

  if (visited > limit) {
    lines.push(`... truncated ${visited - limit} more element(s)`);
  }

  return lines.join("\n");
}

function formatParsedHierarchy(parsed: Schema.Json, verbose: boolean): string | undefined {
  if (verbose) return JSON.stringify(parsed, null, 2);
  if (Array.isArray(parsed)) {
    return clipText(JSON.stringify(parsed, null, 2), 60, 6000);
  }
  if (isJsonObject(parsed)) return summarizeHierarchy(parsed);
  return undefined;
}

function formatHierarchy(raw: string, verbose: boolean): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const parsed = Schema.decodeOption(JsonFromString)(trimmed);
    if (Option.isSome(parsed)) {
      const formatted = formatParsedHierarchy(parsed.value, verbose);
      if (formatted !== undefined) return formatted;
    }
  }

  return clipText(raw, verbose ? 240 : 60, verbose ? 24_000 : 6_000);
}

function formatConsoleLocation(rawLoc: Schema.Json | undefined): string {
  if (!isJsonObject(rawLoc)) return "";
  const locUrl = asJsonString(rawLoc["url"]);
  if (!locUrl) return "";
  const locLine = asJsonNumber(rawLoc["lineNumber"]);
  const locCol = asJsonNumber(rawLoc["columnNumber"]);
  const linePart = locLine !== undefined ? `:${locLine}` : "";
  const colPart = locCol !== undefined ? `:${locCol}` : "";
  return ` @ ${locUrl}${linePart}${colPart}`;
}

function formatConsoleLogEntry(entry: Schema.Json, index: number): string {
  const rec = isJsonObject(entry) ? entry : {};
  const location = formatConsoleLocation(rec["location"]);
  const kind = asJsonString(rec["type"]) ?? "log";
  const text = asJsonString(rec["text"]) ?? "";
  return `${index + 1}. [${kind}] ${text}${location}`;
}

function formatConsoleLogs(raw: string, verbose: boolean): string {
  const parsed = Schema.decodeOption(JsonFromString)(raw);
  if (Option.isNone(parsed) || !Array.isArray(parsed.value)) {
    return clipText(raw, verbose ? 120 : 40, verbose ? 16_000 : 4_000);
  }
  const logs = parsed.value;
  if (verbose) {
    return JSON.stringify(logs, null, 2);
  }

  const preview = logs.slice(0, 8).map(formatConsoleLogEntry);
  const remainder =
    logs.length > preview.length
      ? [`... truncated ${logs.length - preview.length} more log(s)`]
      : [];

  return [`Entries: ${logs.length}`, ...preview, ...remainder].join("\n");
}

function formatJSErrors(raw: string, verbose: boolean): string {
  const parsed = Schema.decodeOption(JsonFromString)(raw);
  if (Option.isNone(parsed) || !Array.isArray(parsed.value)) {
    return clipText(raw, verbose ? 120 : 40, verbose ? 16_000 : 4_000);
  }
  const errors = parsed.value;
  if (verbose) {
    return JSON.stringify(errors, null, 2);
  }

  const preview = errors.slice(0, 8).map((entry, index) => {
    const rec = isJsonObject(entry) ? entry : {};
    return `${index + 1}. ${asJsonString(rec["name"]) ?? "Error"}: ${asJsonString(rec["message"]) ?? ""}`;
  });
  const remainder =
    errors.length > preview.length
      ? [`... truncated ${errors.length - preview.length} more error(s)`]
      : [];

  return [`Entries: ${errors.length}`, ...preview, ...remainder].join("\n");
}

interface HarCollections {
  readonly entries: readonly Schema.Json[];
  readonly pages: readonly Schema.Json[];
}

function extractHarCollections(har: Schema.Json): HarCollections {
  const log = isJsonObject(har) && isJsonObject(har["log"]) ? har["log"] : undefined;
  const entries = log && Array.isArray(log["entries"]) ? log["entries"] : [];
  const pages = log && Array.isArray(log["pages"]) ? log["pages"] : [];
  return { entries, pages };
}

function formatHarStatus(rec: Schema.JsonObject, res: Schema.JsonObject | undefined): string {
  const statusNum = res ? asJsonNumber(res["status"]) : undefined;
  if (statusNum !== undefined) return String(statusNum);
  return asJsonString(rec["_failureText"]) ?? "failed";
}

function formatHarEntry(entry: Schema.Json): string {
  const rec = isJsonObject(entry) ? entry : {};
  const req = isJsonObject(rec["request"]) ? rec["request"] : undefined;
  const res = isJsonObject(rec["response"]) ? rec["response"] : undefined;
  const method = (req ? asJsonString(req["method"]) : undefined) ?? "GET";
  const url = (req ? asJsonString(req["url"]) : undefined) ?? "unknown";
  const status = formatHarStatus(rec, res);
  return `${method} ${status} ${url}`;
}

function formatHAR(raw: string, verbose: boolean): string {
  const parsed = Schema.decodeOption(JsonFromString)(raw);
  if (Option.isNone(parsed)) {
    return clipText(raw, verbose ? 120 : 40, verbose ? 16_000 : 4_000);
  }
  const har = parsed.value;
  if (verbose) {
    return JSON.stringify(har, null, 2);
  }

  const { entries, pages } = extractHarCollections(har);
  const preview = entries.slice(0, 8).map(formatHarEntry);
  const remainder =
    entries.length > preview.length
      ? [`... truncated ${entries.length - preview.length} more request(s)`]
      : [];

  return [
    `Pages: ${String(pages.length)}`,
    `Requests: ${String(entries.length)}`,
    ...whenItems(preview.length > 0, ["", ...preview]),
    ...remainder,
  ].join("\n");
}

function diagnosticTitle(name: string): Option.Option<string> {
  if (name.endsWith("hierarchy")) return Option.some("Hierarchy snapshot");
  if (name.endsWith("driver-logs")) return Option.some("Driver logs");
  if (name.endsWith("console-logs")) return Option.some("Console logs");
  if (name.endsWith("js-errors")) return Option.some("JavaScript errors");
  if (name.endsWith("network-har")) return Option.some("Network HAR");
  return Option.none();
}

function formatDiagnosticBody(attachment: Attachment, raw: string, verbose: boolean): string {
  if (attachment.name.endsWith("hierarchy")) return formatHierarchy(raw, verbose);
  if (attachment.name.endsWith("driver-logs")) {
    return clipText(raw, verbose ? 240 : 80, verbose ? 24_000 : 8_000);
  }
  if (attachment.name.endsWith("console-logs")) return formatConsoleLogs(raw, verbose);
  if (attachment.name.endsWith("js-errors")) return formatJSErrors(raw, verbose);
  if (attachment.name.endsWith("network-har")) return formatHAR(raw, verbose);
  return clipText(raw, verbose ? 120 : 40, verbose ? 16_000 : 4_000);
}

function buildDiagnosticSection(
  attachment: Attachment,
  verbose: boolean,
): Option.Option<DiagnosticSection> {
  return Option.gen(function* () {
    const title = yield* diagnosticTitle(attachment.name);
    const raw = yield* Option.filter(
      readAttachmentText(attachment.path),
      (text) => text.length > 0,
    );
    const body = yield* Option.filter(
      Option.some(formatDiagnosticBody(attachment, raw, verbose)),
      (text) => text.length > 0,
    );
    return { title, body, path: attachment.path };
  });
}

export function collectDiagnosticSections(
  attachments: Attachment[] | undefined,
  options?: DiagnosticSectionOptions,
): DiagnosticSection[] {
  const verbose = options?.verbose ?? false;
  const sections: DiagnosticSection[] = [];
  for (const attachment of attachments ?? []) {
    const section = buildDiagnosticSection(attachment, verbose);
    if (Option.isSome(section)) sections.push(section.value);
  }
  return sections;
}
