import { whenItems } from "../core/compact.js";
import { readFileSync } from "node:fs";
import { asOptBoolean, asOptNumber, asOptString, isRecord } from "../core/type-guards.js";
import type { Attachment } from "./types.js";

export interface DiagnosticSection {
  title: string;
  body: string;
  path: string;
}

export interface DiagnosticSectionOptions {
  verbose?: boolean;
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
  return value.length <= max ? value : `${value.slice(0, max - 1)}...`;
}

function readAttachmentText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function describeElement(element: Record<string, unknown>): string {
  const identity: string[] = [];
  const id = asOptString(element["id"]);
  const text = asOptString(element["text"]);
  const label = asOptString(element["accessibilityLabel"]);
  const resourceId = asOptString(element["resourceId"]);
  const elementType = asOptString(element["elementType"]);
  if (id) identity.push(`testID="${shorten(id)}"`);
  if (text) identity.push(`text="${shorten(text)}"`);
  if (label) {
    identity.push(`label="${shorten(label)}"`);
  }
  if (resourceId) identity.push(`resourceId="${shorten(resourceId)}"`);
  if (elementType) identity.push(`type="${shorten(elementType)}"`);
  if (identity.length === 0) identity.push("element");

  const state: string[] = [];
  if (asOptBoolean(element["visible"]) === false) state.push("hidden");
  if (asOptBoolean(element["enabled"]) === false) state.push("disabled");
  if (asOptBoolean(element["clickable"])) state.push("clickable");
  if (asOptBoolean(element["focused"])) state.push("focused");
  const bounds = isRecord(element["bounds"]) ? element["bounds"] : {};
  const bx = asOptNumber(bounds["x"]) ?? 0;
  const by = asOptNumber(bounds["y"]) ?? 0;
  const bw = asOptNumber(bounds["width"]) ?? 0;
  const bh = asOptNumber(bounds["height"]) ?? 0;
  state.push(`bounds=${Math.round(bx)},${Math.round(by)} ${Math.round(bw)}x${Math.round(bh)}`);

  return `${identity.join(" ")} [${state.join(", ")}]`;
}

function summarizeHierarchy(root: Record<string, unknown>): string {
  const lines: string[] = [];
  const limit = 24;
  let visited = 0;

  const walk = (element: Record<string, unknown>, depth: number) => {
    visited += 1;
    if (lines.length < limit) {
      lines.push(`${"  ".repeat(Math.min(depth, 6))}- ${describeElement(element)}`);
    }
    const children = element["children"];
    if (Array.isArray(children)) {
      for (const child of children) {
        if (isRecord(child)) walk(child, depth + 1);
      }
    }
  };

  walk(root, 0);

  if (visited > limit) {
    lines.push(`... truncated ${visited - limit} more element(s)`);
  }

  return lines.join("\n");
}

function formatHierarchy(raw: string, verbose: boolean): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return verbose
          ? JSON.stringify(parsed, null, 2)
          : clipText(JSON.stringify(parsed, null, 2), 60, 6000);
      }
      if (verbose) return JSON.stringify(parsed, null, 2);
      if (isRecord(parsed)) return summarizeHierarchy(parsed);
    } catch {
      // Fall back to the raw text below when the snapshot is not valid JSON.
    }
  }

  return clipText(raw, verbose ? 240 : 60, verbose ? 24_000 : 6_000);
}

