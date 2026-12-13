// Focused selector microbenchmark, NOT a complete E2E framework ranking.
// See README.md for isolated competitor dependencies and baseline extraction.
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { cpus, platform, arch } from "node:os";
import { CdpDomChannel } from "../../packages/spana/src/channels/cdp-client.js";
import { SPANA_INJECTED_RUNTIME_SCRIPT } from "../../packages/spana/src/channels/dom-channel.js";
import { launchDirectCdpBrowser } from "../../packages/spana/src/drivers/cdp-browser.js";

// Deliberately serialize benchmark operations; concurrency measures a different workload.
async function* sequential<A>(items: Iterable<A>): AsyncGenerator<A> {
  yield* items;
}

const rounds = Number(process.env["BENCH_ROUNDS"] ?? 7);
const iterations = Number(process.env["BENCH_ITERATIONS"] ?? 100);
const nodes = Number(process.env["BENCH_NODES"] ?? 10000);
for (const [name, value] of Object.entries({ rounds, iterations, nodes })) {
  if (!Number.isSafeInteger(value) || value < 1)
    throw new Error(`${name} must be a positive integer`);
}
const median = (xs: number[]) => xs.toSorted((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;
const html = `<!doctype html><body><main id="scope"><span id="counter" style="position:fixed;right:0;top:0">0</span>${"<span>filler</span>".repeat(nodes)}<div id="host"></div></main><div id="outside"></div><script>
  document.querySelector('#host').attachShadow({mode:'open'}).innerHTML = '<button class="target">Inside</button>';
  document.querySelector('#outside').attachShadow({mode:'open'}).innerHTML = '<button class="target">Outside</button>';
</script></body>`;
const selector = { css: ".target", within: { css: "#scope" } };
const expected = 1;
const browser = await launchDirectCdpBrowser({ headless: true, warmBrowser: false });
const control = new CdpDomChannel({
  endpointUrl: browser.httpEndpoint,
  webSocketUrl: browser.browserWsUrl,
});
const channel = new CdpDomChannel({ endpointUrl: browser.httpEndpoint });
const competitor = process.env["KUROGO_SOURCE"] ? "kurogo-source" : "kurogo-0.1.0";
const results: Record<string, Record<string, number[]>> = {};
try {
  await control.connect();
  await control.sendCommand("Target.createTarget", { url: "about:blank" }, null);
  await channel.connect();
  channel.enableInjectedRuntime();
  await channel.sendCommand("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 720,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const version = await control.sendCommand<{ product: string }>("Browser.getVersion", {}, null);
  // Spana's full query serializes text/geometry/attributes; Kurogo innerText returns just text.
  // Both must find exactly one shadow descendant and exclude the outside sibling.
  const baselinePath = process.env["SPANA_BASELINE_RUNTIME"];
  const runtimes: Array<[string, string]> = [
    ...(baselinePath
      ? [["spana-before", readFileSync(baselinePath, "utf8")] as [string, string]]
      : []),
    ["spana-after", SPANA_INJECTED_RUNTIME_SCRIPT],
  ];
  for (const [name] of runtimes) results[name] = { static: [], "text-updates": [] };
  results[competitor] = { static: [], "text-updates": [] };
  for await (const scenario of sequential(["static", "text-updates"])) {
    for await (const round of sequential(Array.from({ length: rounds }, (_, index) => index))) {
      // Rotate engine order to reduce fixed-order warm-up/thermal bias.
      const order = [...runtimes.map(([name]) => name), competitor];
      for await (const name of sequential([
        ...order.slice(round % order.length),
        ...order.slice(0, round % order.length),
      ])) {
        if (name === competitor) {
          const child = spawnSync(process.execPath, [`${import.meta.dir}/kurogo-worker.mjs`], {
            encoding: "utf8",
            env: process.env,
            input: JSON.stringify({ url: browser.browserWsUrl, html, iterations, scenario }),
          });
          if (child.status !== 0)
            throw new Error(`Kurogo worker failed: ${child.stderr} ${child.error} ${child.signal}`);
          const elapsed = Number(child.stdout.trim());
          if (!Number.isFinite(elapsed) || elapsed <= 0) throw new Error("Invalid Kurogo timing");
          results[name]?.[scenario]?.push(elapsed);
        } else {
          const runtimeEntry = runtimes.find(([key]) => key === name);
          if (!runtimeEntry) throw new Error(`Unknown runtime: ${name}`);
          const runtime = runtimeEntry[1];
          // Reset the document and globals between rounds, outside the measured section.
          await channel.sendCommand("Page.navigate", { url: "about:blank" });
          await channel.evaluate(
            `document.open(); document.write(${JSON.stringify(html)}); document.close();`,
          );
          await channel.evaluate(runtime);
          // Warm structural indexes; full Document + all open ShadowRoots.
          await channel.query({ css: ".not-present" });
          for await (const _ of sequential(Array.from({ length: 20 }))) {
            const matches = await channel.query(selector);
            if (matches.length !== expected || matches[0]?.text !== "Inside")
              throw new Error("Spana result mismatch");
          }
          const start = performance.now();
          for await (const i of sequential(
            Array.from({ length: iterations }, (_, index) => index),
          )) {
            if (scenario === "text-updates") {
              await channel.evaluate(
                `document.getElementById("counter").textContent = ${JSON.stringify(String(i))}`,
              );
            }
            const matches = await channel.query(selector);
            if (matches.length !== expected || matches[0]?.text !== "Inside")
              throw new Error("Spana result mismatch");
          }
          results[name]?.[scenario]?.push(performance.now() - start);
        }
      }
    }
  }
  console.log(
    JSON.stringify(
      {
        metadata: {
          browser: version.product,
          runtime: Bun.version,
          platform: platform(),
          arch: arch(),
          cpu: cpus()[0]?.model,
          competitorRevision: process.env["KUROGO_REVISION"] ?? "npm:0.1.0",
          rounds,
          iterations,
          nodes,
        },
        samplesMs: results,
        medianMs: Object.fromEntries(
          Object.entries(results).map(([name, scenarios]) => [
            name,
            Object.fromEntries(
              Object.entries(scenarios).map(([scenario, samples]) => [scenario, median(samples)]),
            ),
          ]),
        ),
      },
      null,
      2,
    ),
  );
} finally {
  await channel.disconnect();
  await control.disconnect();
  await browser.close();
}
