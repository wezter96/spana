import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import http from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTestCommandWithResult } from "../cli/test-command.js";

// Speed lab 5 (lingo, spana 0.28.0): `--shard i/N` was ignored when the config has `projects`
// (`--project chromium`), so every shard ran every flow. Shards must partition the flows of all
// selected projects, each flow exactly once; a setup project the selected ones depend on runs on
// every shard that has flows.

let server: http.Server;
let base = "";
let dir = "";
const spanaEntry = join(import.meta.dir, "..", "index.ts");

const writeFlow = (file: string, name: string) =>
  writeFileSync(
    join(dir, "flows", file),
    `import { flow } from ${JSON.stringify(spanaEntry)};
import { appendFileSync } from "node:fs";
export default flow(${JSON.stringify(name)}, async () => {
  appendFileSync(${JSON.stringify(join(dir, "starts"))}, ${JSON.stringify(name + "\n")});
});\n`,
  );

beforeAll(async () => {
  server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>shard</title><p>ok</p>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");
  base = `http://127.0.0.1:${addr.port}`;
  dir = mkdtempSync(join(tmpdir(), "spana-project-shard-"));
  mkdirSync(join(dir, "flows"));
  writeFlow("setup.flow.ts", "setup");
  for (let i = 1; i <= 7; i++) writeFlow(`a-${i}.flow.ts`, `a${i}`);
  for (let i = 1; i <= 5; i++) writeFlow(`b-${i}.flow.ts`, `b${i}`);
  writeFileSync(
    join(dir, "spana.config.ts"),
    `export default {
  flowDir: "./flows",
  platforms: ["web"],
  apps: { web: { url: ${JSON.stringify(base)} } },
  execution: { web: { engine: "cdp", headless: true } },
  defaults: { workers: 1 },
  projects: [
    { name: "setup", testMatch: ["setup.flow.ts"] },
    { name: "a", testMatch: ["a-*.flow.ts"], dependencies: ["setup"] },
    { name: "b", testMatch: ["b-*.flow.ts"], dependencies: ["setup"] },
  ],
};\n`,
  );
});

afterAll(() => {
  server?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function runShards(total: number, projects?: string[]) {
  const perShard: string[][] = [];
  for (let current = 1; current <= total; current++) {
    const result = await runTestCommandWithResult({
      platforms: [],
      cwd: dir,
      quiet: true,
      reporter: "json",
      projects,
      shard: { current, total },
    });
    expect(result.success).toBe(true);
    perShard.push(result.results.map((r) => r.name));
  }
  return perShard;
}

describe("0.29: --shard with projects", () => {
  test("--project a --shard i/3 runs each of a's flows on exactly one shard", async () => {
    const perShard = await runShards(3, ["a"]);
    const flows = perShard.flat().filter((n) => n !== "setup");
    expect(flows.toSorted()).toEqual(["a1", "a2", "a3", "a4", "a5", "a6", "a7"]);
    for (const names of perShard) {
      expect(names.filter((n) => n !== "setup").length).toBeGreaterThan(0);
      // the dependency still runs before this shard's flows
      expect(names[0]).toBe("setup");
    }
  });

  test("all projects --shard i/4 partition a and b together, each flow exactly once", async () => {
    const perShard = await runShards(4);
    const flows = perShard.flat().filter((n) => n !== "setup");
    expect(flows.toSorted()).toEqual([
      "a1",
      "a2",
      "a3",
      "a4",
      "a5",
      "a6",
      "a7",
      "b1",
      "b2",
      "b3",
      "b4",
      "b5",
    ]);
    for (const names of perShard) expect(names.filter((n) => n !== "setup").length).toBe(3);
  });
});

test("a shared project wave gives long jobs the first slot after setup", async () => {
  writeFileSync(join(dir, "starts"), "");
  writeFileSync(join(dir, "durations.json"), JSON.stringify({ b5: 5000, a2: 1000 }));
  const result = await runTestCommandWithResult({
    cwd: dir,
    platforms: ["web"],
    timingsFile: "durations.json",
    workers: 1,
    quiet: true,
  });
  expect(result.success).toBe(true);
  expect(readFileSync(join(dir, "starts"), "utf8").split("\n").slice(0, 3)).toEqual([
    "setup",
    "b5",
    "a2",
  ]);
});
