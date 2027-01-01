import { describe, expect, test } from "bun:test";
import { evaluateScript } from "./eval-script.js";

describe("evaluateScript expression boundaries", () => {
  test("plain expressions evaluate to their value", async () => {
    expect(await evaluateScript("1 + 2")).toBe(3);
    expect(await evaluateScript('"a" + "b"')).toBe("ab");
  });

  test("object literals keep their value", async () => {
    expect(await evaluateScript("({a: 1})")).toEqual({ a: 1 });
  });

  test("IIFEs that return internally are not dropped", async () => {
    expect(await evaluateScript("(() => { return 42 })()")).toBe(42);
  });

  test("statement bodies fall back and honor explicit return", async () => {
    expect(await evaluateScript("const x = 7; return x * 2")).toBe(14);
  });

  test("async scripts resolve their promise", async () => {
    expect(await evaluateScript("return await Promise.resolve(9)")).toBe(9);
  });

  test("function mode binds arguments in order", async () => {
    const result = await evaluateScript("(a, b) => a + b", true, [20, 22]);
    expect(result).toBe(42);
  });

  test("async function mode awaits the result", async () => {
    const result = await evaluateScript("async (x) => x * 3", true, [14]);
    expect(result).toBe(42);
  });

  test("throwing scripts propagate the error", async () => {
    let message = "";
    try {
      await evaluateScript("throw new Error('boom')");
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toBe("boom");
  });

  test("syntax errors in both parse modes propagate", async () => {
    let threw = false;
    try {
      await evaluateScript(")))");
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
  });

  test("undefined results pass through as undefined", async () => {
    expect(await evaluateScript("undefined")).toBeUndefined();
  });
});
