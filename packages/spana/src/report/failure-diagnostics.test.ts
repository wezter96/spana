import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectDiagnosticSections } from "./failure-diagnostics.js";
import type { Attachment } from "./types.js";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "spana-diagnostics-"));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function writeAttachment(dir: string, name: string, content: string): Attachment {
  const path = join(dir, `${name}.txt`);
  writeFileSync(path, content);
  return { name, contentType: "text/plain", path };
}

describe("collectDiagnosticSections", () => {
  test("skips unknown, missing, empty, and empty-after-formatting attachments", () => {
    const dir = tempDir();
    const sections = collectDiagnosticSections([
      writeAttachment(dir, "unrelated", "content"),
      { name: "app-hierarchy", contentType: "text/plain", path: join(dir, "missing.txt") },
      writeAttachment(dir, "empty-hierarchy", ""),
      writeAttachment(dir, "blank-hierarchy", "   \n\t  "),
    ]);
    expect(sections).toEqual([]);
  });

  test("summarizes hierarchy identity, state, bounds, and depth with exact output", () => {
    const dir = tempDir();
    const longLabel = "x".repeat(60);
    const hierarchy = {
      id: "root",
      elementType: "div",
      bounds: { x: 1.4, y: 2.6, width: 100.5, height: 20.2 },
      children: [
        {
          text: "Login",
          visible: false,
          enabled: false,
          clickable: true,
          focused: true,
          bounds: { x: 10, y: 20, width: 30, height: 40 },
        },
        { accessibilityLabel: longLabel, resourceId: "res-1" },
      ],
    };
    const attachment = writeAttachment(dir, "app-hierarchy", JSON.stringify(hierarchy));
    const [section] = collectDiagnosticSections([attachment]);

    expect(section?.title).toBe("Hierarchy snapshot");
    expect(section?.path).toBe(attachment.path);
    expect(section?.body).toBe(
      [
        '- testID="root" type="div" [bounds=1,3 101x20]',
        '  - text="Login" [hidden, disabled, clickable, focused, bounds=10,20 30x40]',
        `  - label="${"x".repeat(45)}..." resourceId="res-1" [bounds=0,0 0x0]`,
      ].join("\n"),
    );
  });

  test("deep hierarchy snapshots do not overflow the stack", () => {
    const dir = tempDir();
    const depth = 50_000;
    const opening = Array.from(
      { length: depth },
      (_, index) => `{"id":"depth-${depth - 1 - index}","children":[`,
    ).join("");
    const json = `${opening}{"id":"leaf"}${"]}".repeat(depth)}`;
    const attachment = writeAttachment(dir, "app-hierarchy", json);
    const [section] = collectDiagnosticSections([attachment]);

    expect(section?.body).toContain('- testID="depth-49999" [bounds=0,0 0x0]');
    expect(section?.body).toContain("... truncated");
  });

  test("truncates hierarchy previews with the exact remaining element count", () => {
    const dir = tempDir();
    const hierarchy = {
      id: "root",
      children: Array.from({ length: 25 }, (_, index) => ({ id: `child-${index}` })),
    };
    const attachment = writeAttachment(dir, "app-hierarchy", JSON.stringify(hierarchy));
    const [section] = collectDiagnosticSections([attachment]);

    expect(section?.body.split("\n")).toHaveLength(25);
    expect(section?.body).toContain('- testID="child-0" [bounds=0,0 0x0]');
    expect(section?.body.endsWith("... truncated 2 more element(s)")).toBe(true);
  });

  test("formats console and JavaScript error previews with exact counts and locations", () => {
    const dir = tempDir();
    const logs = Array.from({ length: 9 }, (_, index) => ({
      type: index === 0 ? "warn" : "log",
      text: `message-${index}`,
      location: { url: "https://app.test/app.js", lineNumber: index + 1, columnNumber: 3 },
    }));
    const errors = Array.from({ length: 9 }, (_, index) => ({
      name: index === 0 ? "TypeError" : "Error",
      message: `failure-${index}`,
    }));
    const consoleAttachment = writeAttachment(dir, "app-console-logs", JSON.stringify(logs));
    const errorAttachment = writeAttachment(dir, "app-js-errors", JSON.stringify(errors));
    const sections = collectDiagnosticSections([consoleAttachment, errorAttachment]);

    expect(sections[0]?.title).toBe("Console logs");
    expect(sections[0]?.body).toBe(
      [
        "Entries: 9",
        "1. [warn] message-0 @ https://app.test/app.js:1:3",
        "2. [log] message-1 @ https://app.test/app.js:2:3",
        "3. [log] message-2 @ https://app.test/app.js:3:3",
        "4. [log] message-3 @ https://app.test/app.js:4:3",
        "5. [log] message-4 @ https://app.test/app.js:5:3",
        "6. [log] message-5 @ https://app.test/app.js:6:3",
        "7. [log] message-6 @ https://app.test/app.js:7:3",
        "8. [log] message-7 @ https://app.test/app.js:8:3",
        "... truncated 1 more log(s)",
      ].join("\n"),
    );
    expect(sections[1]?.title).toBe("JavaScript errors");
    expect(sections[1]?.body).toBe(
      [
        "Entries: 9",
        "1. TypeError: failure-0",
        "2. Error: failure-1",
        "3. Error: failure-2",
        "4. Error: failure-3",
        "5. Error: failure-4",
        "6. Error: failure-5",
        "7. Error: failure-6",
        "8. Error: failure-7",
        "... truncated 1 more error(s)",
      ].join("\n"),
    );
  });

  test("formats HAR page/request counts, statuses, failures, and truncation exactly", () => {
    const dir = tempDir();
    const entries = Array.from({ length: 9 }, (_, index) => ({
      request: { method: index === 1 ? "POST" : "GET", url: `https://app.test/${index}` },
      ...(index === 1
        ? { _failureText: "net::ERR_CONNECTION_REFUSED" }
        : { response: { status: index === 0 ? 500 : 200 } }),
    }));
    const har = { log: { pages: [{ id: "page-1" }], entries } };
    const attachment = writeAttachment(dir, "app-network-har", JSON.stringify(har));
    const [section] = collectDiagnosticSections([attachment]);

    expect(section?.title).toBe("Network HAR");
    expect(section?.body).toBe(
      [
        "Pages: 1",
        "Requests: 9",
        "",
        "GET 500 https://app.test/0",
        "POST net::ERR_CONNECTION_REFUSED https://app.test/1",
        "GET 200 https://app.test/2",
        "GET 200 https://app.test/3",
        "GET 200 https://app.test/4",
        "GET 200 https://app.test/5",
        "GET 200 https://app.test/6",
        "GET 200 https://app.test/7",
        "... truncated 1 more request(s)",
      ].join("\n"),
    );
  });

  test("verbose mode preserves complete parsed diagnostics instead of previews", () => {
    const dir = tempDir();
    const logs = Array.from({ length: 10 }, (_, index) => ({ type: "log", text: `m-${index}` }));
    const attachment = writeAttachment(dir, "app-console-logs", JSON.stringify(logs));
    const [section] = collectDiagnosticSections([attachment], { verbose: true });

    expect(JSON.parse(section?.body ?? "")).toEqual(logs);
  });
});
