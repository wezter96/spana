#!/usr/bin/env bun
/**
 * Renders the side-by-side race video from two real runs: Playwright and Spana on Blood Browser,
 * same 800 flows, same worker count, a new browser context per flow, one JPEG after every step. Every picture is a frame that run
 * captured, shown at the moment it was captured. Nothing is simulated.
 *
 *   bun video.ts record    run both and keep frames + timeline in .video/
 *   bun video.ts render    draw .video/race.mp4 from the recording
 *   bun video.ts still 9   write one frame (second 9) to .video/still-9.png
 */
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Page } from "@playwright/test";
import { startScaleMatrixServer } from "../scale-matrix/app-server.js";

const here = import.meta.dir;
const work = join(here, ".video");
const matrixDir = resolve(here, "../scale-matrix");
const WORKERS = Number(process.env["BENCH_WORKERS"] ?? 16);
const FPS = 60;

interface Shot {
  /** Milliseconds after the runner process was started. */
  t: number;
  file: string;
  flow: string;
  lane: number;
}
interface Side {
  wallMs: number;
  passed: number;
  shots: Shot[];
}

interface Timeline {
  playwright: Side;
  spana: Side;
  workers: number;
}

/** One line of a Playwright worker's frame log (see `keepFrame` in runners.mjs). */
interface KeptFrame {
  at: number;
  file: string;
  flow: string;
  lane: number;
}
interface FilmstripManifest {
  flows: Array<{
    flowName: string;
    frames: Array<{ framePath: string; command: string; timestampMs: number; deduped: boolean }>;
  }>;
}

function run(cmd: string, args: string[], env: Record<string, string>) {
  return new Promise<{ start: number; wallMs: number; out: string }>((done) => {
    const start = Date.now();
    const child = spawn(cmd, args, { cwd: here, env: { ...process.env, CI: "", ...env } });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    child.on("close", () => done({ start, wallMs: Date.now() - start, out }));
  });
}

async function recordPlaywright(url: string): Promise<Side> {
  const frames = join(work, "playwright");
  mkdirSync(frames, { recursive: true });
  const { start, wallMs, out } = await run(
    "node",
    ["node_modules/@playwright/test/cli.js", "test", "--reporter", "line"],
    {
      BENCH_URL: url,
      BENCH_OUT: join(work, "playwright-out"),
      BENCH_MODE: "fresh",
      BENCH_WORKERS: String(WORKERS),
      BENCH_CAPTURE: "1",
      BENCH_FRAMES_DIR: frames,
    },
  );
  const shots: Shot[] = [];
  for (const name of readdirSync(frames).filter((f) => f.endsWith(".jsonl"))) {
    for (const line of readFileSync(join(frames, name), "utf8").trim().split("\n")) {
      const kept: KeptFrame = JSON.parse(line);
      shots.push({ t: kept.at - start, file: kept.file, flow: kept.flow, lane: kept.lane });
    }
  }
  return {
    wallMs,
    passed: Number(/(\d+) passed/.exec(out)?.[1] ?? 0),
    shots: shots.toSorted((a, b) => a.t - b.t),
  };
}

async function recordSpana(url: string): Promise<Side> {
  const outDir = join(work, "spana");
  const configPath = join(work, "spana.config.mjs");
  const config = {
    apps: { web: { url } },
    flowDir: matrixDir,
    platforms: ["web"],
    defaults: { waitTimeout: 5_000, workers: WORKERS, maxWorkersPerProcess: WORKERS },
    artifacts: {
      outputDir: outDir,
      screenshot: false,
      stepFrames: { enabled: true, mode: "all", format: "jpeg", quality: 70 },
    },
    execution: {
      web: { engine: "blood-browser", headless: true, contextIsolation: "fresh" },
    },
  };
  writeFileSync(configPath, `export default ${JSON.stringify(config)};`);
  const { start, wallMs, out } = await run(
    "bun",
    [
      resolve(here, "../../packages/spana/dist/cli.js"),
      "test",
      join(matrixDir, "scale-matrix.flow.ts"),
      "--config",
      configPath,
      "--reporter",
      "json",
      "--workers",
      String(WORKERS),
      "--filmstrip",
    ],
    {},
  );
  const manifest: FilmstripManifest = JSON.parse(
    readFileSync(join(outDir, "filmstrip-manifest.json"), "utf8"),
  );
  // The manifest times frames from the start of their flow. A frame file is written the moment it
  // arrives, so its modification time gives the flow's start on the wall clock.
  const flows = manifest.flows.map((f) => {
    const first = f.frames.find((x) => !x.deduped);
    const begin = first ? statSync(join(outDir, first.framePath)).mtimeMs - first.timestampMs : 0;
    const times = f.frames.map((x) => begin + x.timestampMs - start);
    return { name: f.flowName, frames: f.frames, times };
  });
  const laneEnds = Array.from({ length: WORKERS }, () => 0);
  const shots: Shot[] = [];
  for (const f of flows.toSorted((a, b) => (a.times[0] ?? 0) - (b.times[0] ?? 0))) {
    const lane = laneEnds.indexOf(Math.min(...laneEnds));
    laneEnds[lane] = f.times.at(-1) ?? 0;
    for (const [i, frame] of f.frames.entries()) {
      // Spana also films the two launch steps of a flow. Playwright does not film `goto`, so only
      // the 14,640 steps that both sides have are counted.
      if (frame.command === "launch") continue;
      shots.push({ t: f.times[i] ?? 0, file: join(outDir, frame.framePath), flow: f.name, lane });
    }
  }
  return {
    wallMs,
    passed: out.split('"status":"passed"').length - 1 >= 800 ? manifest.flows.length : 0,
    shots: shots.toSorted((a, b) => a.t - b.t),
  };
}

