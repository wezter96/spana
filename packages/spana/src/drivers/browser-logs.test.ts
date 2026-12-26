import { expect, test } from "bun:test";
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
