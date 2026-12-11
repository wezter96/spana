import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { DriverError } from "../errors.js";
import type { FlowContext } from "./flow.js";
import { effectFlow, effectify } from "./effect-flow.js";

function fakeContext(app: object): FlowContext {
  return {
    app,
    expect: () => ({}),
    platform: "web",
    sessions: {},
    workerIndex: 0,
    parallelIndex: 0,
    skip: () => {},
  } as unknown as FlowContext;
}

describe("effectify", () => {
  test("turns promise methods into Effects, recursively", async () => {
    const calls: string[] = [];
    const app = effectify({
      tap: async (id: string) => void calls.push(`tap:${id}`),
      mouse: { click: async (x: number, y: number) => void calls.push(`click:${x},${y}`) },
      version: "1",
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* app.tap("login");
        yield* app.mouse.click(3, 4);
      }),
    );
    expect(calls).toEqual(["tap:login", "click:3,4"]);
    expect(app.version).toBe("1");
  });

  test("maps rejections to DriverError", async () => {
    const app = effectify({
      tap: async () => {
        throw new Error("device gone");
      },
    });
    const error = await Effect.runPromise(app.tap().pipe(Effect.flip));
    expect(error).toBeInstanceOf(DriverError);
    expect(error.message).toBe("device gone");
  });
});

describe("effectFlow", () => {
  test("runs the Effect body with the Effectified app", async () => {
    const calls: string[] = [];
    const definition = effectFlow("effect flow", (ctx) =>
      Effect.gen(function* () {
        yield* ctx.app.tap({ testID: "one" });
        yield* ctx.app.mouse.click(1, 2);
      }),
    );
    await definition.fn(
      fakeContext({
        tap: async (selector: unknown) => void calls.push(JSON.stringify(selector)),
        mouse: { click: async (x: number, y: number) => void calls.push(`${x}:${y}`) },
      }),
    );
    expect(calls).toEqual(['{"testID":"one"}', "1:2"]);
  });

  test("keeps the flow config", () => {
    const definition = effectFlow("configured", { tags: ["smoke"] }, () => Effect.void);
    expect(definition.config.tags).toEqual(["smoke"]);
  });
});
