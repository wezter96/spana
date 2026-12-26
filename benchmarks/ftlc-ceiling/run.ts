#!/usr/bin/env bun
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, loadavg, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { collectTransitiveImports } from "../../packages/spana/src/core/filters.js";
import {
  buildInjectedCallScript,
  SPANA_INJECTED_RUNTIME_SCRIPT,
  type BatchStepOp,
} from "../../packages/spana/src/channels/dom-channel.js";
import {
  diffRgbaNative,
  fingerprintRgbaNative,
} from "../../packages/spana/src/core/native-accel.js";
import { findBloodBrowserBinary } from "../../packages/spana/src/drivers/blood-browser.js";
import {
  createFlowResultCache,
  computeFlowCacheKey,
  hashFileContent,
} from "../../packages/spana/src/core/result-cache.js";
import { isRecord } from "../../packages/spana/src/core/type-guards.js";
import { startScaleMatrixServer } from "../scale-matrix/app-server.js";

const here = import.meta.dir;
const repoRoot = resolve(here, "../..");
const ftlcBin = resolve(repoRoot, "packages/spana-ftlc/build/spana-ftlc");
const ftlcPgoBin = resolve(repoRoot, "packages/spana-ftlc/build/spana-ftlc-pgo");
const clangBin = resolve(repoRoot, "packages/spana-ftlc/build/spana-ftlc-clang");
const gccBin = resolve(repoRoot, "packages/spana-ftlc/build/spana-ftlc-gcc");
const ftlcServerBin = resolve(repoRoot, "packages/spana-ftlc/build/spana-ftlc-server");
const factsPath = resolve(repoRoot, "packages/spana-ftlc/build/facts.json");
const cli = resolve(repoRoot, "packages/spana/dist/cli.js");

const WORKSPACE_NAMES: Record<string, string> = {
  weyland: "Weyland Corp",
  tyrell: "Tyrell Systems",
  stark: "Stark Bio",
  cyberdyne: "Cyberdyne Labs",
};

function build800Flows() {
  const workspaces = ["weyland", "tyrell", "stark", "cyberdyne"] as const;
  const roles = ["admin", "editor", "analyst", "viewer"] as const;
  const dataStates = ["empty", "seeded", "populated", "enterprise", "archived"] as const;
  const tabOrder = ["tab-brand", "tab-kits", "tab-kb", "tab-synced", "tab-overview"] as const;
  const flows: Array<{ id: number; evalExpr: string; stepCount: number }> = [];
  let idx = 0;
  for (const workspace of workspaces) {
    for (const role of roles) {
      for (const dataState of dataStates) {
        for (let journey = 0; journey < 10; journey++) {
          const wsName = WORKSPACE_NAMES[workspace] ?? "Weyland Corp";
          const canWrite = role === "admin" || role === "editor";
          const slot = `f${idx}`;
          const navTarget = journey % 2 === 0 ? "nav-projects" : "nav-agents";
          const navLabel = journey % 2 === 0 ? "Projects" : "Agents";
          const tabPick = tabOrder[journey % tabOrder.length] ?? "tab-brand";
          const ops: BatchStepOp[] = [
            {
              op: "evaluate",
              label: "bootCase",
              expr: `window.__spanaBoot(${JSON.stringify({ workspace, role, dataState, slot })})`,
            },
            { op: "expectVisible", selector: { testID: "cm-title" } },
            { op: "expectText", selector: { testID: "ws-name" }, text: wsName, exact: true },
            { op: "expectText", selector: { testID: "role-badge" }, text: role, exact: true },
            {
              op: "expectText",
              selector: { testID: "state-pill" },
              text: `state: ${dataState}`,
              exact: true,
            },
            canWrite
              ? { op: "expectEnabled", selector: { testID: "btn-add-context" } }
              : { op: "expectDisabled", selector: { testID: "btn-add-context" } },
            { op: "tap", selector: { testID: navTarget } },
            { op: "expectText", selector: { testID: "cm-title" }, text: navLabel, exact: true },
            { op: "tap", selector: { testID: "nav-context" } },
            {
              op: "expectText",
              selector: { testID: "cm-title" },
              text: "Context Manager",
              exact: true,
            },
            { op: "tap", selector: { testID: tabPick } },
            {
              op: "expectText",
              selector: { testID: "panel-view" },
              text: tabPick.replace("tab-", ""),
              exact: false,
            },
          ];
          if (journey % 3 === 0 && canWrite) {
            const createdTitle = `Spec ${workspace} #${journey}`;
            ops.push(
              { op: "tap", selector: { testID: "btn-add-context" } },
              { op: "expectVisible", selector: { testID: "modal-add-context" } },
              { op: "fill", selector: { testID: "input-ctx-title" }, text: createdTitle },
              { op: "tap", selector: { testID: "btn-save-context" } },
              { op: "expectText", selector: { testID: "toast" }, text: createdTitle, exact: false },
              {
                op: "expectText",
                selector: { testID: "records-list" },
                text: createdTitle,
                exact: false,
              },
            );
          } else if (journey % 3 === 1) {
            ops.push(
              { op: "tap", selector: { testID: "btn-ask-ai" } },
              { op: "expectVisible", selector: { testID: "chat-drawer" } },
              {
                op: "fill",
                selector: { testID: "chat-input" },
                text: `Summarize ${wsName} brand context`,
              },
              { op: "tap", selector: { testID: "btn-chat-send" } },
              { op: "expectVisible", selector: { testID: "ai-tool-card" } },
              { op: "expectVisible", selector: { testID: "ai-citation" } },
              { op: "tap", selector: { testID: "btn-close-chat" } },
            );
          } else {
            ops.push(
              {
                op: "fill",
                selector: { testID: "search-input" },
                text: dataState === "empty" ? "none" : "a",
              },
              { op: "expectVisible", selector: { testID: "record-count" } },
              { op: "tap", selector: { testID: "btn-theme" } },
              { op: "expectVisible", selector: { testID: "btn-theme" } },
              { op: "fill", selector: { testID: "search-input" }, text: "" },
              { op: "expectVisible", selector: { testID: "summary-heading" } },
            );
          }
          flows.push({
            id: idx,
            evalExpr: buildInjectedCallScript("runBatch", ops, 5_000),
            stepCount: ops.length,
          });
          idx += 1;
        }
      }
    }
  }
  return flows;
}

