// Run with Node after building the CLI and embedding Studio. Requires Chromium and ffmpeg.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const cwd = await mkdtemp(join(tmpdir(), "studio-"));
const listen = async (server) => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
};
const fixture = createServer((_req, res) => {
  res.setHeader("Content-Type", "text/html");
  res.end("<main><button onclick=\"this.id='done'\">Add</button></main>");
});
let studio, browser;
try {
  const url = "http://127.0.0.1:" + (await listen(fixture));
  const reserve = createServer();
  const port = await listen(reserve);
  reserve.close();
  await mkdir(join(cwd, "flows"));
  await writeFile(
    join(cwd, "custom.ts"),
    "export default " +
      JSON.stringify({
        flowDir: "./flows",
        projects: [{ name: "chromium", platform: "web", browser: "chromium" }],
        apps: { web: { url } },
        execution: { web: { engine: "cdp", headless: true } },
        artifacts: { outputDir: "./my results" },
      }),
  );
  await writeFile(
    join(cwd, "flows/example.flow.ts"),
    `
 import {flow,byCss} from ${JSON.stringify(join(dist, "index.js"))};
 export default ["Add (1)+","Add (1)+ extra","Other"].map(name=>flow(name,{tags:["smoke"]},async({app,expect})=>{
   await app.openLink("${url}/");
   await app.tap(byCss("button"));
   await expect(byCss("#done")).toBeVisible();
   if(name==="Other")throw new Error("Intentional smoke failure");
 }));`,
  );
  studio = spawn(
    "bun",
    [
      join(dist, "cli.js"),
      "test",
      "--ui",
      "--no-open",
      "--config",
      "custom.ts",
      "--port",
      String(port),
    ],
    { cwd, stdio: ["ignore", "pipe", "inherit"] },
  );
  const ready = once(studio.stdout, "data", { signal: AbortSignal.timeout(15000) });
  browser = await chromium.launch();
  await ready;
  const page = await browser.newPage();
  page.setDefaultTimeout(15000);
  let traces = 0;
  page.on("request", (r) => {
    if (r.url().endsWith("/trace.json")) traces++;
  });
  await page.goto("http://127.0.0.1:" + port + "/#runner");
  const click = (name) => page.getByRole("button", { name, exact: true }).click();
  const rows = page.locator('[data-testid^="studio-runner-result-"][data-testid$="-toggle"]');
  await click("Run Add (1)+");
  await page.getByText("1 passed", { exact: true }).waitFor();
  assert.equal(await rows.count(), 1);
  assert.equal(traces, 0);
  await rows.first().click();
  await page.waitForFunction(() => document.querySelector("video")?.readyState >= 2);
  const download = page.waitForEvent("download");
  await page.getByText("Download trace").click();
  await page.locator('input[type="file"]').setInputFiles(await (await download).path());
  await page.locator("dialog[open]").getByRole("button", { name: /tap/ }).first().click();
  await page.locator('dialog[open] iframe[sandbox=""]').waitFor();
  await page
    .locator("dialog[open]")
    .getByRole("button", { name: "Step frame", exact: true })
    .click();
  await page.locator('dialog[open] img[alt="tap"]').waitFor();
  await page.keyboard.press("Escape");
  await click("Run all");
  await page.getByText("2 passed", { exact: true }).waitFor();
  await page.getByText("1 failed", { exact: true }).waitFor();
  assert.equal(await rows.count(), 3);
  await click("Re-run Failed");
  await page.getByRole("button", { name: "Re-run Failed" }).waitFor();
  await page.waitForFunction(
    () =>
      document.querySelectorAll('[data-testid^="studio-runner-result-"][data-testid$="-toggle"]')
        .length === 1,
  );
  assert.match(await rows.innerText(), /Other/);
  await page.locator('[data-testid="studio-runner-flow-checkbox-other"]').uncheck();
  await click("Run selected (2)");
  await page.getByText("2 passed", { exact: true }).waitFor();
  assert.equal(await rows.count(), 2);
  console.log("Studio playback, trace import, run all, failed retry and selection passed");
} finally {
  await browser?.close();
  if (studio?.kill()) await once(studio, "exit");
  fixture.close();
  await rm(cwd, { recursive: true, force: true });
}
