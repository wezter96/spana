import { ifTruthy, ifDefined } from "../../core/compact.js";
import { StringDecoder } from "node:string_decoder";
import { Option, Predicate, Schema } from "effect";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { isAbsolute, relative, resolve, sep } from "node:path";
import * as z from "zod";
import type { FlowDefinition } from "../../api/flow.js";
import {
  discoverFlows,
  discoverStepFiles,
  filterFlows,
  loadStepFiles,
  loadTestSource,
} from "../../core/runner.js";
import type {
  Attachment,
  FlowError,
  FlowResult,
  RunSummary,
  StepResult,
} from "../../report/types.js";
import type { ProvConfig } from "../../schemas/config.js";
import type { Platform } from "../../schemas/selector.js";
import { publicProcedure } from "../procedures.js";

export function mapAttachments(root: string, attachments?: readonly Attachment[]) {
  return (
    attachments?.flatMap((a) => {
      if (
        !["image/png", "image/jpeg", "video/mp4", "video/webm"].includes(a.contentType) &&
        a.name !== "trace-json"
      )
        return [];
      const path = relative(root, resolve(a.path));
      if (path === "" || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path))
        return [];
      return [{ ...a, url: "/artifacts/" + path.split(sep).map(encodeURIComponent).join("/") }];
    }) ?? []
  );
}

const PLATFORMS = [
  "web",
  "ios",
  "android",
  "electron",
  "electrobun",
  "harmonyos",
  "macos",
  "windows",
  "linux",
  "wasm",
  "tvos",
  "android-tv",
] as const;
const PlatformSchema = Schema.Literals(PLATFORMS);

const FailureCategorySchema = Schema.Literals([
  "element-not-found",
  "element-not-visible",
  "element-off-screen",
  "element-not-interactive",
  "text-mismatch",
  "timeout",
  "device-disconnected",
  "app-crashed",
  "app-not-installed",
  "driver-error",
  "config-error",
  "unknown",
]);

const AttachmentSchema = Schema.Struct({
  name: Schema.String,
  contentType: Schema.String,
  path: Schema.String,
});

const StepResultSchema = Schema.Struct({
  command: Schema.String,
  selector: Schema.optionalKey(Schema.Unknown),
  status: Schema.Literals(["passed", "failed"]),
  durationMs: Schema.Finite,
  timings: Schema.optionalKey(Schema.Record(Schema.String, Schema.Finite)),
  error: Schema.optionalKey(Schema.String),
  attachments: Schema.optionalKey(Schema.Array(AttachmentSchema)),
});

const FlowErrorSchema = Schema.Struct({
  message: Schema.String,
  stack: Schema.optionalKey(Schema.String),
  category: FailureCategorySchema,
  suggestion: Schema.optionalKey(Schema.String),
  errorCode: Schema.optionalKey(Schema.String),
  location: Schema.optionalKey(
    Schema.Struct({
      file: Schema.String,
      line: Schema.Finite,
      column: Schema.Finite,
    }),
  ),
  codeFrame: Schema.optionalKey(Schema.String),
});

const StreamedFlowEventJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    event: Schema.optionalKey(Schema.String),
    name: Schema.optionalKey(Schema.String),
    platform: Schema.optionalKey(PlatformSchema),
    status: Schema.optionalKey(Schema.Literals(["passed", "failed", "skipped"])),
    durationMs: Schema.optionalKey(Schema.Finite),
    error: Schema.optionalKey(FlowErrorSchema),
    steps: Schema.optionalKey(Schema.Array(StepResultSchema)),
    attachments: Schema.optionalKey(Schema.Array(AttachmentSchema)),
    total: Schema.optionalKey(Schema.Finite),
    passed: Schema.optionalKey(Schema.Finite),
    failed: Schema.optionalKey(Schema.Finite),
    skipped: Schema.optionalKey(Schema.Finite),
    flaky: Schema.optionalKey(Schema.Finite),
  }),
);

type StreamedFlowEvent = Schema.Schema.Type<typeof StreamedFlowEventJsonSchema>;

const DiscoveredFlowsJsonSchema = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      tags: Schema.optionalKey(Schema.Array(Schema.String)),
      platforms: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
);

