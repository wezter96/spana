import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTestCommandWithResult } from "../cli/test-command.js";
import { isRecord } from "../core/type-guards.js";
import { formatWebPerfFixBrief, type WebPerfReport } from "./web-perf.js";

function isWebPerfReport(value: unknown): value is WebPerfReport {
  return (
    isRecord(value) &&
    typeof value["generatedAt"] === "string" &&
    isRecord(value["budgets"]) &&
    isRecord(value["totals"]) &&
    Array.isArray(value["routes"]) &&
    Array.isArray(value["issues"]) &&
    Array.isArray(value["snapshots"])
  );
}

describe("spana test --profile end-to-end in real Chromium", () => {
  let server: Server;
  let baseUrl = "";
  let workDir = "";

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), "spana-web-perf-e2e-"));
    server = createServer((req, res) => {
      if (req.url === "/api/slow") {
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        }, 60);
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html>
        <html>
          <body>
            <h1 data-testid="hero">Performance Smoke</h1>
            <button data-testid="go">Go</button>
            <script>
              const go = document.querySelector('button');
              go.onclick = () => fetch('/api/slow').then(r => r.json()).then(() => {
                go.textContent = 'Loaded';
              });
            </script>
          </body>
        </html>`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(() => {
    server.close();
    rmSync(workDir, { recursive: true, force: true });
  });

  test("collects real PerformanceObserver vitals, writes perf-report.json, and generates a fix brief", async () => {
    const flowPath = join(workDir, "perf-smoke.flow.ts");
    const reportPath = join(workDir, "perf-report.json");
    const configPath = join(workDir, "spana.config.ts");

    writeFileSync(
      configPath,
      `export default {
        apps: { web: { url: ${JSON.stringify(baseUrl)} } },
        execution: { web: { engine: "cdp", headless: true } },
        profiling: {
          enabled: true,
          outputPath: ${JSON.stringify(reportPath)},
          budgets: { slowApiMs: 20, domNodeCount: 5 },
        },
      };`,
    );

    writeFileSync(
      flowPath,
      `import { flow } from ${JSON.stringify(join(import.meta.dir, "../index.ts"))};
      export default flow("perf smoke", async ({ app, expect }) => {
        await expect({ testID: "hero" }).toBeVisible();
        // Listen before the tap: waitForResponse only sees responses that arrive after it starts.
        await Promise.all([app.waitForResponse("/api/slow"), app.tap({ testID: "go" })]);
        // The page records the request's timing only once the body has arrived.
        await expect({ testID: "go" }).toHaveText("Loaded");
      });`,
    );

    const res = await runTestCommandWithResult({
      platforms: ["web"],
      configPath,
      flowPath,
      profile: true,
      workers: 1,
    });

    expect(res.success).toBe(true);
    const rawReport: unknown = JSON.parse(readFileSync(reportPath, "utf-8"));
    expect(isWebPerfReport(rawReport)).toBe(true);
    if (!isWebPerfReport(rawReport)) return;
    const report = rawReport;
    expect(report.totals.snapshots).toBe(1);
    expect(report.routes).toHaveLength(1);
    expect(report.routes[0]?.route).toBe("/");
    expect(report.snapshots[0]?.domNodeCount).toBeGreaterThan(5);
    expect(report.issues.some((i) => i.category === "dom-size")).toBe(true);
    expect(report.issues.some((i) => i.category === "slow-api")).toBe(true);

    const brief = formatWebPerfFixBrief(report);
    expect(brief).toContain("Spana Web App Performance Fix Brief");
    expect(brief).toContain("/api/slow");
  });
});
