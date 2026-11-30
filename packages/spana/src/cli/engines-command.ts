/**
 * `spana engines verify|run|status` (experimental): learn which flows behave identically on
 * Lightpanda and Chrome, then route the safe ones to Lightpanda. See core/engine-routing.ts.
 *
 *   spana engines verify [--runs 3] [--map .spana/engine-map.json] [--app-build-id <id>] [test args…]
 *   spana engines verify --from cdp=a.jsonl --from lightpanda=b.jsonl …   (shadow mode over existing JSON runs)
 *   spana engines status [--map …]
 *   spana engines run    [--lightpanda-workers N] [--map …] [test args…]
 *   spana test --engine-map [test args…]          (same as `engines run`)
 *
 * Verify runs the suite N times per engine, interleaved (chrome, lightpanda, chrome, …), each
 * in a child `spana test --reporter json` with `SPANA_WEB_ENGINE` set. Run executes the
 * Lightpanda-safe flows in one child (engine lightpanda, `--grep`) and the rest in another
 * (Chrome, `--grep-invert`), one after the other so the two never race for the webServer port.
 * The app build id comes from `--app-build-id` or `SPANA_APP_BUILD_ID`.
 */
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { resolveLightpandaExecutable } from "../drivers/lightpanda.js";
import {
  buildVerdict,
  DEFAULT_ENGINE_MAP_FILE,
  exactNamePattern,
  features,
  flowSourceSegment,
  hashFlowFile,
  lightpandaSafeFlows,
  normalizeSteps,
  readEngineMap,
  writeEngineMap,
  type EngineMap,
  type EngineName,
  type RunOutcome,
} from "../core/engine-routing.js";

interface ChildResult {
  code: number;
  stdout: string;
  wallMs: number;
}

function runChild(
  args: string[],
  env: Record<string, string>,
  echo: boolean,
): Promise<ChildResult> {
  const t0 = Date.now();
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [process.argv[1]!, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "inherit"],
    });
    let stdout = "";
    child.stdout!.on("data", (d: Buffer) => {
      const s = d.toString();
      stdout += s;
      if (echo) process.stdout.write(s);
    });
    child.on("close", (code) =>
      resolvePromise({ code: code ?? 1, stdout, wallMs: Date.now() - t0 }),
    );
  });
}

interface JsonFlowEvent {
  event?: string;
  name?: string;
  status?: RunOutcome["status"];
  durationMs?: number;
  steps?: Array<{ command?: string; status?: string }>;
  error?: { message?: string };
  platform?: string;
}

function parseEvents(stdout: string): JsonFlowEvent[] {
  const out: JsonFlowEvent[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const e = JSON.parse(line) as JsonFlowEvent;
      if (e.event === "flowPass" || e.event === "flowFail" || e.event === "flowSkip") out.push(e);
    } catch {
      // not an event line
    }
  }
  return out;
}

function takeOpt(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
}

function lightpandaVersion(): string | undefined {
  try {
    const bin = resolveLightpandaExecutable();
    return execFileSync(bin, ["version"], { encoding: "utf8", timeout: 5000 }).trim();
  } catch {
    return undefined;
  }
}

