import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTestCommandWithResult } from "../cli/test-command.js";
import { selectShardFlows } from "../cli/shard-plan.js";

test("weighted CLI plans partition project instances and reject drift before startup", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "spana-weighted-"));
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response("<title>ready</title>", { headers: { "Content-Type": "text/html" } }),
  });
  try {
    mkdirSync(join(cwd, "flows"));
    const entry = join(import.meta.dir, "..", "index.ts");
    for (const name of ["first", "second", "third"]) {
      writeFileSync(
        join(cwd, "flows", name + ".flow.ts"),
        `import {flow} from ${JSON.stringify(entry)};
      export default flow("${name}",async () => {});`,
      );
    }
    const config = join(cwd, "spana.config.ts");
    const options = {
      flowDir: "./flows",
      platforms: ["web"],
      apps: { web: { url: server.url.href } },
      execution: { web: { engine: "cdp", headless: true } },
      defaults: { workers: 1 },
    };
    const projects = [
      { name: "a", testMatch: ["*.flow.ts"] },
      { name: "b", testMatch: ["*.flow.ts"] },
    ];
    const fixture = { ...options, projects };
    const settings = {
      cwd,
      platforms: [],
      quiet: true,
      shard: { current: 1, total: 2, weights: [2, 1] },
    };
    writeFileSync(
      config,
      `export default ${JSON.stringify({ ...fixture, webServer: { command: "touch unexpected-start", url: "http://127.0.0.1:1", timeout: 500 } })};`,
    );
    const plan = await runTestCommandWithResult({
      ...settings,
      shard: { ...settings.shard, planOnly: true },
    });
    expect(plan.success).toBe(true);
    expect(plan.results).toHaveLength(0);
    const rejected = await runTestCommandWithResult({
      ...settings,
      shard: { ...settings.shard, planId: "invalid" },
    }).catch(String);
    if (typeof rejected !== "string") throw new Error("Accepted stale partition");
    expect(rejected).toContain("Shard plan mismatch");
    expect(existsSync(join(cwd, "unexpected-start"))).toBe(false);
    const parsed = await selectShardFlows(
      projects.flatMap((p) =>
        ["first", "second", "third"].map((name) => JSON.stringify([p.name, name])),
      ),
      settings.shard,
      { getName: (name) => name },
    );
    const configPath = join(cwd, "run.config.ts");
    writeFileSync(configPath, `export default ${JSON.stringify(fixture)};`);
    const names: string[] = [];
    for (const current of [1, 2]) {
      const run = await runTestCommandWithResult({
        cwd,
        configPath,
        platforms: [],
        quiet: true,
        reporter: "json",
        shard: { current, total: 2, weights: [2, 1], planId: parsed.planId },
        writeTimingsFile: "observed.json",
      });
      expect(run.success).toBe(true);
      names.push(...run.results.map((r) => r.name));
    }
    expect(names.toSorted()).toEqual(["first", "first", "second", "second", "third", "third"]);
    expect(
      Object.keys(JSON.parse(readFileSync(join(cwd, "observed.json"), "utf8"))).toSorted(),
    ).toEqual(["first", "second", "third"]);
  } finally {
    await server.stop(true);
    rmSync(cwd, { recursive: true, force: true });
  }
});
