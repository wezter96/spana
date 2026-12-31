import { ifDefined } from "../core/compact.js";
import { execFile, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAttributes } from "../drivers/common/xml-tokenizer.js";
import { summarizeFrames } from "./perfetto.js";
import type { CpuHotspot, FrameMetrics, Profiler, ProfileReport } from "./types.js";

const TEMPLATES = ["Time Profiler", "Animation Hitches", "Allocations"] as const;
export type InstrumentsTemplate = (typeof TEMPLATES)[number];

/** Table each template's summary is read from. Allocations has none we summarize. */
const EXPORT_SCHEMAS: Record<InstrumentsTemplate, readonly string[]> = {
  "Time Profiler": ["time-profile"],
  // Xcode's Hitches.instrdst defines `hitches-summary` and `hitches-lifetime-interval`;
  // CoreAnimation.instrdst defines `coreanimation-lifetime-interval`.
  "Animation Hitches": [
    "hitches-summary",
    "hitches-lifetime-interval",
    "coreanimation-lifetime-interval",
  ],
  Allocations: [],
};

function safeArg(name: string, value: string): string {
  // argv is never shell-parsed, but a leading "-" would still be read as an xctrace flag.
  if (!value || value.startsWith("-"))
    throw new Error(`Invalid xctrace ${name}: ${JSON.stringify(value)}`);
  return value;
}

export interface XctraceRecordOptions {
  template: InstrumentsTemplate;
  /** Simulator or device UDID. */
  udid: string;
  /** Process name or pid to attach to. */
  attach: string;
  outputPath: string;
  /** Stop on its own after this many ms. */
  timeLimitMs?: number;
}

/** `xcrun` argv for `xctrace record`. */
export function buildXctraceRecordArgs(options: XctraceRecordOptions): string[] {
  if (!TEMPLATES.includes(options.template)) {
    throw new Error(`Unsupported Instruments template: ${JSON.stringify(options.template)}`);
  }
  const args = [
    "xctrace",
    "record",
    "--template",
    options.template,
    "--device",
    safeArg("device", options.udid),
    "--attach",
    safeArg("attach target", options.attach),
    "--output",
    safeArg("output", options.outputPath),
    "--no-prompt",
  ];
  if (options.timeLimitMs !== undefined) {
    if (!Number.isFinite(options.timeLimitMs) || options.timeLimitMs <= 0) {
      throw new Error(
        `Invalid xctrace time limit (timeLimitMs): ${JSON.stringify(options.timeLimitMs)}`,
      );
    }
    args.push("--time-limit", `${Math.ceil(options.timeLimitMs)}ms`);
  }
  return args;
}

/** `xcrun` argv for exporting one table of a recorded trace as XML. */
export function buildXctraceExportArgs(tracePath: string, schema: string): string[] {
  if (!/^[\w-]+$/.test(schema))
    throw new Error(`Invalid xctrace schema: ${JSON.stringify(schema)}`);
  return [
    "xctrace",
    "export",
    "--input",
    safeArg("input", tracePath),
    "--xpath",
    `/trace-toc/run[@number="1"]/data/table[@schema="${schema}"]`,
  ];
}

interface XmlValue {
  tag: string;
  name?: string;
  text: string;
  /** For a `backtrace`: its first (innermost) frame's name. */
  leaf?: string;
}

interface OpenElement extends XmlValue {
  id?: string;
}

const TOKEN_RE = /<(\/?)([\w:-]+)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>|([^<]+)/g;
const BACKTRACE_TAGS = new Set(["backtrace", "tagged-backtrace", "kperf-bt"]);

/**
 * Rows of an `xctrace export` document, keyed by table schema. xctrace writes each repeated
 * value once with `id="n"` and then as `<tag ref="n"/>`; refs are resolved here.
 */