// Active child process tracking (for cleanup on shutdown)

const activeChildren = new Set<ChildProcess>();
let shutdownRequested = false;

export function killActiveChildren() {
  shutdownRequested = true;
  for (const child of activeChildren) {
    child.kill("SIGTERM");
  }
  activeChildren.clear();
}

// In-memory run tracking

export interface ActiveRun {
  root: string;
  failure?: string;
  id: string;
  status: "running" | "completed";
  results: FlowResult[];
  summary?: RunSummary;
  platformTotals?: Partial<Record<Platform, number>>;
}

interface RunRequestInput {
  platforms: Array<"web" | "android" | "ios">;
  flowDir?: string | undefined;
  tags?: string[] | undefined;
  grep?: string | undefined;
  captureScreenshots?: boolean | undefined;
  captureSteps?: boolean | undefined;
  record?: boolean | undefined;
  devices?:
    | Array<{ platform: "web" | "android" | "ios"; deviceId?: string | undefined }>
    | undefined;
}

const activeRuns = new Map<string, ActiveRun>();
const runCounterState = { value: 0 };

function nextRunId(): string {
  runCounterState.value += 1;
  return `run-${Date.now()}-${runCounterState.value}`;
}

// Shared helpers

const platformEnum = z.enum(["web", "android", "ios"]);

function toPlatform(value: string): Platform | null {
  return PLATFORMS.find((candidate) => candidate === value) ?? null;
}

export function buildDeviceSelectionArgs(
  devices?: Array<{ platform: Platform; deviceId?: string | undefined }>,
): string[] {
  if (!devices || devices.length === 0) {
    return [];
  }

  for (const device of devices) {
    if (
      device.deviceId !== undefined &&
      (device.deviceId.trim() === "" || device.deviceId.includes(","))
    ) {
      throw new Error("deviceId must not be empty or contain commas");
    }
  }

  const selectedPlatforms = new Set(devices.map((device) => device.platform));
  const explicitlyTargeted = devices.filter(
    (device): device is { platform: Platform; deviceId: string } => Boolean(device.deviceId),
  );
  const explicitPlatforms = new Set(explicitlyTargeted.map((device) => device.platform));
  const explicitDeviceIds = [...new Set(explicitlyTargeted.map((device) => device.deviceId))];

  if (explicitDeviceIds.length === 0) {
    return [];
  }

  const canUseSingleDeviceFlag =
    explicitDeviceIds.length === 1 &&
    explicitPlatforms.size === 1 &&
    selectedPlatforms.size === explicitPlatforms.size;

  const singleDeviceId = canUseSingleDeviceFlag ? explicitDeviceIds[0] : undefined;
  return singleDeviceId !== undefined
    ? ["--device", singleDeviceId]
    : ["--devices", explicitDeviceIds.join(",")];
}

function discoverFlowsViaSubprocess(dir: string): FlowDefinition[] | null {
  const runnerPath = resolve(dir, "../../src/core/runner.ts");
  const script = `
      import { discoverFlows, loadTestSource } from ${JSON.stringify(runnerPath)};
      const paths = await discoverFlows(${JSON.stringify(dir)});
      const flows = [];
      for (const p of paths) {
        try {
          const loaded = await loadTestSource(p);
          flows.push(...loaded.map(f => ({ name: f.name, tags: f.config.tags ?? [], platforms: f.config.platforms ?? [] })));
        } catch {}
      }
      console.log(JSON.stringify(flows));
    `;
  const res = spawnSync("bun", ["-e", script], {
    encoding: "utf-8",
    timeout: 15_000,
    cwd: dir,
  });
  if (res.error || res.status !== 0) return null;

  const decoded = Schema.decodeOption(DiscoveredFlowsJsonSchema)(res.stdout.trim());
  if (Option.isNone(decoded)) return null;

  return decoded.value.map((item) => ({
    name: item.name,
    fn: async () => {},
    config: {
      tags: item.tags ? [...item.tags] : [],
      platforms: (item.platforms ?? []).map(toPlatform).filter((p): p is Platform => p !== null),
    },
  }));
}

