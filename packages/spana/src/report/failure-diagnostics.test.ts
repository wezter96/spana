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

describe("collectDiagnosticSections adversarial formatting", () => {
  test("driver logs normalize CRLF and clip exactly at line and character boundaries", () => {
    const dir = tempDir();
    const crlf = writeAttachment(dir, "crlf-driver-logs", "one\r\n\r\ntwo\r\n");
    expect(collectDiagnosticSections([crlf])[0]?.body).toBe("one\n\ntwo");

    const exactLines = Array.from({ length: 80 }, (_, index) => `line-${index}`).join("\n");
    const exact = writeAttachment(dir, "exact-driver-logs", exactLines);
    expect(collectDiagnosticSections([exact])[0]?.body).toBe(exactLines);

    const eightyOneLines = `${exactLines}\nline-80`;
    const overLines = writeAttachment(dir, "over-driver-logs", eightyOneLines);
    expect(collectDiagnosticSections([overLines])[0]?.body).toBe(`${exactLines}\n... truncated`);

    const exactChars = writeAttachment(dir, "chars-driver-logs", "x".repeat(8_000));
    expect(collectDiagnosticSections([exactChars])[0]?.body).toBe("x".repeat(8_000));

    const whitespaceCut = writeAttachment(dir, "whitespace-driver-logs", `${"x".repeat(7_999)} y`);
    expect(collectDiagnosticSections([whitespaceCut])[0]?.body).toBe(
      `${"x".repeat(7_999)}\n... truncated`,
    );
  });

  test("driver log verbose mode uses the larger line budget", () => {
    const dir = tempDir();
    const hundredLines = Array.from({ length: 100 }, (_, index) => `line-${index}`).join("\n");
    const attachment = writeAttachment(dir, "app-driver-logs", hundredLines);

    expect(collectDiagnosticSections([attachment])[0]?.body.endsWith("\n... truncated")).toBe(true);
    expect(collectDiagnosticSections([attachment], { verbose: true })[0]?.body).toBe(hundredLines);
  });

  test("identity shortening is exact at the boundary and unknown values fall back to element", () => {
    const dir = tempDir();
    const id48 = "a".repeat(48);
    const id49 = "b".repeat(49);
    const hierarchy = {
      children: [
        { id: id48 },
        { id: id49 },
        {
          id: "",
          text: 42,
          accessibilityLabel: null,
          resourceId: false,
          elementType: [],
          visible: "false",
          enabled: true,
          bounds: { x: -1.4, y: 2.5, width: "bad", height: null },
        },
      ],
    };
    const attachment = writeAttachment(dir, "app-hierarchy", JSON.stringify(hierarchy));
    const lines = collectDiagnosticSections([attachment])[0]?.body.split("\n") ?? [];

    expect(lines[1]).toBe(`  - testID="${id48}" [bounds=0,0 0x0]`);
    expect(lines[2]).toBe(`  - testID="${"b".repeat(45)}..." [bounds=0,0 0x0]`);
    expect(lines[3]).toBe("  - element [bounds=-1,3 0x0]");
  });

  test("hierarchy traversal preserves child order, caps indentation, and ignores non-object children", () => {
    const dir = tempDir();
    let nested: Record<string, unknown> = { id: "leaf" };
    for (let depth = 8; depth >= 1; depth--) {
      nested = { id: `depth-${depth}`, children: [nested] };
    }
    const ordered = {
      id: "root",
      children: [nested, { id: "second" }, "not-an-element", null, 42],
    };
    const attachment = writeAttachment(dir, "app-hierarchy", JSON.stringify(ordered));
    const lines = collectDiagnosticSections([attachment])[0]?.body.split("\n") ?? [];

    expect(lines[0]).toBe('- testID="root" [bounds=0,0 0x0]');
    expect(lines[1]).toBe('  - testID="depth-1" [bounds=0,0 0x0]');
    expect(lines[9]).toBe('            - testID="leaf" [bounds=0,0 0x0]');
    expect(lines[10]).toBe('  - testID="second" [bounds=0,0 0x0]');
    expect(lines.some((line) => line.includes("not-an-element"))).toBe(false);
    expect(lines.at(-1)?.startsWith("... truncated")).toBe(false);
  });

  test("hierarchy arrays and malformed JSON use their exact distinct formats", () => {
    const dir = tempDir();
    const array = writeAttachment(dir, "array-hierarchy", JSON.stringify([1, true, null]));
    const malformed = writeAttachment(dir, "malformed-hierarchy", '{"x":');

    expect(collectDiagnosticSections([array])[0]?.body).toBe(
      JSON.stringify([1, true, null], null, 2),
    );
    expect(collectDiagnosticSections([malformed])[0]?.body).toBe('{"x":');
  });

  test("console entries use exact defaults and partial locations", () => {
    const dir = tempDir();
    const logs = [
      "scalar",
      { type: 42, text: 99, location: "bad" },
      { text: "line", location: { url: "https://u.test/", lineNumber: 2 } },
      { text: "column", location: { url: "https://u.test/", columnNumber: 3 } },
      { text: "empty", location: { url: "", lineNumber: 9, columnNumber: 9 } },
    ];
    const attachment = writeAttachment(dir, "app-console-logs", JSON.stringify(logs));

    expect(collectDiagnosticSections([attachment])[0]?.body).toBe(
      [
        "Entries: 5",
        "1. [log] ",
        "2. [log] ",
        "3. [log] line @ https://u.test/:2",
        "4. [log] column @ https://u.test/:3",
        "5. [log] empty",
      ].join("\n"),
    );
  });

  test("non-array console and JavaScript error JSON falls back to the raw payload", () => {
    const dir = tempDir();
    const consoleAttachment = writeAttachment(dir, "app-console-logs", '{"entries":0}');
    const errorAttachment = writeAttachment(dir, "app-js-errors", "not json");

    expect(collectDiagnosticSections([consoleAttachment])[0]?.body).toBe('{"entries":0}');
    expect(collectDiagnosticSections([errorAttachment])[0]?.body).toBe("not json");
  });

  test("JavaScript error entries use exact defaults for malformed records", () => {
    const dir = tempDir();
    const errors = [null, { name: 42, message: 99 }, { name: "CustomError" }];
    const attachment = writeAttachment(dir, "app-js-errors", JSON.stringify(errors));

    expect(collectDiagnosticSections([attachment])[0]?.body).toBe(
      ["Entries: 3", "1. Error: ", "2. Error: ", "3. CustomError: "].join("\n"),
    );
  });

  test("HAR entries use exact defaults for malformed records and keep zero statuses", () => {
    const dir = tempDir();
    const entries = [
      null,
      { request: { method: 7, url: null }, response: { status: 0 } },
      {
        request: { method: "POST", url: "https://app.test/post" },
        response: { status: "200" },
        _failureText: "boom",
      },
      { request: { method: "DELETE", url: "https://app.test/delete" } },
    ];
    const har = { log: { pages: "bad", entries } };
    const attachment = writeAttachment(dir, "app-network-har", JSON.stringify(har));

    expect(collectDiagnosticSections([attachment])[0]?.body).toBe(
      [
        "Pages: 0",
        "Requests: 4",
        "",
        "GET failed unknown",
        "GET 0 unknown",
        "POST boom https://app.test/post",
        "DELETE failed https://app.test/delete",
      ].join("\n"),
    );
  });

  test("HAR collection shapes, empty previews, and exact eight-entry boundaries are precise", () => {
    const dir = tempDir();
    const empty = writeAttachment(
      dir,
      "empty-network-har",
      JSON.stringify({ log: { pages: [{}], entries: [] } }),
    );
    const primitive = writeAttachment(dir, "primitive-network-har", "null");
    const entries = Array.from({ length: 8 }, (_, index) => ({
      request: { method: "GET", url: `https://app.test/${index}` },
      response: { status: 200 },
    }));
    const exactEight = writeAttachment(
      dir,
      "exact-network-har",
      JSON.stringify({ log: { pages: [], entries } }),
    );

    expect(collectDiagnosticSections([empty])[0]?.body).toBe("Pages: 1\nRequests: 0");
    expect(collectDiagnosticSections([primitive])[0]?.body).toBe("Pages: 0\nRequests: 0");
    const exactBody = collectDiagnosticSections([exactEight])[0]?.body ?? "";
    expect(exactBody.split("\n")).toHaveLength(11);
    expect(exactBody.endsWith("GET 200 https://app.test/7")).toBe(true);
  });

  test("HAR verbose mode preserves parsed JSON while invalid JSON stays raw", () => {
    const dir = tempDir();
    const har = { log: { pages: [], entries: [] }, extra: true };
    const valid = writeAttachment(dir, "valid-network-har", JSON.stringify(har));
    const invalid = writeAttachment(dir, "invalid-network-har", "{bad har");

    expect(collectDiagnosticSections([valid], { verbose: true })[0]?.body).toBe(
      JSON.stringify(har, null, 2),
    );
    expect(collectDiagnosticSections([invalid])[0]?.body).toBe("{bad har");
  });

  test("attachment suffix recognition and section ordering are exact", () => {
    const dir = tempDir();
    const unknown = writeAttachment(dir, "driver-logs-extra", "unknown");
    const driver = writeAttachment(dir, "noise-driver-logs", "driver");
    const har = writeAttachment(dir, "noise-network-har", "null");
    const sections = collectDiagnosticSections([unknown, driver, har], {});

    expect(sections.map((section) => section.title)).toEqual(["Driver logs", "Network HAR"]);
    expect(sections[0]?.body).toBe("driver");
    expect(sections[1]?.body).toBe("Pages: 0\nRequests: 0");
    expect(collectDiagnosticSections(undefined)).toEqual([]);
    expect(collectDiagnosticSections([], undefined)).toEqual([]);
  });
});

