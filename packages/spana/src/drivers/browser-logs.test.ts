import { expect, test } from "bun:test";
import { Effect } from "effect";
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

test("assert console entries use the important eviction bucket", () => {
  const logs = createBrowserLogs();
  const all = logs.driver.watch();
  logs.log({ type: "assert", text: "important assertion" });
  for (let i = 0; i < 500; i++) logs.log({ type: "debug", text: String(i) });
  expect(all.getConsoleLogs()[0]?.text).toBe("important assertion");
});

test("root driver effects return every retained diagnostic while watches start at their checkpoint", () => {
  const logs = createBrowserLogs();
  logs.log({ type: "error", text: "before checkpoint" });
  logs.error({ message: "before error" });
  const watch = logs.driver.watch();
  logs.log({ type: "info", text: "after checkpoint" });
  logs.error({ message: "after error" });

  expect(Effect.runSync(logs.driver.getConsoleLogs()).map((log) => log.text)).toEqual([
    "before checkpoint",
    "after checkpoint",
  ]);
  expect(Effect.runSync(logs.driver.getJSErrors()).map((error) => error.message)).toEqual([
    "before error",
    "after error",
  ]);
  expect(watch.getConsoleLogs().map((log) => log.text)).toEqual(["after checkpoint"]);
  expect(watch.getJSErrors().map((error) => error.message)).toEqual(["after error"]);
});

test("returned entries cannot mutate retained diagnostics", () => {
  const logs = createBrowserLogs();
  const watch = logs.driver.watch();
  const log = logs.log({
    type: "info",
    text: "retained log",
    location: { url: "https://app.test/script.js", lineNumber: 3 },
  });
  if (!log.location) throw new Error("expected copied location");
  log.text = "corrupted log";
  log.location.url = "https://evil.test/corrupted.js";
  const error = logs.error({ message: "retained error", stack: "retained stack" });
  error.message = "corrupted error";
  error.stack = "corrupted stack";

  expect(watch.getConsoleLogs()).toMatchObject([
    { text: "retained log", location: { url: "https://app.test/script.js", lineNumber: 3 } },
  ]);
  expect(watch.getJSErrors()).toEqual([{ message: "retained error", stack: "retained stack" }]);
});

test("location URLs and error metadata are masked before retention", () => {
  const logs = createBrowserLogs();
  const jwt = "eyJhbGciOiJIUzI1NiJ9.payload.signature";
  const log = logs.log({
    type: "error",
    text: "safe",
    location: { url: `https://app.test/script.js?token=${jwt}` },
  });
  expect(log.location?.url).toBe("https://app.test/script.js?token=***");
  const error = logs.error({
    name: `token ${jwt}`,
    message: "safe",
    stack: `token ${jwt}\n    at page.js:1:1`,
  });
  expect(error.name).toBe("token ***");
  expect(error.stack).toBe("token ***\n    at page.js:1:1");
});

test("JSON-encoded credentials are masked before reaching console assertions", () => {
  const logs = createBrowserLogs();
  const credential = secret('test-"quoted"\\credential').reveal();
  const text = JSON.stringify({ credential });
  expect(logs.log({ type: "error", text }).text).toBe('{"credential":"***"}');
  expect(logs.error({ message: text }).message).toBe('{"credential":"***"}');
});

test("flattened console arguments fail closed for high-confidence labels and require multiple arguments for generic labels", () => {
  const logs = createBrowserLogs();
  expect(logs.log({ type: "log", text: "Password requirements" }).text).toBe("Password ***");
  expect(logs.log({ type: "log", text: "Password requirements", argumentCount: 1 }).text).toBe(
    "Password ***",
  );
  expect(logs.log({ type: "log", text: "password abcdefghijklmno" }).text).toBe("password ***");
  expect(logs.log({ type: "log", text: 'password "abcdefghijklmno"', argumentCount: 2 }).text).toBe(
    'password "***"',
  );
  expect(logs.log({ type: "log", text: "password abcdefghijklmno", argumentCount: 2 }).text).toBe(
    "password ***",
  );
  expect(logs.log({ type: "log", text: "key abcdefghijklmnop", argumentCount: 1 }).text).toBe(
    "key abcdefghijklmnop",
  );
  expect(logs.log({ type: "log", text: "key abcdefghijklmnop", argumentCount: 2 }).text).toBe(
    "key ***",
  );
  expect(
    logs.log({
      type: "log",
      text: "token eyJhbGciOiJIUzI1NiJ9.payload.signature",
      argumentCount: 1,
    }).text,
  ).toBe("token ***");
});
