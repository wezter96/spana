import { expect, test } from "bun:test";
import { secret } from "../api/agent-fixture.js";
import { createBrowserLogs } from "./browser-logs.js";

test("console levels and uncaught errors evict independently in arrival order", () => {
  const logs = createBrowserLogs();
  const all = logs.driver.watch();
  logs.log({ type: "warning", text: "first" });
  for (let i = 0; i < 500; i++) logs.log({ type: "debug", text: String(i) });
  const checkpoint = logs.driver.watch();
  logs.log({ type: "info", text: "last" });
  expect(
    all
      .getConsoleLogs()
      .map((l) => l.text)
      .slice(0, 2),
  ).toEqual(["first", "1"]);
  expect(checkpoint.getConsoleLogs()).toEqual([{ type: "info", text: "last" }]);
  for (let i = 0; i < 501; i++) {
    logs.log({ type: i % 2 ? "warn" : "error", text: String(i) });
    logs.error({ message: String(i) });
  }
  expect(all.getConsoleLogs()).toHaveLength(1000);
  expect(checkpoint.getConsoleLogs()[1]?.text).toBe("1");
  expect(checkpoint.getJSErrors()).toHaveLength(500);
  expect(checkpoint.getJSErrors()[0]?.message).toBe("1");
  logs.clear();
  logs.error({ message: "new" });
  expect(checkpoint.getConsoleLogs()).toEqual([]);
  expect(checkpoint.getJSErrors()).toEqual([{ message: "new" }]);
});

test("JSON-encoded credentials are masked before reaching console assertions", () => {
  const logs = createBrowserLogs();
  const credential = secret('test-"quoted"\\credential').reveal();
  const text = JSON.stringify({ credential });
  expect(logs.log({ type: "error", text }).text).toBe('{"credential":"***"}');
  expect(logs.error({ message: text }).message).toBe('{"credential":"***"}');
});

test("flattened console arguments mask credentials only when the call had multiple arguments", () => {
  const logs = createBrowserLogs();
  expect(logs.log({ type: "log", text: "Password requirements" }).text).toBe(
    "Password requirements",
  );
  expect(logs.log({ type: "log", text: "password abcdefghijklmno" }).text).toBe(
    "password abcdefghijklmno",
  );
  expect(logs.log({ type: "log", text: "password abcdefghijklmno", argumentCount: 2 }).text).toBe(
    "password ***",
  );
});