async function runJsonBinAsync(bin: string, args: string[]): Promise<Record<string, unknown>> {
  const res = await new Promise<{ status: number | null; stdout: string; stderr: string }>(
    (done, reject) => {
      const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
      child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
      child.once("error", reject);
      child.once("close", (status) => done({ status, stdout, stderr }));
    },
  );
  if (res.status !== 0 && !res.stdout.trim().startsWith("{")) {
    throw new Error(`${bin} ${args.join(" ")} failed (${res.status}): ${res.stderr}`);
  }
  const parsed: unknown = JSON.parse(res.stdout.trim());
  if (!isRecord(parsed)) throw new Error(`Expected JSON object from ${bin}`);
  return parsed;
}

function runJsonBin(bin: string, args: string[]): Record<string, unknown> {
  const res = spawnSync(bin, args, { encoding: "utf8", timeout: 120_000 });
  if (res.status !== 0 && !res.stdout.trim().startsWith("{")) {
    throw new Error(`${bin} ${args.join(" ")} failed (${res.status}): ${res.stderr}`);
  }
  const parsed: unknown = JSON.parse(res.stdout.trim());
  if (!isRecord(parsed)) throw new Error(`Expected JSON object from ${bin}`);
  return parsed;
}

function stopWarmDaemons(): void {
  spawnSync("bun", [cli, "daemon", "stop"], { stdio: "ignore", timeout: 15_000 });
}

const hostInfo: Record<string, unknown> = {
  cpus: cpus().length,
  runtime: `bun ${Bun.version}`,
  os: process.platform,
  loadAverageStart: Math.round((loadavg()[0] ?? 0) * 100) / 100,
};
const tempRoot = mkdtempSync(join(tmpdir(), "spana-ftlc-ceiling-"));
const out: Record<string, unknown> = {
  recordedAt: new Date().toISOString(),
  host: hostInfo,
  rgbaCompilers: {},
  ftlcFactsSummary: {},
  cacheCheck: {},
  bloodBrowserBunSweep: [],
  ftlcCdpBatchRungB: [],
  ftlcCdpBatchRungC: [],
};