async function record() {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  const server = await startScaleMatrixServer();
  try {
    const playwright = await recordPlaywright(server.url);
    server.emulator.reset();
    const spana = await recordSpana(server.url);
    writeFileSync(
      join(work, "timeline.json"),
      JSON.stringify({ playwright, spana, workers: WORKERS }),
    );
    for (const [name, side] of Object.entries({ playwright, spana })) {
      console.log(
        `${name}: ${side.wallMs} ms, ${side.passed} flows, ${side.shots.length} steps, first ${Math.round(side.shots[0]?.t ?? 0)} ms, last ${Math.round(side.shots.at(-1)?.t ?? 0)} ms`,
      );
    }
  } finally {
    await server.close();
  }
}

const INTRO = 2.4;
const HOLD_AFTER_WIN = 2.2;
const FAST = 10;
const OUTRO = 5;

function loadTimeline() {
  const { playwright, spana, workers }: Timeline = JSON.parse(
    readFileSync(join(work, "timeline.json"), "utf8"),
  );
  const fastFrom = spana.wallMs / 1000 + HOLD_AFTER_WIN;
  const raceVideoSeconds = fastFrom + (playwright.wallMs / 1000 - fastFrom) / FAST;
  return { playwright, spana, workers, fastFrom, duration: INTRO + raceVideoSeconds + OUTRO };
}

/**
 * Pictures of the large view: those of the first worker, without the ones that would make it flip
 * between light and dark more than twice per second. Counters and small views keep every picture.
 */
async function calmShots(side: Side, name: string): Promise<Shot[]> {
  const shots = side.shots.filter((s) => s.lane === 0);
  const list = join(work, `${name}-main.txt`);
  const luma = join(work, `${name}-main.gray`);
  writeFileSync(list, shots.map((s) => `file '${s.file}'\nduration 0.04\n`).join(""));
  const args = `-y -loglevel error -f concat -safe 0 -i ${list} -vf scale=1:1:flags=area,format=gray -fps_mode passthrough -f rawvideo ${luma}`;
  const res = await run("ffmpeg", args.split(" "), {});
  const values = readFileSync(luma);
  if (values.length < shots.length) throw new Error(`ffmpeg read too few frames: ${res.out}`);
  let light = false;
  let flippedAt = -Infinity;
  return shots.filter((s, i) => {
    const isLight = (values[i] ?? 0) > 110;
    if (isLight === light) return true;
    if (s.t - flippedAt < 500) return false;
    light = isLight;
    flippedAt = s.t;
    return true;
  });
}

let mainShots: Promise<Shot[][]> | undefined;

async function openStage(page: Page) {
  const { playwright, spana, workers, fastFrom } = loadTimeline();
  await page.goto(pathToFileURL(join(here, "video.html")).href);
  const data = {
    sides: [playwright, spana],
    main: await (mainShots ??= Promise.all([
      calmShots(playwright, "playwright"),
      calmShots(spana, "spana"),
    ])),
    fastFrom,
    fast: FAST,
    intro: INTRO,
    workers,
  };
  await page.evaluate(`load(${JSON.stringify(data)})`);
}

const seek = (page: Page, seconds: number) => page.evaluate(`seek(${seconds})`);

async function still(seconds: number) {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  await openStage(page);
  await seek(page, seconds);
  await page.screenshot({ path: join(work, `still-${seconds}.png`) });
  await browser.close();
}

async function render() {
  const total = Math.ceil(loadTimeline().duration * FPS);
  const out = join(work, "render");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  let next = 0;
  await Promise.all(
    Array.from({ length: 10 }, async () => {
      const browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
      await openStage(page);
      while (next < total) {
        const i = next++;
        await seek(page, i / FPS);
        await page.screenshot({
          path: join(out, `${String(i).padStart(5, "0")}.jpg`),
          type: "jpeg",
          quality: 95,
        });
      }
      await browser.close();
    }),
  );
  const mp4 = join(work, "race.mp4");
  const args = `-y -loglevel error -framerate ${FPS} -i ${join(out, "%05d.jpg")} -c:v libx264 -preset medium -crf 18 -pix_fmt yuv420p -movflags +faststart ${mp4}`;
  const res = await run("ffmpeg", args.split(" "), {});
  if (!existsSync(mp4)) throw new Error(`ffmpeg failed: ${res.out}`);
  rmSync(out, { recursive: true, force: true });
  console.log(`${mp4}  ${total} frames, ${(total / FPS).toFixed(1)} s`);
}

const [command, arg] = process.argv.slice(2);
if (command === "record") await record();
else if (command === "render") await render();
else if (command === "still") await still(Number(arg ?? 0));
else console.log("usage: bun video.ts record | render | still <seconds>");