export async function runEnginesCommand(argv: string[]): Promise<number> {
  const sub = argv[0];
  const args = argv.slice(1);
  const cwd = process.cwd();
  const mapPath = resolve(cwd, takeOpt(args, "--map") ?? DEFAULT_ENGINE_MAP_FILE);
  const appBuildId = takeOpt(args, "--app-build-id") ?? process.env["SPANA_APP_BUILD_ID"];

  if (sub === "status") {
    const map = readEngineMap(mapPath);
    if (!map) {
      console.log(`No engine map at ${mapPath}. Run \`spana engines verify\` first.`);
      return 1;
    }
    const { safe, stale } = lightpandaSafeFlows(map, cwd, appBuildId);
    const total = Object.values(map.files).reduce((n, f) => n + Object.keys(f.flows).length, 0);
    console.log(`${safe.length}/${total} flows lightpanda-safe; ${stale.length} stale file(s).`);
    for (const s of stale) console.log(`  stale (re-verify): ${s}`);
    return 0;
  }

  if (sub === "verify") {
    const fromRuns: string[] = [];
    for (let v = takeOpt(args, "--from"); v; v = takeOpt(args, "--from")) fromRuns.push(v);
    const runs =
      fromRuns.length > 0
        ? Math.min(
            ...(["cdp", "lightpanda"] as const).map(
              (e) => fromRuns.filter((f) => f.startsWith(`${e}=`)).length,
            ),
          )
        : Number(takeOpt(args, "--runs") ?? 3);
    const testArgs = args;
    // flow name -> source file
    const listed = await runChild(["list", "--json", ...pickListArgs(testArgs)], {}, false);
    const jsonStart = listed.stdout.search(/^\{/m); // skip banners (dotenv tips contain "{")
    const flows = (
      JSON.parse(listed.stdout.slice(jsonStart)) as {
        flows: Array<{ name: string; sourcePath: string }>;
      }
    ).flows;
    const fileOf = new Map<string, string>();
    for (const f of flows) fileOf.set(f.name, f.sourcePath);

    const outcomes = new Map<string, Record<EngineName, RunOutcome[]>>();
    const wall: Record<EngineName, number[]> = { cdp: [], lightpanda: [] };
    const ingest = (engine: EngineName, stdout: string) => {
      const seen = new Set<string>();
      for (const e of parseEvents(stdout)) {
        if (!e.name || !fileOf.has(e.name)) continue;
        seen.add(e.name);
        const o = outcomes.get(e.name) ?? { cdp: [], lightpanda: [] };
        o[engine].push({
          status: e.status ?? "failed",
          steps: normalizeSteps(e.steps),
          durationMs: e.durationMs ?? 0,
          ...(e.error?.message ? { error: e.error.message.slice(0, 300) } : {}),
        });
        outcomes.set(e.name, o);
      }
      for (const name of fileOf.keys()) {
        if (seen.has(name)) continue;
        const o = outcomes.get(name) ?? { cdp: [], lightpanda: [] };
        o[engine].push({ status: "missing", steps: [], durationMs: 0 });
        outcomes.set(name, o);
      }
    };
    if (fromRuns.length > 0) {
      // Shadow mode over runs that already happened (CI artifacts, benchmark runs).
      for (const spec of fromRuns) {
        const [engine, file] = spec.split("=", 2) as [EngineName, string];
        ingest(engine, readFileSync(resolve(cwd, file), "utf8"));
      }
    } else {
      for (let i = 0; i < runs; i++) {
        for (const engine of ["cdp", "lightpanda"] as EngineName[]) {
          console.error(`[engines verify] run ${i + 1}/${runs} on ${engine}…`);
          const res = await runChild(
            ["test", ...testArgs, "--reporter", "json", "--retries", "0"],
            { SPANA_WEB_ENGINE: engine },
            false,
          );
          wall[engine].push(res.wallMs);
          ingest(engine, res.stdout);
        }
      }
    }
    // Flows that never ran in any run (other projects) are not part of the map.
    for (const [name, o] of outcomes) {
      if ([...o.cdp, ...o.lightpanda].every((r) => r.status === "missing")) outcomes.delete(name);
    }

    const lpVersion = lightpandaVersion();
    const map: EngineMap = {
      version: 1,
      ...(appBuildId ? { appBuildId } : {}),
      ...(lpVersion ? { lightpandaVersion: lpVersion } : {}),
      runsPerEngine: runs,
      files: {},
    };
    const sourceCache = new Map<string, string>();
    for (const [name, o] of outcomes) {
      const abs = resolve(cwd, fileOf.get(name)!);
      const rel = relative(cwd, abs).replaceAll("\\", "/");
      if (!map.files[rel]) {
        map.files[rel] = { ...hashFlowFile(abs, cwd, appBuildId), flows: {} };
      }
      const entry = map.files[rel]!;
      if (!sourceCache.has(abs)) sourceCache.set(abs, safeRead(abs));
      const helperText = entry.files
        .slice(1)
        .map((f) => safeRead(resolve(cwd, f)))
        .join("\n");
      const allSteps = [...o.cdp, ...o.lightpanda].flatMap((r) => r.steps);
      const feats = features(
        flowSourceSegment(sourceCache.get(abs)!, name),
        helperText,
        entry.files.length - 1,
        allSteps,
      );
      entry.flows[name] = buildVerdict(o, feats, runs);
    }
    writeEngineMap(mapPath, map);

    const all = Object.values(map.files).flatMap((f) => Object.entries(f.flows));
    const safe = all.filter(([, v]) => v.verdict === "lightpanda-safe");
    const reasonCount = new Map<string, number>();
    for (const [, v] of all) {
      for (const r of v.reasons) {
        const k = r
          .replace(/@.*$/, "")
          .replace(/:.*$/, (m) => (r.startsWith("static") || r.startsWith("step") ? m : ""));
        reasonCount.set(k, (reasonCount.get(k) ?? 0) + 1);
      }
    }
    console.log(`\nengine map: ${mapPath}`);
    console.log(`${safe.length}/${all.length} flows lightpanda-safe (${runs} runs per engine)`);
    console.log(
      `suite wall per run: chrome ${wall.cdp.map((w) => (w / 1000).toFixed(1)).join(", ")} s; lightpanda ${wall.lightpanda.map((w) => (w / 1000).toFixed(1)).join(", ")} s`,
    );
    for (const [k, n] of [...reasonCount].toSorted((a, b) => b[1] - a[1])) {
      console.log(`  ${String(n).padStart(4)}  ${k}`);
    }
    return 0;
  }

  if (sub === "run") {
    const lpWorkers = takeOpt(args, "--lightpanda-workers");
    const map = readEngineMap(mapPath);
    const { safe, stale } = map
      ? lightpandaSafeFlows(map, cwd, appBuildId)
      : { safe: [], stale: [] };
    if (stale.length > 0) {
      console.error(
        `[engines] ${stale.length} flow file(s) changed since verify: Chrome until re-verified.`,
      );
    }
    if (safe.length === 0) {
      console.error("[engines] no lightpanda-safe flows: running everything on Chrome.");
      return (await runChild(["test", ...args], { SPANA_WEB_ENGINE: "cdp" }, true)).code;
    }
    const pattern = exactNamePattern(safe);
    console.error(`[engines] ${safe.length} flow(s) on Lightpanda, the rest on Chrome.`);
    const lpArgs = withWorkers(["test", ...args, "--grep", pattern], lpWorkers);
    const lp = await runChild(lpArgs, { SPANA_WEB_ENGINE: "lightpanda" }, true);
    const ch = await runChild(
      ["test", ...args, "--grep-invert", pattern],
      { SPANA_WEB_ENGINE: "cdp" },
      true,
    );
    console.error(
      `[engines] lightpanda part ${(lp.wallMs / 1000).toFixed(1)} s (exit ${lp.code}), chrome part ${(ch.wallMs / 1000).toFixed(1)} s (exit ${ch.code})`,
    );
    return lp.code !== 0 ? lp.code : ch.code;
  }

  console.log("usage: spana engines verify|run|status [options] [test args]");
  return 1;
}

function withWorkers(args: string[], workers?: string): string[] {
  if (!workers) return args;
  const i = args.indexOf("--workers");
  if (i >= 0) {
    const copy = [...args];
    copy[i + 1] = workers;
    return copy;
  }
  return [...args, "--workers", workers];
}

function pickListArgs(testArgs: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < testArgs.length; i++) {
    const a = testArgs[i]!;
    if (["--config", "--grep", "--tag", "--platform"].includes(a) && testArgs[i + 1]) {
      out.push(a, testArgs[++i]!);
    } else if (a === "--project" || a === "--workers" || a === "--reporter") {
      i++; // `list` lists every flow; projects are applied by the test runs
    } else if (!a.startsWith("-")) {
      out.push(a);
    }
  }
  return out;
}

function safeRead(abs: string): string {
  try {
    return readFileSync(abs, "utf8");
  } catch {
    return "";
  }
}
