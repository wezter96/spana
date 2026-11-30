/**
 * Engine-safety tagging (experimental, `spana engines verify` / `spana engines run`).
 *
 * A flow may run on Lightpanda (no layout, no rendering) only when
 *  1. no hard rule fires: the flow's own source or any step it ran uses screenshots, visual
 *     checks, layout / bounding boxes, coordinate taps or gestures, canvas / WebGL, video;
 *  2. `spana engines verify` ran it N times on Chrome and N times on Lightpanda and every run
 *     agreed: same outcome and the same sequence of step results (command + status);
 *  3. the hash of the flow file + its local imports (+ the app build id) still matches.
 * Anything else runs on Chrome. A changed hash falls back to Chrome until re-verified.
 *
 * Where a learned model could replace the rules later: `features()` below is the feature
 * vector (API calls used, selector kinds, step commands, past disagreements, helper files).
 * A classifier trained on verify outcomes across suites could predict "safe" for unverified
 * flows (shadow-verify them in the background) and rank which flows to re-verify first after
 * a change. The hard rules stay as a veto either way.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { collectTransitiveImports } from "./filters.js";

export const DEFAULT_ENGINE_MAP_FILE = ".spana/engine-map.json";

export type EngineName = "cdp" | "lightpanda";

export interface RunOutcome {
  status: "passed" | "failed" | "skipped" | "missing";
  /** `command:status` per step, in order. */
  steps: string[];
  durationMs: number;
  error?: string;
}

export interface FlowVerdict {
  verdict: "lightpanda-safe" | "chrome-only";
  reasons: string[];
  runs: Record<EngineName, RunOutcome[]>;
  /** Median durations (ms) per engine over the verify runs. */
  medianMs: Partial<Record<EngineName, number>>;
  features: FlowFeatures;
  verifiedAt: string;
}

export interface EngineMapFile {
  hash: string;
  /** Local files the hash covers (flow file first). */
  files: string[];
  flows: Record<string, FlowVerdict>;
}

export interface EngineMap {
  version: 1;
  appBuildId?: string;
  lightpandaVersion?: string;
  runsPerEngine: number;
  files: Record<string, EngineMapFile>;
}