describe("collectDiagnosticSections mutation boundary contracts", () => {
  test("a hierarchy with exactly twenty-four elements is not truncated", () => {
    const dir = tempDir();
    const hierarchy = {
      id: "root",
      children: Array.from({ length: 23 }, (_, index) => ({ id: `child-${index}` })),
    };
    const attachment = writeAttachment(dir, "app-hierarchy", JSON.stringify(hierarchy));
    const body = collectDiagnosticSections([attachment])[0]?.body ?? "";

    expect(body.split("\n")).toHaveLength(24);
    expect(body.includes("... truncated")).toBe(false);
  });

  test("verbose hierarchy output preserves the complete parsed JSON", () => {
    const dir = tempDir();
    const hierarchy = { id: "root", children: [{ id: "child" }] };
    const attachment = writeAttachment(dir, "app-hierarchy", JSON.stringify(hierarchy));

    expect(collectDiagnosticSections([attachment], { verbose: true })[0]?.body).toBe(
      JSON.stringify(hierarchy, null, 2),
    );
  });

  test("leading whitespace still allows hierarchy JSON detection", () => {
    const dir = tempDir();
    const attachment = writeAttachment(dir, "app-hierarchy", '  {"id":"root"}');

    expect(collectDiagnosticSections([attachment])[0]?.body).toBe(
      '- testID="root" [bounds=0,0 0x0]',
    );
  });

  test("valid non-array JavaScript error JSON falls back instead of being sliced", () => {
    const dir = tempDir();
    const raw = '{"errors":0}';
    const attachment = writeAttachment(dir, "app-js-errors", raw);

    expect(collectDiagnosticSections([attachment])[0]?.body).toBe(raw);
  });

  test("verbose JavaScript errors preserve the complete parsed array", () => {
    const dir = tempDir();
    const errors = [{ name: "TypeError", message: "broken" }];
    const attachment = writeAttachment(dir, "app-js-errors", JSON.stringify(errors));

    expect(collectDiagnosticSections([attachment], { verbose: true })[0]?.body).toBe(
      JSON.stringify(errors, null, 2),
    );
  });
});
