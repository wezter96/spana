import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ONegativeClient,
  acquireSharedXvfb,
  buildONegativeProfileReport,
  extractDoubledTestIds,
  generateONegativeToken,
} from "../../packages/spana/src/drivers/o-negative/index.js";
import { spawn } from "node:child_process";
import { createServer } from "node:net";

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = values.toSorted((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number((sorted[idx] ?? 0).toFixed(2));
}

async function freePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      if (!addr || typeof addr === "string") {
        s.close();
        reject(new Error("no port"));
        return;
      }
      const p = addr.port;
      s.close(() => resolve(p));
    });
  });
}

async function timeOp(samples: number[], fn: () => Promise<unknown>): Promise<void> {
  const t0 = performance.now();
  await fn();
  samples.push(performance.now() - t0);
}

export interface OnegAppLatencyResult {
  app: string;
  binary: string;
  launchMs: number;
  treeBytes: number;
  doubledTestIds: number;
  metrics: Record<string, { medianMs: number; p95Ms: number; samples: number }>;
  profiler: {
    frameCount: number;
    avgTotalMs: number | null;
    p95TotalMs: number | null;
    slowFrames: number;
  };
}

export async function benchmarkONegativeAppLatency(
  app: string,
  binary: string,
  iterations = 10,
): Promise<OnegAppLatencyResult> {
  if (!existsSync(binary)) {
    throw new Error(`Missing binary: ${binary}`);
  }
  const xvfb = await acquireSharedXvfb();
  const stateDir = mkdtempSync(join(tmpdir(), `spana-oneg-lat-${app}-`));
  const port = await freePort();
  const token = generateONegativeToken();
  const launchT0 = performance.now();
  const child = spawn(binary, [], {
    env: {
      ...process.env,
      DISPLAY: xvfb.display,
      ONEG_TEST: `${port} ${token}`,
      ONEG_DIR: stateDir,
    },
    stdio: "ignore",
  });

  const client = new ONegativeClient({ host: "127.0.0.1", port, token, connectTimeoutMs: 15_000 });
  const samples: Record<string, number[]> = {
    tree: [],
    tap: [],
    dark: [],
    idle: [],
    reset: [],
    shot: [],
    pictures: [],
  };
  let treeBytes = 0;
  let doubledTestIds = 0;
  let lastSeen = 0;
  let launchMs = 0;
  let profilerSummary = {
    frameCount: 0,
    avgTotalMs: null as number | null,
    p95TotalMs: null as number | null,
    slowFrames: 0,
  };

  try {
    await client.waitUntilReady(15_000);
    await client.hello();
    launchMs = Math.round(performance.now() - launchT0);

    // Warm up O-negative frame profiler (`pictures(0)` starts metering).
    const warmup = await client.pictures(0);
    lastSeen = warmup.shots.at(-1)?.n ?? 0;

    // Initial tree read & doubled testID audit.
    const initialTree = await client.treeRaw();
    treeBytes = initialTree.length;
    doubledTestIds = extractDoubledTestIds(initialTree).length;

    const tapTargets: Record<string, string> = {
      gallery: "dark",
      notes: "new",
      workbench: "talks-bar-0",
    };
    const tapTarget = tapTargets[app] ?? "talks-bar-0";
    for (let i = 0; i < iterations; i++) {
      await timeOp(samples["tree"]!, () => client.treeRaw());
      await timeOp(samples["tap"]!, () => client.tap({ name: tapTarget }));
      await timeOp(samples["idle"]!, () => client.idle(2000));
      if (app === "notes") {
        // Tapping "new" navigates into the note editor; return via "back" so next iteration starts cleanly.
        await client.tap({ name: "back" }).catch(() => {});
        await client.idle(2000).catch(() => {});
      }
      if (i < 5) {
        await timeOp(samples["dark"]!, () => client.dark(i % 2 === 0));
      }
      if (i < 3) {
        const tmpPng = join(stateDir, `shot-${i}.png`);
        await timeOp(samples["shot"]!, async () => {
          try {
            await client.shot(tmpPng);
          } catch {
            // Non-offscreen hosts may answer NO_SHOT; skip silently.
          }
        });
      }
      if (i < 5) {
        await timeOp(samples["reset"]!, () => client.reset(2000));
      }
    }

    await timeOp(samples["pictures"]!, async () => {
      const seen = await client.pictures(lastSeen);
      const report = buildONegativeProfileReport(seen, "linux", Date.now() - launchMs, launchMs);
      profilerSummary = {
        frameCount: report.frames?.total ?? 0,
        avgTotalMs: report.phaseAverages?.totalMs ?? null,
        p95TotalMs: report.frames?.p95Ms ?? null,
        slowFrames: report.frames?.janky ?? 0,
      };
    });

    await client.unwatch().catch(() => {});
    const metrics: Record<string, { medianMs: number; p95Ms: number; samples: number }> = {};
    for (const [k, list] of Object.entries(samples)) {
      metrics[k] = {
        medianMs: percentile(list, 50),
        p95Ms: percentile(list, 95),
        samples: list.length,
      };
    }

    return { app, binary, launchMs, treeBytes, doubledTestIds, metrics, profiler: profilerSummary };
  } finally {
    client.close();
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise<void>((r) => {
        const timer = setTimeout(() => {
          if (child.exitCode === null) child.kill("SIGKILL");
          r();
        }, 1500);
        child.once("exit", () => {
          clearTimeout(timer);
          r();
        });
      });
    }
    await xvfb.release();
    rmSync(stateDir, { recursive: true, force: true });
  }
}
