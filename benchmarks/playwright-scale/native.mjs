// Sweep Blood Browser process counts with the built CLI. Include process startup and teardown.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startScaleMatrixServer } from "../scale-matrix/app-server.ts";

const [mode = "fresh", count = "3", concurrency = "16"] = process.argv.slice(2);
const rounds = Number(count);
const workers = Number(concurrency);
if (
  !["fresh", "hydrated"].includes(mode) ||
  ![rounds, workers].every((n) => Number.isSafeInteger(n) && n > 0)
) {
  throw new Error("Usage: bun native.mjs fresh|hydrated [rounds] [workers]");
}
const matrix = resolve(import.meta.dir, "../scale-matrix");
const cli = resolve(import.meta.dir, "../../packages/spana/dist/cli.js");
const profiles = [8, 4, 2];
const server = await startScaleMatrixServer();
try {
  for (let round = 0; round < rounds; round++) {
    for (let offset = 0; offset < profiles.length; offset++) {
      const maxContextsPerBrowser = profiles[(round + offset) % profiles.length];
      server.emulator.reset();
      for (let i = 0; i < workers; i++) server.emulator.reset("w" + i);
      const dir = mkdtempSync(join(tmpdir(), "spana-sharding-"));
      try {
        const config = {
          apps: { web: { url: server.url + "/?state=empty" } },
          flowDir: matrix,
          platforms: ["web"],
          defaults: { waitTimeout: 5000, workers, maxWorkersPerProcess: workers },
          artifacts: { outputDir: join(dir, "out"), screenshot: false },
          execution: {
            web: {
              engine: "blood-browser",
              headless: true,
              contextIsolation: mode,
              freshContextPerFlow: true,
              maxContextsPerBrowser,
            },
          },
        };
        const path = join(dir, "config.mjs");
        writeFileSync(path, "export default " + JSON.stringify(config));
        const load = loadavg()[0];
        const start = performance.now();
        const child = Bun.spawn(
          [
            "bun",
            cli,
            "test",
            join(matrix, "scale-matrix.flow.ts"),
            "--config",
            path,
            "--reporter",
            "json",
            "--workers",
            String(workers),
          ],
          {
            cwd: import.meta.dir,
            env: { ...process.env, CI: "" },
            stdout: "pipe",
            stderr: "inherit",
          },
        );
        const stdout = await new Response(child.stdout).text();
        const code = await child.exited;
        const wallMs = Math.round(performance.now() - start);
        const line = stdout
          .split("\n")
          .findLast((l) => l.startsWith("{") && l.includes('"results"'));
        if (code || !line) throw new Error("Spana failed: " + stdout.slice(-500));
        const { results } = JSON.parse(line);
        const passed = results.filter((r) => r.status === "passed").length;
        const steps = results.reduce((n, r) => n + r.steps.length, 0);
        if (results.length !== 800 || passed !== 800 || steps !== 16240)
          throw new Error("Incomplete matrix");
        console.log(
          JSON.stringify({
            round,
            mode,
            workers,
            maxContextsPerBrowser,
            passed,
            steps,
            load,
            wallMs,
          }),
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
} finally {
  await server.close();
}
