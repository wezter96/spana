import { expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  createSecureTempJsonFile,
  devicectlAppListIncludes,
  parseDevicectlAppBundleIds,
} from "./ios.js";

test("devicectl JSON output files use unique private directories", () => {
  const first = createSecureTempJsonFile("spana-test-devicectl-");
  const second = createSecureTempJsonFile("spana-test-devicectl-");
  if (!first || !second) throw new Error("secure temp files were not created");
  try {
    expect(first.path).not.toBe(second.path);
    expect(first.directory).not.toBe(second.directory);
    expect(first.path.startsWith(first.directory)).toBe(true);
    expect(first.directory.startsWith(tmpdir())).toBe(true);
    expect(statSync(first.directory).mode & 0o777).toBe(0o700);
  } finally {
    first.cleanup();
    second.cleanup();
  }
  expect(existsSync(first.directory)).toBe(false);
  expect(existsSync(second.directory)).toBe(false);
});

test("devicectl temp-file creation fail-closes instead of throwing", () => {
  expect(() => createSecureTempJsonFile("spana-test-invalid\0prefix-")).not.toThrow();
  expect(createSecureTempJsonFile("spana-test-invalid\0prefix-")).toBeNull();
});

test("devicectl app lookup requires an exact bundle identifier", () => {
  const output = JSON.stringify({
    result: {
      apps: [{ bundleIdentifier: "com.example.other" }, { bundleIdentifier: "com.example.app" }],
    },
  });
  expect(devicectlAppListIncludes(output, "com.example.app")).toBe(true);
  expect(devicectlAppListIncludes(output, "com.example")).toBe(false);
  expect(devicectlAppListIncludes(output, "com.example.other.suffix")).toBe(false);
});

test("devicectl app parsing distinguishes an empty inventory from a missing one", () => {
  expect(parseDevicectlAppBundleIds(JSON.stringify({ result: { apps: [] } }))).toEqual([]);
  expect(parseDevicectlAppBundleIds(JSON.stringify({ result: {} }))).toBeUndefined();
  expect(parseDevicectlAppBundleIds(JSON.stringify({}))).toBeUndefined();
});

test("devicectl app lookup rejects malformed or incomplete JSON", () => {
  expect(devicectlAppListIncludes("not json", "com.example.app")).toBe(false);
  expect(devicectlAppListIncludes(JSON.stringify({ result: {} }), "com.example.app")).toBe(false);
  expect(devicectlAppListIncludes(JSON.stringify({}), "com.example.app")).toBe(false);
});
