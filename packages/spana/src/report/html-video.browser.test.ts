import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Browser } from "playwright-core";
import { createHtmlReporter } from "./html.js";

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser.close();
});

test("report steps seek a real video and follow video time with and without an offset", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spana-report-video-"));
  try {
    const source = await browser.newPage({
      recordVideo: { dir, size: { width: 160, height: 90 } },
    });
    const recording = source.video();
    if (!recording) throw new Error("Expected Chromium recording");
    await source.setContent("<h1>Recording</h1>");
    await source.evaluate("new Promise(resolve => setTimeout(resolve, 900))");
    await source.close();
    const videoPath = await recording.path();
    const results = [200, undefined].map((videoOffsetMs, i) => {
      const path = join(dir, i + "-playback.json");
      const name = "recording " + i;
      writeFileSync(
        path,
        JSON.stringify({
          version: 1,
          flowName: name,
          platform: "web",
          startedAtIso: new Date().toISOString(),
          durationMs: 900,
          videoPath,
          videoOffsetMs,
          frames: i ? [] : [{ timestampMs: 0, mimeType: "image/png", dataBase64: "AA==" }],
          steps: [0, 500, 350, 500].map((startedAtMs, index) => ({
            index,
            command: index === 2 ? "step(group)" : "tap",
            startedAtMs,
            durationMs: 100,
            status: "passed",
          })),
        }),
      );
      return {
        name,
        platform: "web" as const,
        status: "passed" as const,
        durationMs: 900,
        attachments: [{ name: "playback", path, contentType: "application/json" }],
      };
    });
    createHtmlReporter(dir).onRunComplete({
      total: 2,
      passed: 2,
      failed: 0,
      skipped: 0,
      flaky: 0,
      durationMs: 1800,
      platforms: ["web"],
      results,
    });
    const page = await browser.newPage();
    await page.goto(pathToFileURL(join(dir, "report.html")).href);
    await page.waitForFunction(
      "document.querySelectorAll('video').length === 2 && Array.from(document.querySelectorAll('video')).every(v=>v.readyState >= 1)",
    );
    for (const [index, target] of [0.3, 0.5].entries()) {
      const widget = page.locator(".playback[id]").nth(index);
      const first = widget.locator('[data-step-idx="0"]');
      const second = widget.locator('[data-step-idx="1"]');
      const player = widget.locator("video");
      await second.dispatchEvent("click");
      expect(await player.evaluate((video) => Reflect.get(video, "currentTime"))).toBeCloseTo(
        target,
        2,
      );
      await player.dispatchEvent("timeupdate");
      expect(await second.getAttribute("class")).toContain("active");
      expect(await widget.locator('[data-step-idx="3"]').getAttribute("class")).not.toContain(
        "active",
      );
      await player.evaluate((video) => Reflect.set(video, "currentTime", 0.05));
      await player.dispatchEvent("timeupdate");
      expect(await first.getAttribute("class")).toContain("active");
      expect(await second.getAttribute("class")).not.toContain("active");
      await first.dispatchEvent("click");
      expect(await player.evaluate((video) => Reflect.get(video, "currentTime"))).toBe(0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