try {
  // 1. RGBA kernel compiler comparison
  console.log("[1/5] RGBA 1080p kernel comparison (FTLC / FTLC-PGO / Clang++ / G++)...");
  const rgbaMap: Record<string, unknown> = {};
  for (const [label, bin] of [
    ["ftlc", ftlcBin],
    ["ftlcPgo", ftlcPgoBin],
    ["clang", clangBin],
    ["gcc", gccBin],
  ] as const) {
    if (existsSync(bin)) rgbaMap[label] = runJsonBin(bin, ["bench-rgba", "--iters", "40"]);
  }
  if (existsSync(gccBin)) rgbaMap["gcc"] = runJsonBin(gccBin, ["bench-rgba", "--iters", "40"]);
  // Measure live Rust spana-native (with 64-byte skip optimization) on identical 1080p frames
  {
    const W = 1920;
    const H = 1080;
    const base = new Uint8Array(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        base[i] = (x * 13 + y * 3) & 255;
        base[i + 1] = (y * 7 + 40) & 255;
        base[i + 2] = (x + y) & 255;
        base[i + 3] = 255;
      }
    }
    const diff1 = base.slice();
    for (let y = 0; y < 11; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        diff1[i] = 255 - (diff1[i] ?? 0);
        diff1[i + 1] = 255 - (diff1[i + 1] ?? 0);
        diff1[i + 2] = 0;
      }
    }
    const timeRust = (fn: () => unknown) => {
      for (let i = 0; i < 5; i++) fn();
      const s: number[] = [];
      for (let i = 0; i < 40; i++) {
        const t = performance.now();
        fn();
        s.push(performance.now() - t);
      }
      s.sort((a, b) => a - b);
      return {
        medianMs: Math.round((s[20] ?? 0) * 1000) / 1000,
        p95Ms: Math.round((s[38] ?? 0) * 1000) / 1000,
      };
    };
    const dc = diffRgbaNative(base, diff1, W, H, 0.2);
    rgbaMap["rust64bSkip"] = {
      diffCount: dc,
      identical: timeRust(() => diffRgbaNative(base, base, W, H, 0.2)),
      diff1Pct: timeRust(() => diffRgbaNative(base, diff1, W, H, 0.2)),
      fingerprint: timeRust(() => fingerprintRgbaNative(base, W, H)),
    };
  }
  out["rgbaCompilers"] = rgbaMap;

  if (existsSync(factsPath)) {
    const rawFacts: unknown = JSON.parse(readFileSync(factsPath, "utf8"));
    if (isRecord(rawFacts) && Array.isArray(rawFacts["functions"])) {
      const fns = rawFacts["functions"].filter(
        (fn): fn is Record<string, unknown> => isRecord(fn) && fn["runtime"] === false,
      );
      out["ftlcFactsSummary"] = {
        userFunctions: fns.length,
        keyFunctions: fns
          .filter((fn) => {
            const name = typeof fn["shown"] === "string" ? fn["shown"] : "";
            return (
              name.includes("diff_rgba") ||
              name.includes("fast_hash") ||
              name.includes("fnv1a") ||
              name.includes("dhash")
            );
          })
          .map((fn) => ({
            name: fn["shown"],
            irBefore: fn["ir_before"],
            irAfter: fn["ir_after"],
            codeBytes: fn["code_bytes"],
            spillSlots: fn["spill_slots"],
            loops: fn["loops"],
          })),
      };
    }
  }

  // 2. Cold-process 800-flow cache verification: FTLC cache-check
  console.log("[2/5] Cold-process 800-flow cache-check (spana-ftlc vs Bun)...");
  const cacheDir = join(tempRoot, "rcache");
  const flowFile = resolve(repoRoot, "benchmarks/scale-matrix/scale-matrix-compiled.flow.ts");
  const cache = createFlowResultCache({ dir: cacheDir });
  const cfgDigest = "bench-cfg";
  const lockDigest = hashFileContent(resolve(repoRoot, "bun.lock"));
  const flowsManifest: Array<{
    name: string;
    platform: string;
    file: string;
    watchFiles: string[];
  }> = [];
  const flowDir = dirname(flowFile);
  const watchImports = Array.from(collectTransitiveImports(flowFile, flowDir, 8, new Map()))
    .map((p) => resolve(flowDir, p))
    .filter((p) => p !== flowFile)
    .toSorted();
  for (let i = 0; i < 800; i++) {
    const name = `CM #${String(i).padStart(3, "0")}`;
    const key = computeFlowCacheKey({
      flowName: name,
      flowFile,
      platform: "web",
      engine: "blood-browser",
      configDigest: cfgDigest,
      lockfileDigest: lockDigest,
      spanaVersion: "0.45.0",
    });
    cache.set(key, { name, platform: "web", status: "passed", durationMs: 5, steps: [] });
    flowsManifest.push({ name, platform: "web", file: flowFile });
  }
  const manifestPath = join(tempRoot, "cache-manifest.json");
  writeFileSync(
    manifestPath,
    JSON.stringify({
      cacheDir,
      configDigest: cfgDigest,
      lockfileDigest: lockDigest,
      spanaVersion: "0.45.0",
      engine: "blood-browser",
      sharedWatchFiles: watchImports,
      flows: flowsManifest,
    }),
  );
  const ftlcCacheRuns: number[] = [];
  let ftlcCacheSample: Record<string, unknown> = {};
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    ftlcCacheSample = runJsonBin(ftlcBin, ["cache-check", manifestPath]);
    ftlcCacheRuns.push(Math.round((performance.now() - t0) * 100) / 100);
  }
  out["cacheCheck"] = {
    ftlcColdProcessMs: ftlcCacheRuns,
    ftlcMedianWallMs: [...ftlcCacheRuns].toSorted((a, b) => a - b)[2],
    sample: ftlcCacheSample,
  };
  console.log("  ftlc cache-check 800 flows:", out["cacheCheck"]);

  // 3. Bun Spana CLI sweep on Blood Browser (workers / maxContextsPerBrowser)
  const bbBin = findBloodBrowserBinary();
  if (!bbBin) throw new Error("blood-browser binary not found; run spana install blood-browser");

  const scaleServer = await startScaleMatrixServer();
  const flows800 = build800Flows();

  try {
    console.log("[3/5] Bun Spana CLI Blood Browser sweep (workers × maxContextsPerBrowser)...");
    const bunSweep: Array<Record<string, unknown>> = [];
    for (const [workers, maxCtx] of [
      [16, 8],
      [16, 16],
      [32, 8],
      [32, 32],
    ] as const) {
      scaleServer.emulator.reset();
      const cfgPath = join(tempRoot, `bb-${workers}-${maxCtx}.mjs`);
      writeFileSync(
        cfgPath,
        `export default ${JSON.stringify({
          apps: { web: { url: scaleServer.url } },
          flowDir: resolve(repoRoot, "benchmarks/scale-matrix"),
          platforms: ["web"],
          defaults: { waitTimeout: 5_000, workers, maxWorkersPerProcess: workers },
          artifacts: { outputDir: join(tempRoot, `out-${workers}-${maxCtx}`), screenshot: false },
          execution: {
            web: {
              engine: "blood-browser",
              headless: true,
              contextIsolation: "hydrated",
              freshContextPerFlow: true,
              maxContextsPerBrowser: maxCtx,
            },
          },
        })};`,
      );
      const t0 = performance.now();
      const res = await new Promise<{ status: number | null; stdout: string; stderr: string }>(
        (done) => {
          const c = spawn(
            "bun",
            [
              cli,
              "test",
              resolve(repoRoot, "benchmarks/scale-matrix/scale-matrix-compiled.flow.ts"),
              "--config",
              cfgPath,
              "--workers",
              String(workers),
              "--reporter",
              "json",
            ],
            { env: { ...process.env, CI: "" } },
          );
          let stdout = "";
          let stderr = "";
          c.stdout.on("data", (d) => (stdout += d));
          c.stderr.on("data", (d) => (stderr += d));
          c.on("close", (status) => done({ status, stdout, stderr }));
        },
      );
      const wallMs = Math.round(performance.now() - t0);
      let passed = 0;
      let failed = 0;
      let totalSteps = 0;
      for (const line of res.stdout.split(/\r?\n/).toReversed()) {
        if (!line.trim().startsWith("{")) continue;
        try {
          const p: unknown = JSON.parse(line);
          if (isRecord(p) && Array.isArray(p["results"])) {
            for (const r of p["results"]) {
              if (!isRecord(r)) continue;
              if (r["status"] === "passed") passed += 1;
              else failed += 1;
              if (Array.isArray(r["steps"])) totalSteps += r["steps"].length;
            }
            break;
          }
        } catch {
          // continue
        }
      }
      const entry = {
        workers,
        maxContextsPerBrowser: maxCtx,
        wallMs,
        passed,
        failed,
        totalSteps,
        flowsPerSec: wallMs > 0 ? Math.round((passed / (wallMs / 1000)) * 10) / 10 : 0,
        statesPerSec: wallMs > 0 ? Math.round((totalSteps / (wallMs / 1000)) * 10) / 10 : 0,
      };
      bunSweep.push(entry);
      console.log(`  bun w=${workers} ctx=${maxCtx}:`, entry);
    }
    out["bloodBrowserBunSweep"] = bunSweep;

    // 4. Rung B: FTLC native C++23 cdp-batch + Blood Browser + Bun SQLite/SSE server
    console.log("[4/5] Rung B: FTLC C++23 cdp-batch + Blood Browser + Bun SQLite/SSE server...");
    const rungB: Array<Record<string, unknown>> = [];
    for (const [browsers, workers, extraArgs] of [
      [1, 16, []],
      [2, 16, []],
      [4, 16, []],
      [4, 32, []],
    ] as const) {
      scaleServer.emulator.reset();
      const planPath = join(tempRoot, `plan-b-${browsers}-${workers}-${extraArgs.length}.json`);
      writeFileSync(
        planPath,
        JSON.stringify({
          url: scaleServer.url,
          browserBin: bbBin,
          browserArgs: extraArgs,
          browsers,
          workers,
          runtimeScript: SPANA_INJECTED_RUNTIME_SCRIPT,
          flows: flows800,
        }),
      );
      const r = await runJsonBinAsync(ftlcBin, ["cdp-batch", planPath]);
      rungB.push({ ...r, extraArgs });
      console.log(
        `  Rung B b=${browsers} w=${workers} ${extraArgs.join(" ")}: wall=${Number(r["wallMs"])}ms launch=${Number(r["launchMs"])}ms run=${Number(r["runMs"])}ms ${Number(r["passed"])}/${Number(r["totalFlows"])} (${Number(r["statesPerSec"])} states/s)`,
      );
    }
    out["ftlcCdpBatchRungB"] = rungB;

    // Dump exact HTML served by app-server.ts for native FTLC HTTP/CRUD/SSE server
    const htmlRes = await fetch(scaleServer.url);
    const appHtml = await htmlRes.text();
    const htmlPath = join(tempRoot, "app.html");
    writeFileSync(htmlPath, appHtml, "utf8");

    // 5. Rung C: FTLC native C++23 cdp-batch + Blood Browser + FTLC native C++23 HTTP/CRUD/SSE server
    console.log(
      "[5/5] Rung C: FTLC C++23 cdp-batch + Blood Browser + FTLC native HTTP/CRUD/SSE server...",
    );
    const nativeSrv = spawn(ftlcServerBin, [htmlPath], { stdio: ["ignore", "pipe", "ignore"] });
    const nativeUrl = await new Promise<string>((done, reject) => {
      let buf = "";
      nativeSrv.once("error", reject);
      nativeSrv.stdout.on("data", (d: Buffer) => {
        buf += d.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl >= 0) done(buf.slice(0, nl).trim());
      });
    });
    try {
      const rungC: Array<Record<string, unknown>> = [];
      for (const [browsers, workers] of [
        [1, 16],
        [2, 16],
        [4, 32],
      ] as const) {
        const planPath = join(tempRoot, `plan-c-${browsers}-${workers}.json`);
        writeFileSync(
          planPath,
          JSON.stringify({
            url: nativeUrl,
            browserBin: bbBin,
            browserArgs: [],
            browsers,
            workers,
            runtimeScript: SPANA_INJECTED_RUNTIME_SCRIPT,
            flows: flows800,
          }),
        );
        const r = await runJsonBinAsync(ftlcBin, ["cdp-batch", planPath]);
        rungC.push(r);
        console.log(
          `  Rung C b=${browsers} w=${workers}: wall=${Number(r["wallMs"])}ms launch=${Number(r["launchMs"])}ms run=${Number(r["runMs"])}ms ${Number(r["passed"])}/${Number(r["totalFlows"])} (${Number(r["statesPerSec"])} states/s)`,
        );
      }
      out["ftlcCdpBatchRungC"] = rungC;
    } finally {
      nativeSrv.kill("SIGTERM");
    }
  } finally {
    await scaleServer.close();
  }
} finally {
  stopWarmDaemons();
  rmSync(tempRoot, { recursive: true, force: true });
}

hostInfo["loadAverageEnd"] = Math.round((loadavg()[0] ?? 0) * 100) / 100;
const outPath = resolve(here, "results.json");
writeFileSync(outPath, `${JSON.stringify(out, null, 2)}\n`, "utf8");
console.log(`\nWrote ${outPath}`);
