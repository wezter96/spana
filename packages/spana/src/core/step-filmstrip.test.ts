import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Effect } from "effect";
import { PNG } from "pngjs";
import {
  annotateFrameNative,
  fingerprintPngNative,
  isNativeAcceleratorActive,
} from "./native-accel.js";
import {
  createStepFilmstripRecorder,
  formatStepHudLabel,
  writeSuiteFilmstrip,
} from "./step-filmstrip.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { uncheckedCast } from "./unchecked-generic.js";

function makeSolidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const png = new PNG({ width, height });
  for (let i = 0; i < width * height; i++) {
    const idx = i * 4;
    png.data[idx] = rgb[0];
    png.data[idx + 1] = rgb[1];
    png.data[idx + 2] = rgb[2];
    png.data[idx + 3] = 255;
  }
  return PNG.sync.write(png);
}

function makeFrameDriver(frames: Uint8Array[]): RawDriverService {
  let cursor = 0;
  return {
    dumpHierarchy: Effect.succeed("{}"),
    tapAtCoordinate: () => Effect.void,
    doubleTapAtCoordinate: () => Effect.void,
    longPressAtCoordinate: () => Effect.void,
    swipe: () => Effect.void,
    inputText: () => Effect.void,
    pressKey: () => Effect.void,
    hideKeyboard: Effect.void,
    evaluate: () => Effect.succeed(uncheckedCast(undefined)),
    takeScreenshot: Effect.sync(() => {
      const f = frames[Math.min(cursor, frames.length - 1)] ?? new Uint8Array();
      cursor++;
      return f;
    }),
    takeFastFrame: () =>
      Effect.sync(() => {
        const f = frames[Math.min(cursor, frames.length - 1)] ?? new Uint8Array();
        cursor++;
        return f;
      }),
    getDeviceInfo: Effect.succeed({
      platform: "web",
      deviceId: "film",
      name: "Film",
      isEmulator: true,
      screenWidth: 160,
      screenHeight: 90,
      driverType: "cdp",
    }),
    launchApp: () => Effect.void,
    stopApp: () => Effect.void,
    killApp: () => Effect.void,
    clearAppState: () => Effect.void,
    openLink: () => Effect.void,
    back: Effect.void,
  };
}

describe("Native Rust filmstrip helpers & step filmstrip recorder", () => {
  test.skipIf(!isNativeAcceleratorActive())(
    "loads native Rust libspana_native accelerator with fingerprint & annotate symbols",
    () => {
      const png = makeSolidPng(160, 90, [20, 24, 32]);
      const fp1 = fingerprintPngNative(png);
      const fp2 = fingerprintPngNative(png);
      expect(fp1).not.toBeNull();
      expect(fp1?.fnv64).toBe(fp2?.fnv64);
      expect(fp1?.dhash64).toBe(fp2?.dhash64);

      const annotated = annotateFrameNative(png, "Spana / Step 001  Visible: title", true, 80, 45);
      expect(annotated).not.toBeNull();
      if (!annotated) throw new Error("Expected native annotated PNG buffer");
      const decoded = PNG.sync.read(annotated);
      expect(decoded.width).toBe(160);
      expect(decoded.height).toBe(90 + 36);
    },
  );

  test("formats crisp Profound-style HUD labels", () => {
    expect(formatStepHudLabel("tap", { testID: "cm-title" })).toBe("Click: cm-title");
    expect(formatStepHudLabel("expect.toBeVisible", { testID: "cm-title" })).toBe(
      "Visible: cm-title",
    );
    expect(formatStepHudLabel("fill", { label: "Search" })).toBe("Fill: Search");
    expect(formatStepHudLabel("openLink", "/context")).toBe("Navigate: /context");
  });

  test("keeps hostile platform names inside the filmstrip output directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-filmstrip-path-"));
    try {
      const outputDir = join(dir, "output");
      const recorder = createStepFilmstripRecorder(
        makeFrameDriver([makeSolidPng(4, 4, [1, 2, 3])]),
        outputDir,
        { enabled: true, mode: "all", format: "png" },
        "checkout",
        "../../../../outside",
      );

      await recorder.capture({
        stepIndex: 1,
        command: "tap",
        status: "passed",
        durationMs: 1,
        isAction: true,
      });
      const entries = await recorder.flush();
      const framePath = entries[0]?.framePath;
      if (!framePath) throw new Error("expected captured frame");

      expect(relative(outputDir, framePath).startsWith("..")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("captures actions & assertions, deduplicates identical frames, annotates, diffs, and writes filmstrip.html", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-filmstrip-test-"));
    try {
      const f1 = makeSolidPng(160, 90, [15, 20, 28]);
      const f2 = makeSolidPng(160, 90, [40, 120, 220]);
      const driver = makeFrameDriver([f1, f1, f2]);

      const recorder = createStepFilmstripRecorder(
        driver,
        dir,
        {
          enabled: true,
          mode: "all",
          format: "png",
          deduplicate: true,
          annotate: true,
          visualDiff: true,
          baselinesDir: join(dir, "baselines"),
          appLabel: "TestApp",
        },
        "Context Manager #000",
        "web",
      );

      await recorder.capture({
        stepIndex: 1,
        command: "tap",
        selector: { testID: "cm-tab", point: { x: 80, y: 40 } },
        status: "passed",
        durationMs: 12,
        isAction: true,
      });
      await recorder.capture({
        stepIndex: 2,
        command: "expect.toBeVisible",
        selector: { testID: "cm-title" },
        status: "passed",
        durationMs: 3,
        isAction: false,
      });
      await recorder.capture({
        stepIndex: 3,
        command: "tap",
        selector: { testID: "cm-add" },
        status: "passed",
        durationMs: 15,
        isAction: true,
      });

      const entries = await recorder.flush();
      expect(entries).toHaveLength(3);
      expect(entries[0]?.deduped).toBe(false);
      expect(entries[1]?.deduped).toBe(true);
      expect(entries[1]?.framePath).toBe(entries[0]?.framePath ?? "");
      expect(entries[2]?.deduped).toBe(false);
      expect(entries[0]?.visualDiff?.matched).toBe(true);
      expect(existsSync(entries[0]?.framePath ?? "")).toBe(true);

      const written = await writeSuiteFilmstrip(
        [
          {
            name: "Context Manager #000",
            platform: "web",
            status: "passed",
            durationMs: 30,
            stepFrames: entries,
          },
        ],
        dir,
        { appLabel: "TestApp" },
      );
      expect(written).not.toBeNull();
      expect(existsSync(written?.manifestPath ?? "")).toBe(true);
      expect(existsSync(written?.htmlPath ?? "")).toBe(true);
      const html = readFileSync(written?.htmlPath ?? "", "utf8");
      expect(html).toContain("Visible: cm-title");
      expect(html).toContain("TestApp");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