async function discoverFlowsDirectly(dir: string): Promise<FlowDefinition[]> {
  const flowPaths = await discoverFlows(dir);
  const hasFeature = flowPaths.some((p) => p.endsWith(".feature"));
  if (hasFeature) {
    const stepPaths = await discoverStepFiles(dir);
    if (stepPaths.length > 0) {
      await loadStepFiles(stepPaths);
    }
  }
  return (await Promise.all(flowPaths.map((p) => loadTestSource(p)))).flat();
}

async function discoverAndLoad(flowDir: string): Promise<FlowDefinition[]> {
  const dir = resolve(flowDir);
  if (process.versions.bun) return discoverFlowsDirectly(dir);
  // Flow files import from the spana source package, which requires bun/tsx to load.
  // Use bun subprocess to discover and serialize flow metadata; fall back to direct import under Bun.
  const viaSubprocess = discoverFlowsViaSubprocess(dir);
  if (viaSubprocess !== null) return viaSubprocess;
  return discoverFlowsDirectly(dir);
}

function buildFallbackSummary(results: FlowResult[], platforms: Platform[]): RunSummary {
  return {
    total: results.length,
    passed: results.filter((r) => r.status === "passed").length,
    failed: results.filter((r) => r.status === "failed").length,
    skipped: results.filter((r) => r.status === "skipped").length,
    flaky: 0,
    durationMs: 0,
    results,
    platforms,
  };
}

function toFlowError(err: StreamedFlowEvent["error"]): FlowError | undefined {
  return err ? { ...err } : undefined;
}

function nonNegativeTimings(timings: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(timings).filter(([, value]) => value >= 0));
}

function toStepResults(root: string, steps: StreamedFlowEvent["steps"]): StepResult[] | undefined {
  return steps?.map(({ attachments, timings, ...step }) => ({
    ...step,
    durationMs: step.durationMs >= 0 ? step.durationMs : 0,
    ...ifTruthy(timings, (values) => ({ timings: nonNegativeTimings(values) })),
    ...ifTruthy(mapAttachments(root, attachments), (mapped) => ({ attachments: mapped })),
  }));
}

function defaultStreamedStatus(event: StreamedFlowEvent["event"]): "passed" | "failed" | "skipped" {
  switch (event) {
    case "flowPass":
      return "passed";
    case "flowSkip":
      return "skipped";
    default:
      return "failed";
  }
}

function applyStreamedFlowResult(run: ActiveRun, event: StreamedFlowEvent): void {
  run.results.push({
    name: event.name ?? "Unnamed flow",
    platform: event.platform ?? "web",
    status: event.status ?? defaultStreamedStatus(event.event),
    durationMs: event.durationMs !== undefined && event.durationMs >= 0 ? event.durationMs : 0,
    ...ifDefined(toFlowError(event.error), (value) => ({ error: value })),
    ...ifDefined(toStepResults(run.root, event.steps), (value) => ({ steps: value })),
    attachments: mapAttachments(run.root, event.attachments),
  });
}

function applyStreamedRunComplete(
  run: ActiveRun,
  event: StreamedFlowEvent,
  platforms: Platform[],
): void {
  const count = (value: number | undefined, fallback: number) =>
    value !== undefined && Number.isInteger(value) && value >= 0 ? value : fallback;
  const results = run.results;
  run.summary = {
    total: count(event.total, results.length),
    passed: count(event.passed, results.filter((r) => r.status === "passed").length),
    failed: count(event.failed, results.filter((r) => r.status === "failed").length),
    skipped: count(event.skipped, results.filter((r) => r.status === "skipped").length),
    flaky: count(event.flaky, 0),
    durationMs: event.durationMs !== undefined && event.durationMs >= 0 ? event.durationMs : 0,
    results,
    platforms,
  };
}

export function processStreamedLine(run: ActiveRun, line: string, platforms: Platform[]): void {
  if (!line.trim()) return;
  const decoded = Schema.decodeOption(StreamedFlowEventJsonSchema)(line);
  if (Option.isNone(decoded)) return;
  const event = decoded.value;
  if (event.event === "flowPass" || event.event === "flowFail" || event.event === "flowSkip") {
    applyStreamedFlowResult(run, event);
  }
  if (event.event === "runComplete") {
    applyStreamedRunComplete(run, event, platforms);
  }
}