function formatConsoleLogs(raw: string, verbose: boolean): string {
  try {
    const parsedLogs: unknown = JSON.parse(raw);
    if (!Array.isArray(parsedLogs)) {
      return clipText(raw, verbose ? 120 : 40, verbose ? 16_000 : 4_000);
    }
    const logs = parsedLogs;
    if (verbose) {
      return JSON.stringify(logs, null, 2);
    }

    const preview = logs.slice(0, 8).map((entry, index) => {
      const rec = isRecord(entry) ? entry : {};
      const loc = isRecord(rec["location"]) ? rec["location"] : undefined;
      const locUrl = loc ? asOptString(loc["url"]) : undefined;
      const locLine = loc ? asOptNumber(loc["lineNumber"]) : undefined;
      const locCol = loc ? asOptNumber(loc["columnNumber"]) : undefined;
      const location = locUrl
        ? ` @ ${locUrl}${locLine !== undefined ? `:${locLine}` : ""}${locCol !== undefined ? `:${locCol}` : ""}`
        : "";
      return `${index + 1}. [${asOptString(rec["type"]) ?? "log"}] ${asOptString(rec["text"]) ?? ""}${location}`;
    });

    const remainder =
      logs.length > preview.length
        ? [`... truncated ${logs.length - preview.length} more log(s)`]
        : [];

    return [`Entries: ${logs.length}`, ...preview, ...remainder].join("\n");
  } catch {
    return clipText(raw, verbose ? 120 : 40, verbose ? 16_000 : 4_000);
  }
}

function formatJSErrors(raw: string, verbose: boolean): string {
  try {
    const parsedErrors: unknown = JSON.parse(raw);
    if (!Array.isArray(parsedErrors)) {
      return clipText(raw, verbose ? 120 : 40, verbose ? 16_000 : 4_000);
    }
    const errors = parsedErrors;
    if (verbose) {
      return JSON.stringify(errors, null, 2);
    }

    const preview = errors.slice(0, 8).map((entry, index) => {
      const rec = isRecord(entry) ? entry : {};
      return `${index + 1}. ${asOptString(rec["name"]) ?? "Error"}: ${asOptString(rec["message"]) ?? ""}`;
    });
    const remainder =
      errors.length > preview.length
        ? [`... truncated ${errors.length - preview.length} more error(s)`]
        : [];

    return [`Entries: ${errors.length}`, ...preview, ...remainder].join("\n");
  } catch {
    return clipText(raw, verbose ? 120 : 40, verbose ? 16_000 : 4_000);
  }
}

function formatHAR(raw: string, verbose: boolean): string {
  try {
    const har: unknown = JSON.parse(raw);

    if (verbose) {
      return JSON.stringify(har, null, 2);
    }

    const log = isRecord(har) && isRecord(har["log"]) ? har["log"] : undefined;
    const entries = log && Array.isArray(log["entries"]) ? log["entries"] : [];
    const pages = log && Array.isArray(log["pages"]) ? log["pages"] : [];
    const preview = entries.slice(0, 8).map((entry) => {
      const rec = isRecord(entry) ? entry : {};
      const req = isRecord(rec["request"]) ? rec["request"] : undefined;
      const res = isRecord(rec["response"]) ? rec["response"] : undefined;
      const method = (req ? asOptString(req["method"]) : undefined) ?? "GET";
      const url = (req ? asOptString(req["url"]) : undefined) ?? "unknown";
      const statusNum = res ? asOptNumber(res["status"]) : undefined;
      const status =
        statusNum !== undefined
          ? String(statusNum)
          : (asOptString(rec["_failureText"]) ?? "failed");
      return `${method} ${status} ${url}`;
    });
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
  } catch {
    return clipText(raw, verbose ? 120 : 40, verbose ? 16_000 : 4_000);
  }
}

function diagnosticTitle(name: string): string | null {
  if (name.endsWith("hierarchy")) return "Hierarchy snapshot";
  if (name.endsWith("driver-logs")) return "Driver logs";
  if (name.endsWith("console-logs")) return "Console logs";
  if (name.endsWith("js-errors")) return "JavaScript errors";
  if (name.endsWith("network-har")) return "Network HAR";
  return null;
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

export function collectDiagnosticSections(
  attachments: Attachment[] | undefined,
  options?: DiagnosticSectionOptions,
): DiagnosticSection[] {
  const verbose = options?.verbose ?? false;

  return (attachments ?? [])
    .map((attachment) => {
      const title = diagnosticTitle(attachment.name);
      if (!title) return null;

      const raw = readAttachmentText(attachment.path);
      if (!raw) return null;

      const body = formatDiagnosticBody(attachment, raw, verbose);
      if (!body) return null;

      return { title, body, path: attachment.path };
    })
    .filter((section): section is DiagnosticSection => section !== null);
}
