// Run with Bun. Pass a previous scheduling.ts as an absolute path for a paired comparison.
// This measures dispatch only. Four simulated workers finish in assignment order.
import { createWorkScheduler } from "../../packages/spana/src/core/scheduling.js";

const baseline: typeof createWorkScheduler | undefined = process.argv[2]
  ? (await import(process.argv[2])).createWorkScheduler
  : undefined;
const units = Array.from({ length: 600 }, (_, i) => [i]);

for (const mode of ["free", "projects", "mixed"]) {
  function run(create: typeof createWorkScheduler) {
    const start = performance.now();
    const queue = create(units, {
      claimOf: ([i = 0]) =>
        mode === "free"
          ? {}
          : {
              slots: [{ key: "project:" + (i % 3), max: 2 }],
              ...(mode === "mixed" && i % 5 === 0 ? { locks: ["db"] } : {}),
            },
      weightOf: ([i = 0]) => (mode === "mixed" ? 1 + (i % 19) : 1),
    });
    const active: Array<() => void> = [];
    const order: number[] = [];
    while (queue.remaining()) {
      const lease = queue.tryNext();
      if (!lease || (lease === "wait" && !active.length)) throw new Error("stalled queue");
      if (lease !== "wait") {
        active.push(() => lease.release());
        order.push(...lease.unit);
      }
      if (lease === "wait" || active.length === 4) active.shift()?.();
    }
    for (const release of active) release();
    return { ms: performance.now() - start, order: order.join(",") };
  }
  const before: number[] = [],
    after: number[] = [];
  for (let i = 0; i < 11; i++) {
    const previous = baseline && run(baseline);
    const current = run(createWorkScheduler);
    if (previous && previous.order !== current.order) throw new Error("dispatch order changed");
    if (i < 2) continue;
    if (previous) before.push(previous.ms);
    after.push(current.ms);
  }
  const median = (xs: number[]) => xs.toSorted((a, b) => a - b)[4];
  console.log(mode, { baselineMs: median(before), currentMs: median(after) });
}
