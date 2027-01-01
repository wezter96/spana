import { Result } from "effect";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export interface CodeLocation {
  file: string;
  line: number;
  column: number;
}

export interface ExtractedCodeFrame {
  location: CodeLocation;
  frame: string;
}

interface ParsedStackFrame {
  file: string;
  line: number;
  column: number;
}

const INTERNAL_FRAME_PATTERNS = [
  /node_modules\//,
  /^node:/,
  /^bun:/,
  /^internal\//,
  /\/packages\/spana\/(?:src|dist)\/(?!.*\.test\.[jt]sx?$)/,
  /\/spana(?:-test)?\/dist\//,
];

function normalizeStackFile(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("file://")) {
    try {
      return fileURLToPath(trimmed) || trimmed.replace(/^file:\/\//, "");
    } catch {
      return trimmed.replace(/^file:\/\//, "");
    }
  }
  return trimmed;
}

function matchStackLine(rawLine: string): readonly [string, string, string] | undefined {
  const line = rawLine.trim();
  if (!line.startsWith("at ")) return undefined;
  // Matches both "at fn (/path/file.ts:12:5)" and "at /path/file.ts:12:5"
  const match = line.match(/\((.+):(\d+):(\d+)\)$/) ?? line.match(/^at\s+(.+):(\d+):(\d+)$/);
  if (!match) return undefined;
  const [, rawFile, rawLineNum, rawColNum] = match;
  return rawFile && rawLineNum && rawColNum ? [rawFile, rawLineNum, rawColNum] : undefined;
}

function parseStackLine(rawLine: string): ParsedStackFrame | undefined {
  const parts = matchStackLine(rawLine);
  if (!parts) return undefined;
  const [rawFile, rawLineNum, rawColNum] = parts;
  const file = normalizeStackFile(rawFile);
  const lineNum = Number.parseInt(rawLineNum, 10);
  const colNum = Number.parseInt(rawColNum, 10);
  if (!file || !Number.isFinite(lineNum) || lineNum < 1) return undefined;
  return {
    file,
    line: lineNum,
    column: Number.isFinite(colNum) && colNum > 0 ? colNum : 1,
  };
}

function parseStackFrames(stack: string): ParsedStackFrame[] {
  const frames: ParsedStackFrame[] = [];
  for (const rawLine of stack.split("\n")) {
    const parsed = parseStackLine(rawLine);
    if (parsed) frames.push(parsed);
  }
  return frames;
}

function isInternalFrame(file: string): boolean {
  const normalized = file.replaceAll("\\", "/");
  return INTERNAL_FRAME_PATTERNS.some((re) => re.test(normalized));
}

function matchesPreferredFile(file: string, preferredFile: string): boolean {
  if (file === preferredFile) return true;
  const normalizedFile = file.replaceAll("\\", "/");
  const normalizedPreferred = preferredFile.replaceAll("\\", "/");
  return (
    normalizedFile === normalizedPreferred || normalizedFile.endsWith(`/${normalizedPreferred}`)
  );
}

function pickRelevantFrame(
  frames: readonly ParsedStackFrame[],
  preferredFile?: string,
): ParsedStackFrame | undefined {
  const normalizedPreferred = preferredFile ? normalizeStackFile(preferredFile) : undefined;
  // 1. Prefer exact match to the failing flow file
  const exact = normalizedPreferred
    ? frames.find((f) => matchesPreferredFile(f.file, normalizedPreferred) && existsSync(f.file))
    : undefined;
  if (exact) return exact;

  // 2. Next prefer any .flow.ts / .flow.js frame that exists on disk
  const flowFrame = frames.find((f) => /\.flow\.[cm]?[jt]sx?$/.test(f.file) && existsSync(f.file));
  if (flowFrame) return flowFrame;

  // 3. Otherwise pick the first non-internal frame that exists on disk
  return frames.find((f) => !isInternalFrame(f.file) && existsSync(f.file));
}

export function formatCodeFrame(
  source: string,
  line: number,
  column: number,
  contextLines = 3,
): string {
  const lines = source.split(/\r?\n/);
  if (!Number.isInteger(line) || !Number.isInteger(contextLines) || contextLines < 0) return "";
  if (line < 1 || line > lines.length) return "";
  const startLine = Math.max(1, line - contextLines);
  const endLine = Math.min(lines.length, line + contextLines);
  const gutterWidth = String(endLine).length;
  const out: string[] = [];

  for (let current = startLine; current <= endLine; current++) {
    const marker = current === line ? ">" : " ";
    const num = String(current).padStart(gutterWidth, " ");
    const content = lines[current - 1] ?? "";
    out.push(`${marker} ${num} | ${content}`);
    if (current === line) {
      const caretOffset = Math.max(0, Math.min(column - 1, content.length));
      out.push(`  ${" ".repeat(gutterWidth)} | ${" ".repeat(caretOffset)}^`);
    }
  }
  return out.join("\n");
}

/**
 * Extract the most relevant user-code location and annotated source snippet
 * from an Error stack trace (Playwright-style code frame for failure triage).
 */
export function extractCodeFrame(
  stack: string | undefined,
  preferredFile?: string,
  contextLines = 3,
): ExtractedCodeFrame | undefined {
  const chosen = stack ? pickRelevantFrame(parseStackFrames(stack), preferredFile) : undefined;
  if (!chosen) return undefined;

  const source = Result.getOrUndefined(Result.try(() => readFileSync(chosen.file, "utf8")));
  const frame =
    source === undefined ? "" : formatCodeFrame(source, chosen.line, chosen.column, contextLines);
  return frame
    ? {
        location: { file: chosen.file, line: chosen.line, column: chosen.column },
        frame,
      }
    : undefined;
}