/** Hard rules: patterns in a flow's own source that veto Lightpanda. */
export const STATIC_UNSAFE_RULES: Array<{ id: string; re: RegExp }> = [
  {
    id: "screenshot",
    re: /\b(takeScreenshot|screenshot\s*\(|toMatchScreenshot|toHaveScreenshot|compareScreenshot|captureScreenshot)/,
  },
  {
    id: "visual",
    re: /\b(visualRegression|toMatchSnapshot\s*\(\s*\{[^}]*image|matchImage|pixelmatch|toMatchBaseline)/,
  },
  {
    id: "layout",
    re: /\b(getBoundingClientRect|boundingBox|elementFromPoint|elementsFromPoint|getClientRects|offset(Width|Height|Top|Left)|client(Width|Height)|scroll(Width|Height)|IntersectionObserver|ResizeObserver|toBeInViewport|toHaveCSS|getComputedStyle|matchMedia)\b/,
  },
  {
    id: "coordinate-tap",
    re: /\b(tapXY|tapAt|tapPoint|tapCoordinates|doubleTapAt|longPressAt|mouse\.(click|move|down|up|wheel)|Input\.dispatch(Mouse|Touch)Event|swipe|pinch|dragTo|dragAndDrop|scrollTo\s*\(\s*\{?\s*x)\b|tap\s*\(\s*\{\s*x\s*:/,
  },
  {
    id: "canvas-webgl",
    re: /\b(canvas|getContext\s*\(|webgl|WebGL|webgpu|OffscreenCanvas|toDataURL)\b/,
  },
  { id: "video", re: /\b(recordVideo|startRecording|video\s*:\s*["']on)/ },
  { id: "a11y-contrast", re: /\b(color-contrast|checkContrast|toHaveContrast)\b/ },
];

/** Step commands (from the JSON reporter) that veto Lightpanda when a run executed them. */
export const DYNAMIC_UNSAFE_STEP =
  /^(takeScreenshot|screenshot|toMatchScreenshot|toHaveScreenshot|compareScreenshot|visual|tapXY|tapAt|tapPoint|swipe|pinch|drag|scrollTo|mouse\.|boundingBox|getBoundingBox)/i;

export interface FlowFeatures {
  staticRules: string[];
  helperRules: string[];
  stepCommands: string[];
  selectorKinds: string[];
  helperFiles: number;
}

export function hashFlowFile(
  flowAbs: string,
  cwd: string,
  appBuildId?: string,
): { hash: string; files: string[] } {
  const files = [...collectTransitiveImports(flowAbs, cwd, 8, new Map())].toSorted((a, b) => {
    const flowRel = relative(cwd, flowAbs).replaceAll("\\", "/");
    if (a === flowRel) return -1;
    if (b === flowRel) return 1;
    return a.localeCompare(b);
  });
  const h = createHash("sha256");
  for (const rel of files) {
    const abs = resolve(cwd, rel);
    h.update(rel).update("\0");
    try {
      h.update(readFileSync(abs));
    } catch {
      h.update("<missing>");
    }
    h.update("\0");
  }
  h.update(`app:${appBuildId ?? ""}`);
  return { hash: h.digest("hex").slice(0, 24), files };
}

/** The source text of one flow: from its `flow("<name>"` call up to the next `flow(` call. */
export function flowSourceSegment(source: string, flowName: string): string {
  // Flow names may carry a describe prefix ("group > name"): match the last part.
  const leaf = flowName.split(" > ").at(-1) ?? flowName;
  const quoted = [`"${leaf}"`, `'${leaf}'`, `\`${leaf}\``];
  let start = -1;
  for (const q of quoted) {
    start = source.indexOf(q);
    if (start >= 0) break;
  }
  if (start < 0) return source;
  const rest = source.slice(start + leaf.length + 2);
  const next = rest.search(/\b(flow|test|it)(\.\w+)?\s*\(\s*["'`]/);
  return source.slice(start, start + leaf.length + 2 + (next < 0 ? rest.length : next));
}

export function staticRuleHits(text: string): string[] {
  return STATIC_UNSAFE_RULES.filter((r) => r.re.test(text)).map((r) => r.id);
}

function selectorKinds(text: string): string[] {
  const kinds = new Set<string>();
  if (/testID\s*:|data-testid|getByTestId/.test(text)) kinds.add("testId");
  if (/\btext\s*:|getByText/.test(text)) kinds.add("text");
  if (/\brole\s*:|getByRole/.test(text)) kinds.add("role");
  if (/\bcss\s*:|querySelector/.test(text)) kinds.add("css");
  if (/\bevaluate\s*\(/.test(text)) kinds.add("evaluate");
  return [...kinds].toSorted();
}

export function features(
  flowSegment: string,
  helperText: string,
  helperFiles: number,
  steps: string[],
): FlowFeatures {
  return {
    staticRules: staticRuleHits(flowSegment),
    helperRules: staticRuleHits(helperText),
    stepCommands: [...new Set(steps.map((s) => s.replace(/[(:].*$/, "")))].toSorted(),
    selectorKinds: selectorKinds(flowSegment),
    helperFiles,
  };
}

/** Steps reduced to `command:status`, with run-specific values (ids, numbers, temp paths) masked. */
export function normalizeSteps(steps: Array<{ command?: string; status?: string }> = []): string[] {
  return steps.map((s) => {
    const cmd = (s.command ?? "?")
      .replaceAll(/\/tmp\/[^\s)"']+/g, "<tmp>")
      .replaceAll(/\b[0-9a-f]{8,}\b/gi, "<id>")
      // cuid / nanoid style ids: long alphanumeric tokens with at least one digit
      .replaceAll(/\b(?=[a-z0-9_-]*\d)[a-z0-9_-]{12,}\b/gi, "<id>")
      .replaceAll(/\d+/g, "<n>")
      .slice(0, 120);
    return `${cmd}:${s.status ?? "?"}`;
  });
}

function median(xs: number[]): number | undefined {
  if (xs.length === 0) return undefined;
  const s = xs.toSorted((a, b) => a - b);
  return s[Math.floor((s.length - 1) / 2)];
}

export function decideVerdict(
  runs: Record<EngineName, RunOutcome[]>,
  feats: FlowFeatures,
  runsPerEngine: number,
): { verdict: FlowVerdict["verdict"]; reasons: string[] } {
  const reasons: string[] = [];
  for (const id of feats.staticRules) reasons.push(`static:${id}`);
  const unsafeSteps = new Set<string>();
  for (const r of [...runs.cdp, ...runs.lightpanda]) {
    for (const s of r.steps)
      if (DYNAMIC_UNSAFE_STEP.test(s)) unsafeSteps.add(s.replace(/[(:].*$/, ""));
  }
  for (const s of unsafeSteps) reasons.push(`step:${s}`);
  if (runs.cdp.length < runsPerEngine || runs.lightpanda.length < runsPerEngine) {
    reasons.push("incomplete-runs");
  }
  const all = [...runs.cdp, ...runs.lightpanda];
  const ref = runs.cdp[0];
  if (ref && ref.status !== "passed") reasons.push(`chrome-${ref.status}`);
  if (ref) {
    for (const r of all) {
      if (r.status !== ref.status) {
        reasons.push(`outcome-differs:${r.status}`);
        break;
      }
    }
    for (const r of all) {
      if (r.steps.join("\n") !== ref.steps.join("\n")) {
        let i = 0;
        while (i < Math.max(r.steps.length, ref.steps.length) && r.steps[i] === ref.steps[i]) i++;
        reasons.push(`steps-differ@${i}:${r.steps[i] ?? "<end>"} vs ${ref.steps[i] ?? "<end>"}`);
        break;
      }
    }
  }
  return { verdict: reasons.length === 0 ? "lightpanda-safe" : "chrome-only", reasons };
}

export function buildVerdict(
  runs: Record<EngineName, RunOutcome[]>,
  feats: FlowFeatures,
  runsPerEngine: number,
): FlowVerdict {
  const { verdict, reasons } = decideVerdict(runs, feats, runsPerEngine);
  return {
    verdict,
    reasons,
    runs,
    medianMs: {
      cdp: median(runs.cdp.map((r) => r.durationMs)),
      lightpanda: median(runs.lightpanda.map((r) => r.durationMs)),
    },
    features: feats,
    verifiedAt: new Date().toISOString(),
  };
}

export function readEngineMap(path: string): EngineMap | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as EngineMap;
    return parsed.version === 1 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function writeEngineMap(path: string, map: EngineMap): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(map, null, 2)}\n`);
}

/**
 * Names of flows that may run on Lightpanda now: verdict safe AND the flow file's current hash
 * (file + helpers + app build id) equals the verified one.
 */
export function lightpandaSafeFlows(
  map: EngineMap,
  cwd: string,
  appBuildId?: string,
): { safe: string[]; stale: string[] } {
  const safe: string[] = [];
  const stale: string[] = [];
  if ((map.appBuildId ?? "") !== (appBuildId ?? "")) {
    return { safe, stale: Object.keys(map.files) };
  }
  for (const [rel, entry] of Object.entries(map.files)) {
    const { hash } = hashFlowFile(resolve(cwd, rel), cwd, appBuildId);
    if (hash !== entry.hash) {
      stale.push(rel);
      continue;
    }
    for (const [name, v] of Object.entries(entry.flows)) {
      if (v.verdict === "lightpanda-safe") safe.push(name);
    }
  }
  return { safe, stale };
}

/** A `--grep` pattern matching exactly these flow names (tags may follow the name). */
export function exactNamePattern(names: string[]): string {
  const esc = names.map((n) => n.replaceAll(/[.*+?^${}()|[\]\\/]/g, "\\$&"));
  return `/^(?:${esc.join("|")})(?: @|$)/`;
}