function readXctraceRows(xml: string): Map<string, XmlValue[][]> {
  const byId = new Map<string, XmlValue>();
  const tables = new Map<string, XmlValue[][]>();
  const stack: OpenElement[] = [];
  let schema = "";
  let row: XmlValue[] | undefined;
  let rowDepth = -1;
  const finish = (el: OpenElement) => {
    const value: XmlValue = {
      tag: el.tag,
      ...ifDefined(el.name, (defined) => ({ name: defined })),
      text: el.text.trim(),
      ...ifDefined(el.leaf, (defined) => ({ leaf: defined })),
    };
    if (el.id) byId.set(el.id, value);
    const parent = stack.at(-1);
    if (
      parent &&
      BACKTRACE_TAGS.has(parent.tag) &&
      value.tag === "frame" &&
      parent.leaf === undefined
    ) {
      parent.leaf = value.name ?? "";
    }
    if (row && stack.length === rowDepth + 1) row.push(value);
  };
  for (const m of xml.matchAll(TOKEN_RE)) {
    const [, closing, tag = "", rawAttrs = "", selfClosing, text] = m;
    if (text !== undefined) {
      const top = stack.at(-1);
      if (top) top.text += text;
      continue;
    }
    if (closing) {
      const el = stack.pop();
      if (!el) continue;
      if (el.tag === "row" && row && stack.length === rowDepth) {
        const rows = tables.get(schema) ?? [];
        rows.push(row);
        tables.set(schema, rows);
        row = undefined;
        rowDepth = -1;
        continue;
      }
      finish(el);
      continue;
    }
    const attrs = parseAttributes(rawAttrs);
    if (tag === "schema") schema = attrs["name"] ?? "";
    else if (tag === "table" && attrs["schema"]) schema = attrs["schema"];
    if (tag === "row") {
      row = [];
      rowDepth = stack.length;
    }
    const ref = attrs["ref"] === undefined ? undefined : byId.get(attrs["ref"]);
    const el: OpenElement = {
      tag,
      ...ifDefined(attrs["id"], (defined) => ({ id: defined })),
      ...ifDefined(attrs["name"] ?? ref?.name, (defined) => ({ name: defined })),
      text: ref?.text ?? "",
      ...ifDefined(ref?.leaf, (defined) => ({ leaf: defined })),
    };
    if (selfClosing) finish(el);
    else stack.push(el);
  }
  return tables;
}

const nsToMs = (text: string | undefined) => (text ? Number(text) / 1e6 : Number.NaN);
const valueOf = (row: XmlValue[], tag: string) => row.find((v) => v.tag === tag);

function timeProfile(rows: XmlValue[][]) {
  const hot = new Map<string, CpuHotspot>();
  let totalMs = 0;
  for (const row of rows) {
    // Time Profiler samples every 1 ms unless the row says otherwise.
    const weight = nsToMs(valueOf(row, "weight")?.text);
    const ms = Number.isFinite(weight) && weight >= 0 ? weight : 1;
    const bt = row.find((v) => BACKTRACE_TAGS.has(v.tag));
    const leaf = bt?.leaf || "(unknown)";
    totalMs += ms;
    const spot = hot.get(leaf) ?? {
      functionName: leaf,
      selfTimeMs: 0,
      hitCount: 0,
    };
    spot.selfTimeMs += ms;
    spot.hitCount++;
    hot.set(leaf, spot);
  }
  const topFunctions = [...hot.values()]
    .toSorted((a, b) => b.selfTimeMs - a.selfTimeMs)
    .slice(0, 10);
  for (const spot of topFunctions) spot.selfTimeMs = Math.round(spot.selfTimeMs * 100) / 100;
  return { totalCpuMs: Math.round(totalMs * 100) / 100, topFunctions };
}

function hitchFrames(
  xml: string,
  hitches: XmlValue[][],
  frames: XmlValue[][],
): FrameMetrics | undefined {
  const durationMs = (row: XmlValue[]) => nsToMs(valueOf(row, "duration")?.text);
  const positiveDuration = (row: XmlValue[]) => {
    const duration = durationMs(row);
    return Number.isFinite(duration) && duration > 0;
  };
  const validFrame = (row: XmlValue[]) => {
    const start = nsToMs(valueOf(row, "start-time")?.text);
    const duration = durationMs(row);
    return Number.isFinite(start) && Number.isFinite(duration) && duration > 0;
  };
  const validFrames = frames.filter(validFrame);
  const frameDurations = validFrames.map(durationMs);
  const frameSamples = validFrames.flatMap((row) => {
    const start = nsToMs(valueOf(row, "start-time")?.text);
    const duration = durationMs(row);
    const end = start + duration;
    return Number.isFinite(start) && Number.isFinite(end) ? [{ start, end }] : [];
  });
  let minStart = Number.POSITIVE_INFINITY;
  let maxEnd = 0;
  for (const sample of frameSamples) {
    minStart = Math.min(minStart, sample.start);
    maxEnd = Math.max(maxEnd, sample.end);
  }
  const span = frameSamples.length > 1 ? maxEnd - minStart : 0;
  const countableHitches = hitches.filter((row) => {
    const duration = durationMs(row);
    return !Number.isFinite(duration) || duration > 0;
  });
  const durations =
    frameDurations.length > 0 ? frameDurations : hitches.filter(positiveDuration).map(durationMs);
  if (durations.length === 0) return undefined;
  const metrics = summarizeFrames(durations, span);
  if (frameDurations.length > 0) {
    metrics.janky = Math.min(countableHitches.length, metrics.total);
    metrics.jankPercent = Math.round((metrics.janky / metrics.total) * 10_000) / 100;
  }
  const ratio = /<hitch-time-ratio\b[^>]*>([\d.]+)</.exec(xml)?.[1];
  if (ratio !== undefined) {
    const value = Number(ratio);
    if (Number.isFinite(value) && value >= 0) metrics.hitchTimeRatio = value;
  }
  return metrics;
}

const isFrameSchema = (s: string) => s.includes("frame") || s.includes("lifetime-interval");