export function createStdoutEventHandler(
  run: ActiveRun,
  platforms: Platform[],
): { data: (chunk: Buffer) => void; end: () => void } {
  const decoder = new StringDecoder("utf8");
  let stdout = "";
  let ended = false;
  return {
    data(chunk: Buffer) {
      stdout += decoder.write(chunk);
      const lines = stdout.split("\n");
      stdout = lines.pop() ?? ""; // keep incomplete last line
      for (const line of lines) {
        processStreamedLine(run, line, platforms);
      }
    },
    end() {
      if (ended) return;
      ended = true;
      stdout += decoder.end();
      if (stdout.trim()) processStreamedLine(run, stdout, platforms);
      stdout = "";
    },
  };
}

function buildTestCliArgs(
  cliPath: string,
  flowDir: string,
  platforms: readonly Platform[],
  input: RunRequestInput,
  configPath: string | undefined,
): string[] {
  const args = [cliPath, "test", flowDir, "--platform", platforms.join(","), "--reporter", "json"];
  if (input.grep) args.push("--grep", input.grep);
  if (input.tags && input.tags.length > 0) args.push("--tag", input.tags.join(","));
  args.push(...buildDeviceSelectionArgs(input.devices));
  if (input.record) args.push("--trace");
  if (configPath) args.push("--config", configPath);
  return args;
}

export function launchBackgroundTestRun(
  run: ActiveRun,
  platforms: Platform[],
  input: RunRequestInput,
  originalConfig: ProvConfig,
  configPath?: string,
): void {
  const flowDir = input.flowDir ?? originalConfig.flowDir ?? "./flows";
  if (shutdownRequested) {
    run.status = "completed";
    run.failure = "Studio is shutting down; test run was not started";
    return;
  }
  try {
    const argv1 = process.argv[1];
    if (!argv1) throw new Error("Unable to resolve CLI entry point from process.argv[1]");

    const args = buildTestCliArgs(resolve(argv1), flowDir, platforms, input, configPath);

    const child = spawn("bun", args, {
      env: {
        ...process.env,
        SPANA_STUDIO_OUTPUT: resolve(run.root, run.id),
        SPANA_STUDIO_SHOTS: input.captureScreenshots ? "1" : "0",
        SPANA_STUDIO_STEPS: input.captureSteps || input.record ? "1" : "0",
        SPANA_STUDIO_VIDEO: input.record ? "1" : "0",
      },
      cwd: resolve("."),
      stdio: ["ignore", "pipe", "pipe"],
    });
    activeChildren.add(child);
    child.on("close", () => activeChildren.delete(child));

    child.on("error", (error) => {
      run.failure = error.message;
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const msg = chunk.toString().trim();
      if (msg) console.log("[studio:test]", msg);
    });
    const stdoutEvents = createStdoutEventHandler(run, platforms);
    child.stdout.on("data", stdoutEvents.data);
    child.stdout.on("end", stdoutEvents.end);

    child.on("close", (code) => {
      stdoutEvents.end();
      if (code !== 0) {
        console.error("[studio:test] Process exited with code", code);
      }
      if (!run.results.length || (code !== 0 && !run.results.some((r) => r.status === "failed"))) {
        run.failure ??= `Spana exited with code ${code} without a complete result. Check the Studio terminal.`;
      }
      run.status = "completed";
      if (!run.summary) {
        run.summary = buildFallbackSummary(run.results, platforms);
      }
    });
  } catch (err: unknown) {
    console.error(
      "[studio] Failed to start test run:",
      Predicate.isError(err) ? err.message : err,
      Predicate.isError(err) ? err.stack : undefined,
    );
    run.status = "completed";
    run.failure = String(err);
    run.summary = buildFallbackSummary([], platforms);
  }
}

interface PlatformCountFilter {
  tags?: string[] | undefined;
  grep?: string | undefined;
  platforms?: Array<"web" | "android" | "ios"> | undefined;
}

export function countFlowsByPlatform(
  flows: FlowDefinition[],
  input: PlatformCountFilter,
  platforms: readonly Platform[],
): Partial<Record<Platform, number>> {
  const admitted = filterFlows(flows, {
    tags: input.tags,
    grep: input.grep,
    platforms: input.platforms ?? [...platforms],
  });
  const totals: Partial<Record<Platform, number>> = {};
  for (const platform of platforms) {
    totals[platform] = admitted.filter(
      (flow) => !flow.config.platforms || flow.config.platforms.includes(platform),
    ).length;
  }
  return totals;
}

