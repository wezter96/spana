import { createCdpApp } from "../drivers/cdp-embed.js";
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { launchDirectCdpBrowser } from "../drivers/cdp-browser-launch.js";
import { buildWebRuntimePool } from "../runtime/local.js";
import { resolveWebEngine } from "../runtime/web-prelaunch.js";
import { runEffectPromise } from "../effect/runtime.js";

test.skipIf(process.platform !== "linux")("managed pipe launches without a port", async () => {
  const browser = await launchDirectCdpBrowser({ pipe: true });
  try {
    const embedded = await createCdpApp({ browser });
    await embedded.close();
    expect(browser.httpEndpoint).toBe("");
    expect(browser.pid).toBeDefined();
    const args = readFileSync(`/proc/${browser.pid}/cmdline`, "utf8").split(/[\s\0]+/u);
    expect(args).toContain("--remote-debugging-pipe");
    expect(args.some((arg) => arg.startsWith("--remote-debugging-port"))).toBe(false);
  } finally {
    await browser.close();
  }
});
test("pipe isolates concurrent workers and preserves large UTF-8 messages", async () => {
  const pool = await buildWebRuntimePool(
    { execution: { web: { engine: "cdp", cdpPipe: true, maxContextsPerBrowser: 2 } } },
    2,
  );
  try {
    await Promise.all(
      pool.map(({ runtime }, i) =>
        runEffectPromise(runtime.driver.evaluate(`globalThis.label="å${i}".repeat(100000)`)),
      ),
    );
    for (const [i, { runtime }] of pool.entries()) {
      expect(await runEffectPromise(runtime.driver.evaluate("globalThis.label"))).toBe(
        ("å" + i).repeat(100000),
      );
    }
  } finally {
    await Promise.all(pool.map(({ runtime }) => runtime.cleanup()));
  }
});

test("pipe mode rejects engines that cannot use inherited descriptors", () => {
  for (const engine of ["obscura", "blood-browser", "playwright"] as const) {
    expect(() => resolveWebEngine({ execution: { web: { engine, cdpPipe: true } } })).toThrow(
      "cdpPipe",
    );
  }
});
