import { describe, expect, test } from "bun:test";
import { rejectionOf } from "../testing/rejection-of.js";
import { createWorkerHooks, runWorkerCount } from "./worker-hooks.js";

const ctx = {
  workerIndex: 2,
  parallelIndex: 2,
  workerCount: 4,
  platform: "web",
  project: "mobile",
} as const;

describe("runWorkerCount", () => {
  test("accepts only exact positive integer environment counts", () => {
    const original = process.env.SPANA_WORKER_COUNT;
    try {
      for (const [value, expected] of [
        ["3", 3],
        ["03", 3],
        [" 4 ", 4],
        ["2abc", 7],
        ["2.5", 7],
        ["0", 7],
        ["-2", 7],
        ["Infinity", 7],
        ["", 7],
      ] as const) {
        process.env.SPANA_WORKER_COUNT = value;
        expect(runWorkerCount(7)).toBe(expected);
      }
    } finally {
      if (original === undefined) delete process.env.SPANA_WORKER_COUNT;
      else process.env.SPANA_WORKER_COUNT = original;
    }
  });
});

describe("createWorkerHooks", () => {
  test("runs a concurrent beforeWorker exactly once", async () => {
    let calls = 0;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hooks = createWorkerHooks(
      {
        beforeWorker: async () => {
          calls++;
          await gate;
        },
      },
      ctx,
    );

    const first = hooks.start();
    const second = hooks.start();
    release();
    await Promise.all([first, second]);

    expect(calls).toBe(1);
    expect(hooks.started).toBe(true);
    await hooks.start();
    expect(calls).toBe(1);
  });

  test("failing beforeWorker includes worker context and is not retried", async () => {
    let calls = 0;
    const hooks = createWorkerHooks(
      {
        beforeWorker: () => {
          calls++;
          throw new Error("tenant database missing");
        },
      },
      ctx,
    );

    expect(await rejectionOf(hooks.start())).toContain(
      "beforeWorker hook failed (worker 2, project mobile): tenant database missing",
    );
    expect(await rejectionOf(hooks.start())).toBe(
      "beforeWorker hook failed earlier for this worker",
    );
    expect(calls).toBe(1);
    expect(hooks.started).toBe(false);
  });

  test("runs a successful afterWorker exactly once across concurrent and repeated finish calls", async () => {
    const events: string[] = [];
    const hooks = createWorkerHooks(
      {
        beforeWorker: () => {
          events.push("before");
        },
        afterWorker: () => {
          events.push("after");
        },
      },
      ctx,
    );

    await hooks.finish();
    expect(events).toEqual([]);
    await hooks.start();
    await Promise.all([hooks.finish(), hooks.finish()]);
    await hooks.finish();

    expect(events).toEqual(["before", "after"]);
  });

  test("finish waits for an in-flight beforeWorker before cleanup", async () => {
    const events: string[] = [];
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hooks = createWorkerHooks(
      {
        beforeWorker: async () => {
          events.push("before");
          await gate;
        },
        afterWorker: () => {
          events.push("after");
        },
      },
      ctx,
    );

    const starting = hooks.start();
    const finishing = hooks.finish();
    release();
    await Promise.all([starting, finishing]);

    expect(events).toEqual(["before", "after"]);
  });

  test("invokes afterWorker with the hooks object as its receiver", async () => {
    const lifecycle = {
      open: false,
      released: false,
      beforeWorker() {
        this.open = true;
      },
      afterWorker() {
        this.released = this.open;
      },
    };
    const hooks = createWorkerHooks(lifecycle, ctx);

    await hooks.start();
    await hooks.finish();

    expect(lifecycle.released).toBe(true);
  });

  test("does not run afterWorker when beforeWorker failed", async () => {
    const events: string[] = [];
    const hooks = createWorkerHooks(
      {
        beforeWorker: () => {
          throw "before exploded";
        },
        afterWorker: () => {
          events.push("after");
        },
      },
      ctx,
    );

    expect(await rejectionOf(hooks.start())).toContain("before exploded");
    await hooks.finish();
    expect(events).toEqual([]);
  });
});