/** Summarize `xctrace export` XML (Time Profiler and/or Animation Hitches tables). */
export function parseXctraceExportXml(
  xml: string,
): Pick<ProfileReport, "frames" | "cpu" | "warnings"> {
  const tables = readXctraceRows(xml);
  const rowsOf = (match: (schema: string) => boolean) =>
    [...tables].filter(([s]) => match(s)).flatMap(([, rows]) => rows);
  const samples = rowsOf((s) => s === "time-profile" || s === "time-sample");
  const hitches = rowsOf((s) => s.includes("hitch") && !isFrameSchema(s));
  const frames = rowsOf(isFrameSchema);
  const out: Pick<ProfileReport, "frames" | "cpu" | "warnings"> = {};
  if (samples.length > 0) out.cpu = timeProfile(samples);
  if (hitches.length > 0 || frames.length > 0) {
    const frameMetrics = hitchFrames(xml, hitches, frames);
    if (frameMetrics) out.frames = frameMetrics;
  }
  if (!out.cpu && !out.frames)
    out.warnings = ["xctrace export held no Time Profiler or hitch rows"];
  return out;
}

interface ChildLike {
  kill(signal: NodeJS.Signals): boolean;
  once(event: "exit", listener: () => void): unknown;
  stdout?: {
    on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  } | null;
}

export interface IosProfilerOptions {
  udid: string;
  attach: string;
  template?: InstrumentsTemplate;
  outputPath?: string;
  /** Run `xcrun` and return stdout. */
  exec?: (args: readonly string[]) => Promise<string>;
  /** Start the long-running `xcrun xctrace record`. */
  spawn?: (args: readonly string[]) => ChildLike;
}

const defaultExec = (args: readonly string[]) =>
  new Promise<string>((resolve, reject) => {
    execFile("xcrun", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }, (error, stdout) =>
      error ? reject(error) : resolve(stdout),
    );
  });

/** Instruments profiler: records with `xctrace` from `start()` to `stop()`, then exports a summary. */
export function createIosProfiler(options: IosProfilerOptions): Profiler {
  const template = options.template ?? "Time Profiler";
  const exec = options.exec ?? defaultExec;
  const spawnRecord =
    options.spawn ?? ((args) => spawn("xcrun", args, { stdio: ["ignore", "pipe", "inherit"] }));
  let child: ChildLike | undefined;
  let starting = false;
  let exited: Promise<void> = Promise.resolve();
  let tracePath = "";
  let startedAtMs = 0;
  return {
    async start() {
      if (child || starting) throw new Error("Instruments profiler is already running");
      starting = true;
      try {
        startedAtMs = Date.now();
        tracePath = options.outputPath ?? join(tmpdir(), `spana-${startedAtMs}.trace`);
        const c = spawnRecord(
          buildXctraceRecordArgs({
            template,
            udid: options.udid,
            attach: options.attach,
            outputPath: tracePath,
          }),
        );
        exited = new Promise((resolve) => c.once("exit", resolve));
        child = c;
        // Wait until xctrace says it is recording, so the first actions are captured (at most 15 s).
        await Promise.race([
          new Promise<void>((resolve) => {
            c.stdout?.on("data", (chunk) => {
              if (/Starting recording|Ctrl-C to stop/i.test(String(chunk))) resolve();
            });
          }),
          exited,
          new Promise((r) => setTimeout(r, 15_000)),
        ]);
      } finally {
        starting = false;
      }
    },
    async stop(): Promise<ProfileReport> {
      if (!child) throw new Error("Instruments profiler was not started");
      // xctrace finalizes the trace on SIGINT, like Ctrl-C.
      child.kill("SIGINT");
      child = undefined;
      await exited;
      const durationMs = Date.now() - startedAtMs;
      const failed: string[] = [];
      const schemas = EXPORT_SCHEMAS[template];
      let targetSchemas: readonly string[] = schemas;
      if (schemas.length > 1) {
        // Check the trace TOC so we only export schemas present in this Xcode version's trace.
        const toc = await exec(["xctrace", "export", "--input", tracePath, "--toc"]).catch(
          () => "",
        );
        if (toc) {
          const present = schemas.filter((s) => toc.includes(`schema="${s}"`));
          if (present.length > 0) targetSchemas = present;
        }
      }
      const xml = await Promise.all(
        targetSchemas.map((s) =>
          exec(buildXctraceExportArgs(tracePath, s)).catch((error: unknown) => {
            failed.push(`xctrace export of ${s} failed: ${String(error)}`);
            return "";
          }),
        ),
      );
      const summary = parseXctraceExportXml(xml.join("\n"));
      const warnings = [...failed, ...(summary.warnings ?? [])];
      return {
        source: "instruments",
        platform: "ios",
        startedAtMs,
        durationMs,
        rawTracePath: tracePath,
        ...summary,
        ...ifDefined(warnings.length > 0 ? warnings : undefined, (defined) => ({
          warnings: defined,
        })),
      };
    },
  };
}
