import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { DriverError } from "../errors.js";
import { runEffectPromise } from "../effect/runtime.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { effectify } from "./effect-flow.js";

interface Sample {
  fetchData(id: number): Promise<string>;
  computeSync(x: number): number;
  label: string;
}

function sampleTarget(): Sample {
  return {
    async fetchData(id: number) {
      return `data-${id}`;
    },
    computeSync(x: number) {
      return x * 2;
    },
    label: "sample",
  };
}

const contract = {
  fetchData: "async",
  computeSync: "sync",
  label: "value",
} as const;

function wrapped(): {
  fetchData(id: number): Effect.Effect<string, DriverError>;
  computeSync(x: number): number;
  label: string;
} {
  return uncheckedCast<never>(effectify(sampleTarget(), uncheckedCast<never>(contract)));
}

describe("effectify contract modes", () => {
  test("async methods return Effects that resolve the underlying promise value", async () => {
    const value = await runEffectPromise(wrapped().fetchData(7));
    expect(value).toBe("data-7");
  });

  test("async methods forward every argument", async () => {
    const target = {
      async join(a: string, b: string, c: string) {
        return [a, b, c].join("|");
      },
    };
    const w = uncheckedCast<{
      join(a: string, b: string, c: string): Effect.Effect<string, DriverError>;
    }>(effectify(target, uncheckedCast<never>({ join: "async" })));
    expect(await runEffectPromise(w.join("x", "y", "z"))).toBe("x|y|z");
  });

  test("sync methods pass results through directly without Effects", () => {
    expect(wrapped().computeSync(21)).toBe(42);
  });

  test("plain values pass through untouched", () => {
    expect(wrapped().label).toBe("sample");
  });

  test("rejected promises become DriverError failures preserving the message", async () => {
    const target = {
      async explode() {
        throw new Error("kaboom");
      },
    };
    const w = uncheckedCast<{ explode(): Effect.Effect<never, DriverError> }>(
      effectify(target, uncheckedCast<never>({ explode: "async" })),
    );
    const message = await rejectionOf(runEffectPromise(w.explode()));
    expect(message).toContain("kaboom");
  });

  test("DriverError rejections pass through without double-wrapping", async () => {
    const original = new DriverError({ message: "already tagged" });
    const target = {
      async fail() {
        throw original;
      },
    };
    const w = uncheckedCast<{ fail(): Effect.Effect<never, DriverError> }>(
      effectify(target, uncheckedCast<never>({ fail: "async" })),
    );
    const failure = await runEffectPromise(Effect.flip(w.fail()));
    expect(failure).toBe(original);
  });

  test("non-Error throws are stringified into the failure", async () => {
    const target = {
      async fail() {
        throw "string failure";
      },
    };
    const w = uncheckedCast<{ fail(): Effect.Effect<never, DriverError> }>(
      effectify(target, uncheckedCast<never>({ fail: "async" })),
    );
    const message = await rejectionOf(runEffectPromise(w.fail()));
    expect(message).toContain("string failure");
  });
});

describe("effectify proxy mechanics", () => {
  test("the then property is always undefined so proxies are not thenable", () => {
    const w = uncheckedCast<Record<string, unknown>>(
      effectify(sampleTarget(), uncheckedCast<never>(contract)),
    );
    expect(w["then"]).toBeUndefined();
  });

  test("wrapping the same target and contract twice returns the identical proxy", () => {
    const target = sampleTarget();
    const first = effectify(target, uncheckedCast<never>(contract));
    const second = effectify(target, uncheckedCast<never>(contract));
    expect(first).toBe(second);
  });

  test("member wrappers are cached across reads", () => {
    const w = uncheckedCast<Record<string, unknown>>(
      effectify(sampleTarget(), uncheckedCast<never>(contract)),
    );
    expect(w["computeSync"]).toBe(w["computeSync"]);
    expect(w["fetchData"]).toBe(w["fetchData"]);
  });

  test("sync methods are bound to the target, not the proxy", () => {
    const target = {
      base: 10,
      addBase(x: number) {
        return uncheckedCast<{ base: number }>(this).base + x;
      },
    };
    const w = uncheckedCast<{ addBase(x: number): number }>(
      effectify(target, uncheckedCast<never>({ addBase: "sync", base: "value" })),
    );
    expect(w.addBase(5)).toBe(15);
  });

  test("ownKeys and property descriptors mirror the target", () => {
    const w = uncheckedCast<object>(effectify(sampleTarget(), uncheckedCast<never>(contract)));
    expect(Object.keys(w).toSorted((a, b) => (a < b ? -1 : 1))).toEqual([
      "computeSync",
      "fetchData",
      "label",
    ]);
    expect("fetchData" in w).toBe(true);
  });

  test("members missing from the contract default to pass-through for values", () => {
    const target = {
      extra: 42,
      async fetchData() {
        return "x";
      },
    };
    const w = uncheckedCast<Record<string, unknown>>(
      effectify(target, uncheckedCast<never>({ fetchData: "async" })),
    );
    expect(w["extra"]).toBe(42);
  });
});
