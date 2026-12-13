import { z } from "zod";
import { unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { isRecord } from "../../core/type-guards.js";
import { publicProcedure } from "../procedures.js";
import {
  discoverFlows,
  loadTestSource,
  filterFlows,
  discoverStepFiles,
  loadStepFiles,
} from "../../core/runner.js";
import type { Attachment, FlowResult, RunSummary, StepResult } from "../../report/types.js";
import type { Platform } from "../../schemas/selector.js";
import type { FlowDefinition } from "../../api/flow.js";
import type { ChildProcess } from "node:child_process";

// Convert attachment paths to serve via /artifacts/ endpoint
// Paths can be relative (spana-output/X/file.png) or absolute (/tmp/.../spana-output/X/file.png)
const mapAttachments = (atts?: readonly Attachment[]) =>
  atts?.flatMap((a) => {
    if (a.contentType !== "image/png") return [];
    const match = /spana-output\/(.+)$/.exec(a.path);
    const relativePath = match?.[1] ?? a.path;
    return [
      {
        name: a.name,
        contentType: a.contentType,
        path: a.path,
        url: `/artifacts/${relativePath}`,
      },
    ];
  }) ?? [];

interface StreamedFlowEvent {
  readonly event?: string;
  readonly name?: string;
  readonly platform?: Platform;
  readonly status?: FlowResult["status"];
  readonly durationMs?: number;
  readonly error?: FlowResult["error"];
  readonly steps?: readonly StepResult[];
  readonly attachments?: readonly Attachment[];
  readonly total?: number;
  readonly passed?: number;
  readonly failed?: number;
  readonly skipped?: number;
  readonly flaky?: number;
}

// Active child process tracking (for cleanup on shutdown)

const activeChildren = new Set<ChildProcess>();

export function killActiveChildren() {
  for (const child of activeChildren) {
    child.kill("SIGTERM");
  }
  activeChildren.clear();
}

// In-memory run tracking

interface ActiveRun {
  id: string;
  status: "running" | "completed";
  results: FlowResult[];
  summary?: RunSummary;
  platformTotals?: Partial<Record<Platform, number>>;
}

const activeRuns = new Map<string, ActiveRun>();

let runCounter = 0;
function nextRunId(): string {
  runCounter += 1;
  return `run-${Date.now()}-${runCounter}`;
}

// Shared helpers

const platformEnum = z.enum(["web", "android", "ios"]);

export function buildDeviceSelectionArgs(
  devices?: Array<{ platform: Platform; deviceId?: string }>,
): string[] {
  if (!devices || devices.length === 0) {
    return [];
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

async function discoverAndLoad(flowDir: string): Promise<FlowDefinition[]> {
  const dir = resolve(flowDir);

  // Flow files import from the spana source package, which requires bun/tsx to load.
  // Use bun subprocess to discover and serialize flow metadata.
  try {
    const { execFileSync } = await import("node:child_process");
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
    const json = execFileSync("bun", ["-e", script], {
      encoding: "utf-8",
      timeout: 15_000,
      cwd: dir,
    }).trim();
    const parsed: unknown = JSON.parse(json);
    const toPlatform = (value: unknown): Platform | null => {
      switch (value) {
        case "web":
        case "ios":
        case "android":
        case "electron":
        case "electrobun":
        case "harmonyos":
          return value;
        default:
          return null;
      }
    };
    const flows: FlowDefinition[] = [];
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (!isRecord(item) || typeof item["name"] !== "string") continue;
        const tags = Array.isArray(item["tags"])
          ? item["tags"].filter((t): t is string => typeof t === "string")
          : [];
        const platforms = Array.isArray(item["platforms"])
          ? item["platforms"].map(toPlatform).filter((p): p is Platform => p !== null)
          : [];
        flows.push({
          name: item["name"],
          fn: async () => {},
          config: { tags, platforms },
        });
      }
    }
    // Return as minimal FlowDefinitions (metadata only — enough for listing)
    return flows;
  } catch {
    // Fallback: try direct import (works under Bun runtime)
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
        devices: z
          .array(z.object({ platform: platformEnum, deviceId: z.string().optional() }))
          .optional(),
      }),
    )
    .handler(async ({ input, context }) => {
      const runId = nextRunId();
      const run: ActiveRun = { id: runId, status: "running", results: [] };

      // Count expected flows per platform for progress tracking
      const platforms = input.platforms as Platform[];
      try {
        const flowDir = input.flowDir ?? context.config.flowDir ?? "./flows";
        const flows = await discoverAndLoad(flowDir);
        const filtered = filterFlows(flows, {
          tags: input.tags,
          grep: input.grep,
          platforms: input.platforms,
        });
        const totals: Partial<Record<Platform, number>> = {};
        for (const p of platforms) {
          totals[p] = filtered.length;
        }
        run.platformTotals = totals;
      } catch {
        // If discovery fails, progress just won't show percentages
      }

      activeRuns.set(runId, run);

      // Fire-and-forget: run tests via bun subprocess (Node can't import .ts drivers)
      void (async () => {
        const flowDir = input.flowDir ?? context.config.flowDir ?? "./flows";
        try {
          const { spawn } = await import("node:child_process");

          // Use the same CLI entry point that's currently running
          const argv1 = process.argv[1];
          if (!argv1) throw new Error("Unable to resolve CLI entry point from process.argv[1]");
          const cliPath = resolve(argv1);

          const args = [
            cliPath,
            "test",
            flowDir,
            "--platform",
            platforms.join(","),
            "--reporter",
            "json",
          ];
          if (input.grep) {
            args.push("--grep", input.grep);
          }
          if (input.tags && input.tags.length > 0) {
            args.push("--tag", input.tags.join(","));
          }
          args.push(...buildDeviceSelectionArgs(input.devices));

          // Create temp config with capture overrides if requested
          let tmpConfig: string | undefined;
          if (input.captureScreenshots || input.captureSteps) {
            const { writeFileSync } = await import("node:fs");
            const { tmpdir } = await import("node:os");
            tmpConfig = resolve(tmpdir(), `spana-studio-${runId}.config.js`);
            const originalConfig = context.config;
            const configObj = {
              ...originalConfig,
              artifacts: {
                ...originalConfig.artifacts,
                captureOnSuccess: input.captureScreenshots ?? false,
                captureOnFailure: true,
                captureSteps: input.captureSteps ?? false,
                screenshot: true,
                uiHierarchy: true,
              },
            };
            writeFileSync(tmpConfig, `export default ${JSON.stringify(configObj)};`);
            args.push("--config", tmpConfig);
          }

          const child = spawn("bun", args, {
            cwd: resolve("."),
            stdio: ["ignore", "pipe", "pipe"],
          });
          activeChildren.add(child);
          child.on("close", () => activeChildren.delete(child));

          child.stderr.on("data", (chunk: Buffer) => {
            const msg = chunk.toString().trim();
            if (msg) console.log("[studio:test]", msg);
          });

          let stdout = "";
          child.stdout.on("data", (chunk: Buffer) => {
            stdout += chunk.toString();
            // Parse streaming JSON events line by line
            const lines = stdout.split("\n");
            stdout = lines.pop() ?? ""; // keep incomplete last line
            for (const line of lines) {
              if (!line.trim()) continue;
              try {
                const rawParsed: unknown = JSON.parse(line);
                if (!isRecord(rawParsed)) continue;
                const event = rawParsed as StreamedFlowEvent;
                if (event.event === "flowPass" || event.event === "flowFail") {
                  run.results.push({
                    name: event.name ?? "Unnamed flow",
                    platform: event.platform ?? "web",
                    status: event.status ?? (event.event === "flowPass" ? "passed" : "failed"),
                    durationMs: event.durationMs ?? 0,
                    error: event.error,
                    steps: event.steps?.map((step) => ({
                      ...step,
                      attachments: mapAttachments(step.attachments),
                    })),
                    attachments: mapAttachments(event.attachments),
                  });
                }
                if (event.event === "runComplete") {
                  run.summary = {
                    total: event.total ?? run.results.length,
                    passed: event.passed ?? 0,
                    failed: event.failed ?? 0,
                    skipped: event.skipped ?? 0,
                    flaky: event.flaky ?? 0,
                    durationMs: event.durationMs ?? 0,
                    results: run.results,
                    platforms,
                  };
                }
              } catch {
                // not JSON, skip
              }
            }
          });

          child.on("close", (code) => {
            if (code !== 0) {
              console.error("[studio:test] Process exited with code", code);
            }
            // Clean up temp config
            if (tmpConfig) {
              try {
                unlinkSync(tmpConfig);
              } catch {}
            }
            run.status = "completed";
            if (!run.summary) {
              run.summary = {
                total: run.results.length,
                passed: run.results.filter((r) => r.status === "passed").length,
                failed: run.results.filter((r) => r.status === "failed").length,
                skipped: run.results.filter((r) => r.status === "skipped").length,
                flaky: 0,
                durationMs: 0,
                results: run.results,
                platforms,
              };
            }
          });
        } catch (err: unknown) {
          console.error(
            "[studio] Failed to start test run:",
            err instanceof Error ? err.message : err,
            err instanceof Error ? err.stack : undefined,
          );
          run.status = "completed";
          run.summary = {
            total: 0,
            passed: 0,
            failed: 0,
            skipped: 0,
            flaky: 0,
            durationMs: 0,
            results: [],
            platforms,
          };
        }
      })();

      return { runId };
    }),

  /** Poll for run progress */
  status: publicProcedure.input(z.object({ runId: z.string() })).handler(({ input }) => {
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
      status: run.status,
      results: run.results,
      summary: run.summary,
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