async function populatePlatformTotals(
  run: ActiveRun,
  platforms: readonly Platform[],
  flowDir: string,
  input: RunRequestInput,
): Promise<void> {
  try {
    const flows = await discoverAndLoad(flowDir);
    run.platformTotals = countFlowsByPlatform(flows, input, platforms);
  } catch {
    // If discovery fails, progress just won't show percentages
  }
}

// Router

export const testsRouter = {
  /** Discover flows and return metadata */
  listFlows: publicProcedure
    .input(
      z
        .object({
          flowDir: z.string().optional(),
          tags: z.array(z.string()).optional(),
          platforms: z.array(platformEnum).optional(),
          grep: z.string().optional(),
        })
        .optional(),
    )
    .handler(async ({ input, context }) => {
      const flowDir = input?.flowDir ?? context.config.flowDir ?? "./flows";
      let flows: FlowDefinition[];
      try {
        flows = await discoverAndLoad(flowDir);
      } catch (err) {
        console.error("[studio] Failed to discover flows:", err);
        return { flows: [] };
      }

      if (flows.length === 0) return { flows: [] };

      const filtered = filterFlows(flows, {
        tags: input?.tags,
        grep: input?.grep,
        platforms: input?.platforms,
      });

      return {
        flows: filtered.map((f) => ({
          name: f.name,
          tags: f.config.tags ?? [],
          platforms: f.config.platforms ?? [],
        })),
      };
    }),

  /** Start a test run in the background, return a run ID */
  run: publicProcedure
    .input(
      z.object({
        platforms: z.array(platformEnum).min(1),
        flowDir: z.string().optional(),
        tags: z.array(z.string()).optional(),
        grep: z.string().optional(),
        captureScreenshots: z.boolean().optional(),
        captureSteps: z.boolean().optional(),
        record: z.boolean().optional(),
        devices: z
          .array(z.object({ platform: platformEnum, deviceId: z.string().optional() }))
          .optional(),
      }),
    )
    .handler(async ({ input, context }) => {
      const runId = nextRunId();
      const run: ActiveRun = {
        root: resolve(context.config.artifacts?.outputDir ?? "spana-output"),
        id: runId,
        status: "running",
        results: [],
      };
      const platforms: Platform[] = [...input.platforms];
      const flowDir = input.flowDir ?? context.config.flowDir ?? "./flows";

      await populatePlatformTotals(run, platforms, flowDir, input);
      // Each completed run retains step metadata. Recordings stay on disk.
      if (activeRuns.size >= 20) {
        for (const [id, old] of activeRuns) {
          if (old.status === "completed") {
            activeRuns.delete(id);
            break;
          }
        }
      }
      activeRuns.set(runId, run);
      launchBackgroundTestRun(run, platforms, input, context.config, context.configPath);

      return { runId };
    }),

  /** Poll for run progress */
  status: publicProcedure
    .input(z.object({ runId: z.string(), offset: z.number().int().nonnegative().optional() }))
    .handler(({ input }) => {
      const run = activeRuns.get(input.runId);
      if (!run) {
        return { status: "not_found" as const, results: [], progress: {} };
      }

      // Compute per-platform progress from accumulated results
      const progress: Record<string, { done: number; total: number }> = {};
      if (run.platformTotals) {
        for (const [platform, total] of Object.entries(run.platformTotals)) {
          const done = run.results.filter((r) => r.platform === platform).length;
          progress[platform] = { done, total };
        }
      }

      return {
        failure: run.failure,
        status: run.status,
        results: run.results.slice(input.offset ?? 0),
        summary: input.offset === undefined ? run.summary : undefined,
        progress,
      };
    }),

  /** Get final results for a completed run */
  results: publicProcedure.input(z.object({ runId: z.string() })).handler(({ input }) => {
    const run = activeRuns.get(input.runId);
    if (!run || run.status !== "completed") {
      return null;
    }
    return run.summary ?? null;
  }),
};
