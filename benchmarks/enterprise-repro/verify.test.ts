import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import crossPlatform from "../cross-platform-suite/results.json";
import { bloodBrowserVersion } from "../playwright-scale/blood-version.js";
import visualGpu from "../visual-gpu/results.json";
import { repoRoot } from "./provenance.js";
import {
  checkCrossPlatform,
  checkCrossPlatformRun,
  checkRunRecord,
  checkScaleRun,
  checkVisualGpu,
} from "./verify.js";

const read = (path: string) => Bun.file(resolve(repoRoot, path)).text();

test("the recorded results are consistent", () => {
  expect(checkCrossPlatform(crossPlatform)).toEqual([]);
  expect(checkVisualGpu(visualGpu)).toEqual([]);
});

describe("tampered results are reported", () => {
  test("cross-platform: a median, a pass count and a quoted ratio", () => {
    const data = structuredClone(crossPlatform);
    const [spana, playwright] = data.web40Flows.linuxX64["1w"];
    const agent = data.android6ComposeFlows.darwinArm64.rows[1];
    if (!spana || !playwright || !agent) throw new Error("Expected recorded rows");
    spana.medianMs -= 100;
    playwright.passed = "39/40";
    agent.note = agent.note.replace("5.07x", "9.99x");
    expect(checkCrossPlatform(data)).toEqual([
      expect.stringContaining("recorded median 2312, runs give 2412"),
      expect.stringContaining("not every flow passed"),
      expect.stringContaining("note says 9.99x, medians give 5.07x"),
    ]);
  });

  test("visual-gpu: provenance, a missing backend row and per-frame arithmetic", () => {
    const data = structuredClone(visualGpu);
    data.provenance.gitSha = "unknown";
    const [dropped] = data.batches.splice(0, 1);
    const [row] = data.batches;
    if (!dropped || !row) throw new Error("Expected recorded rows");
    row.perFrameMs += 1;
    expect(checkVisualGpu(data)).toEqual([
      "provenance.gitSha is not a commit",
      `${row.id}: perFrameMs is not median / frames`,
      `${dropped.id} ${dropped.changedRatio}: row is missing`,
    ]);
  });

  test("a harness that exits 0 with failed runs, and empty files", () => {
    const failed = { suites: { web: [{ label: "Spana", ok: false, runs: [] }] } };
    expect(checkCrossPlatformRun(failed)).toEqual(["Spana: failed"]);
    expect(checkScaleRun({ variants: [{ id: "sp-fresh-16", cleanRuns: "2/3" }] })).toEqual([
      "sp-fresh-16: 2/3 clean runs",
    ]);
    for (const check of [
      checkCrossPlatform,
      checkCrossPlatformRun,
      checkRunRecord,
      checkScaleRun,
      checkVisualGpu,
    ]) {
      expect(check({})).not.toEqual([]);
    }
  });
});

describe("run.ts --dry-run", () => {
  const spawn = (suite: string) =>
    Bun.spawnSync(["bun", join(import.meta.dir, "run.ts"), `--suite=${suite}`, "--dry-run"]);
  let all: ReturnType<typeof spawn>;
  let unknown: ReturnType<typeof spawn>;
  beforeAll(() => {
    all = spawn("all");
    unknown = spawn("nope");
  }, 30_000);

  test("plans every suite and starts none", () => {
    expect(all.exitCode).toBe(0);
    const record: unknown = JSON.parse(all.stdout.toString());
    expect(checkRunRecord(record)).toEqual([]);
    expect(record).toMatchObject({
      dryRun: true,
      suites: [{ suite: "visual-gpu" }, { suite: "scale" }, { suite: "cross-platform" }],
    });
  });

  test("refuses an unknown suite", () => {
    expect(unknown.exitCode).toBe(2);
  });
});

describe("Blood Browser version", () => {
  const dir = mkdtempSync(join(tmpdir(), "spana-blood-version-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const fake = (name: string, body: string) => {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  };

  test("comes from the binary, or is unknown", () => {
    expect(bloodBrowserVersion(fake("good", "echo blood-browser 0.1.12"))).toBe("0.1.12");
    expect(bloodBrowserVersion(fake("silent", "exit 0"))).toBe("unknown");
    expect(bloodBrowserVersion(fake("broken", "exit 3"))).toBe("unknown");
    expect(bloodBrowserVersion(join(dir, "missing"))).toBe("unknown");
  });
});

describe("published figures match the recordings", () => {
  const ms = (n: number) => `${n.toLocaleString("en-US")} ms`;

  test("Android table in the enterprise guide", async () => {
    const guide = await read("benchmarks/enterprise-repro/README.md");
    const rows = crossPlatform.android6ComposeFlows.darwinArm64.rows;
    for (const name of [
      "Spana Android Lean Agent (AVD sokhem35, warm)",
      "Spana Android Lean Agent (AVD sokhem35)",
      "Spana Android Direct UiAutomator2 (AVD sokhem35)",
      "WebdriverIO + Appium UiAutomator2 (AVD sokhem35)",
    ]) {
      const row = rows.find(({ runner }) => runner === name);
      if (!row) throw new Error(`Missing ${name}`);
      expect(guide).toContain(ms(row.medianMs));
    }
  });

  test("visual diff tables", async () => {
    const page = await read("benchmarks/visual-gpu/README.md");
    const guide = await read("benchmarks/enterprise-repro/README.md");
    for (const { id, changedRatio, medianMs, perFrameMs } of visualGpu.batches) {
      const row = `| \`${id}\` | ${changedRatio * 100}% | ${medianMs.toFixed(2)} ms | ${perFrameMs.toFixed(3)} ms |`;
      expect(page.replaceAll(/ +/g, " ")).toContain(row);
      expect(guide).toContain(`${medianMs.toFixed(2)} ms`);
    }
    for (const { frames, changedRatio, medianMs, perFrameMs } of visualGpu.metalKernel) {
      const row = `| ${frames} | ${changedRatio * 100}% | ${medianMs.toFixed(2)} ms | ${perFrameMs.toFixed(3)} ms |`;
      expect(page.replaceAll(/ +/g, " ")).toContain(row);
    }
  });

  test("Playwright comparison page", async () => {
    const page = await read("apps/docs/src/content/docs/compare/spana-vs-playwright.md");
    for (const host of [crossPlatform.web40Flows.linuxX64, crossPlatform.web40Flows.darwinArm64]) {
      for (const name of [
        "Spana CDP (fresh)",
        "Spana CDP (hot-cache)",
        "Spana CDP (hydrated)",
        "Playwright Test",
      ]) {
        for (const rows of [host["1w"], host["4w"]]) {
          const row = rows.find(({ runner }) => runner === name);
          if (!row) throw new Error(`Missing ${name}`);
          expect(page).toContain(ms(row.medianMs));
        }
      }
    }
  });
});
