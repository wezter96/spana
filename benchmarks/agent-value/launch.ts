import { loadavg } from "node:os";
import { buildWebRuntimePool } from "../../packages/spana/src/runtime/local.js";
import { runEffectPromise } from "../../packages/spana/src/effect/runtime.js";

async function sample(cdpPipe: boolean, workers: number) {
  const start = performance.now();
  const pool = await buildWebRuntimePool(
    { execution: { web: { engine: "cdp", warmBrowser: false, cdpPipe, headless: true } } },
    workers,
  );
  try {
    const results = await Promise.all(
      pool.map(({ runtime }, i) =>
        runEffectPromise(runtime.driver.evaluate(`globalThis.workerName = 'å-${i}'`)),
      ),
    );
    for (const [i, { runtime }] of pool.entries()) {
      if (
        (await runEffectPromise(runtime.driver.evaluate("globalThis.workerName"))) !== results[i] ||
        results[i] !== "å-" + i
      )
        throw new Error("worker isolation failed");
    }
    return Math.round(performance.now() - start);
  } finally {
    await Promise.all(pool.map(({ runtime }) => runtime.cleanup()));
  }
}
for (const workers of [1, 2]) {
  const load = loadavg()[0];
  await sample(false, workers);
  await sample(true, workers);
  const ws: number[] = [],
    pipe: number[] = [];
  for (let i = 0; i < 6; i++) {
    for (const enabled of i % 2 ? [true, false] : [false, true])
      (enabled ? pipe : ws).push(await sample(enabled, workers));
  }
  console.log({ workers, load, endLoad: loadavg()[0], ws, pipe });
}
