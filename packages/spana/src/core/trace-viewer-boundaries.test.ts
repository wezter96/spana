import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { uncheckedCast } from "./unchecked-generic.js";
import type { DomSnapshotEntry } from "./dom-snapshot.js";

const domEntry = () => uncheckedCast<DomSnapshotEntry>({ bytes: 1 });
import type { BrowserHAR } from "../drivers/raw-driver.js";
import {
  buildRichFlowTrace,
  renderTraceViewerHtml,
  writeRichTraceBundle,
  type BuildRichTraceInput,
} from "./trace-viewer.js";

const tempDir = mkdtempSync(join(tmpdir(), "spana-trace-boundary-"));

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function input(partial: Partial<BuildRichTraceInput>): BuildRichTraceInput {
  return {
    flowName: "flow",
    platform: "web",
    status: "passed",
    durationMs: 10,
    steps: [],
    ...partial,
  };
}

describe("trace step timeline boundaries", () => {
  test("startedAtMs accumulates exact durations across steps", () => {
    const trace = buildRichFlowTrace(
      input({
        steps: [
          { command: "a", status: "passed", durationMs: 30 },
          { command: "b", status: "passed", durationMs: 20 },
          { command: "c", status: "passed", durationMs: 0 },
        ],
      }),
    );
    expect(trace.steps.map((s) => s.startedAtMs)).toEqual([0, 30, 50]);
    expect(trace.steps[2]?.durationMs).toBe(0);
  });

  test("error key is omitted when empty and selector preserved exactly", () => {
    const trace = buildRichFlowTrace(
      input({
        steps: [
          { command: "a", status: "failed", durationMs: 1, error: "", selector: { text: "x" } },
        ],
      }),
    );
    const [step] = trace.steps;
    expect("error" in (step ?? {})).toBe(false);
    expect(step?.selector).toEqual({ text: "x" });
  });
});

describe("trace screenshot attachment boundaries", () => {
  test("inline mode embeds image bytes as a data url", () => {
    const pngPath = join(tempDir, "shot.png");
    writeFileSync(pngPath, new Uint8Array([137, 80, 78]));
    const trace = buildRichFlowTrace(
      input({
        steps: [
          {
            command: "a",
            status: "passed",
            durationMs: 1,
            attachments: [{ name: "shot", path: pngPath, contentType: "image/png" }],
          },
        ],
      }),
    );
    expect(trace.steps[0]?.screenshotDataUrl).toBe(
      `data:image/png;base64,${Buffer.from(new Uint8Array([137, 80, 78])).toString("base64")}`,
    );

    const linked = buildRichFlowTrace(
      input({
        inlineScreenshots: false,
        steps: [
          {
            command: "a",
            status: "passed",
            durationMs: 1,
            attachments: [{ name: "shot", path: "/tmp/x.png", contentType: "image/png" }],
          },
        ],
      }),
    );
    expect(linked.steps[0]?.screenshotDataUrl).toBe("/tmp/x.png");
  });

  test("missing files drop the screenshot key entirely", () => {
    const trace = buildRichFlowTrace(
      input({
        steps: [
          {
            command: "a",
            status: "passed",
            durationMs: 1,
            attachments: [
              { name: "shot", path: join(tempDir, "does-not-exist.png"), contentType: "image/png" },
            ],
          },
        ],
      }),
    );
    expect("screenshotDataUrl" in (trace.steps[0] ?? {})).toBe(false);
  });

  test("non-image attachments are skipped in favor of the first image", () => {
    const pngPath = join(tempDir, "real.png");
    writeFileSync(pngPath, new Uint8Array([1]));
    const trace = buildRichFlowTrace(
      input({
        steps: [
          {
            command: "a",
            status: "passed",
            durationMs: 1,
            attachments: [
              { name: "log", path: "/tmp/log.txt", contentType: "text/plain" },
              { name: "shot", path: pngPath, contentType: "image/png" },
            ],
          },
        ],
      }),
    );
    expect(trace.steps[0]?.screenshotDataUrl).toContain("data:image/png;base64,");
  });
});

function harEntry(entry: Record<string, unknown>) {
  return uncheckedCast<BrowserHAR>({
    log: {
      entries: [
        {
          request: { url: "https://har.example/a", method: "GET" },
          response: { status: 200 },
          time: 12,
          startedDateTime: "2026-01-01T00:00:00.000Z",
          ...entry,
        },
      ],
    },
  });
}

describe("trace network boundaries", () => {
  const har = harEntry({});

  test("live network wins over har when both are present", () => {
    const trace = buildRichFlowTrace(
      input({
        liveNetwork: [
          { requestId: "1", url: "https://live.example/", method: "POST", startedAt: 5 },
        ],
        har,
      }),
    );
    expect(trace.network).toHaveLength(1);
    expect(trace.network[0]?.url).toBe("https://live.example/");

    const fallback = buildRichFlowTrace(input({ liveNetwork: [], har }));
    expect(fallback.network[0]?.url).toBe("https://har.example/a");
  });

  test("har entries expose parsed timestamps and exact status fields", () => {
    const trace = buildRichFlowTrace(input({ har }));
    const [entry] = trace.network;
    expect(entry?.startedAtMs).toBe(Date.parse("2026-01-01T00:00:00.000Z"));
    expect(entry?.status).toBe(200);
    expect(entry?.durationMs).toBe(12);
    expect(entry?.failed).toBe(false);
  });

  test("har status zero marks the entry failed without a failure text", () => {
    const trace = buildRichFlowTrace(
      input({
        har: harEntry({ response: { status: 0 } }),
      }),
    );
    expect(trace.network[0]?.failed).toBe(true);
    expect("errorText" in (trace.network[0] ?? {})).toBe(false);
  });

  test("har failure text propagates and marks the entry failed", () => {
    const trace = buildRichFlowTrace(
      input({
        har: harEntry({
          response: { status: 404 },
          _failureText: "net::ERR_ABORTED",
          _resourceType: "fetch",
        }),
      }),
    );
    expect(trace.network[0]).toMatchObject({
      failed: true,
      errorText: "net::ERR_ABORTED",
      resourceType: "fetch",
    });
  });

  test("live events omit undefined optional keys", () => {
    const trace = buildRichFlowTrace(
      input({
        liveNetwork: [{ requestId: "1", url: "https://x.example/", method: "GET", startedAt: 0 }],
      }),
    );
    const [entry] = trace.network;
    for (const key of ["status", "durationMs", "failed", "errorText", "resourceType"]) {
      expect(key in (entry ?? {})).toBe(false);
    }
  });
});

describe("trace positive key propagation", () => {
  test("live events propagate every optional field exactly", () => {
    const trace = buildRichFlowTrace(
      input({
        liveNetwork: [
          {
            requestId: "1",
            url: "https://x.example/",
            method: "POST",
            startedAt: 7,
            status: 503,
            durationMs: 44,
            failed: true,
            errorText: "net::ERR",
            resourceType: "xhr",
          },
        ],
      }),
    );
    expect(trace.network[0]).toEqual({
      url: "https://x.example/",
      method: "POST",
      startedAtMs: 7,
      status: 503,
      durationMs: 44,
      failed: true,
      errorText: "net::ERR",
      resourceType: "xhr",
    });
  });

  test("viewport, snapshots, error and non-empty stores are all present", () => {
    const trace = buildRichFlowTrace(
      input({
        viewport: { width: 100, height: 200 },
        domSnapshot: "<main/>",
        ariaSnapshot: "- main",
        error: { message: "boom", stack: "stack-trace" },
        domSnapshots: {
          snapshots: {
            abc: domEntry(),
          },
          steps: new Map(),
        },
      }),
    );
    expect(trace.viewport).toEqual({ width: 100, height: 200 });
    expect(trace.domSnapshot).toBe("<main/>");
    expect(trace.ariaSnapshot).toBe("- main");
    expect(trace.error).toEqual({ message: "boom", stack: "stack-trace" });
    expect(Object.keys(trace.domSnapshots ?? {})).toEqual(["abc"]);
  });
});

describe("trace top-level shape boundaries", () => {
  test("absent viewport, snapshot and error keys stay absent", () => {
    const trace = buildRichFlowTrace(input({}));
    for (const key of ["viewport", "domSnapshot", "ariaSnapshot", "error", "domSnapshots"]) {
      expect(key in trace).toBe(false);
    }
    expect(trace.consoleLogs).toEqual([]);
    expect(trace.jsErrors).toEqual([]);
    expect(trace.network).toEqual([]);
  });
});

describe("trace bundle writing boundaries", () => {
  test("writes exactly trace.json and trace-viewer.html into the output directory", () => {
    const dir = join(tempDir, "bundle-exact");
    const { traceJsonPath, traceViewerHtmlPath } = writeRichTraceBundle(
      buildRichFlowTrace(input({})),
      dir,
    );
    expect(traceJsonPath).toBe(join(dir, "trace.json"));
    expect(traceViewerHtmlPath).toBe(join(dir, "trace-viewer.html"));
  });
});

describe("trace viewer html escaping boundaries", () => {
  test("the dom snapshot store is stripped from the viewer payload", () => {
    const trace = buildRichFlowTrace(input({}));
    const entries = {
      abc: domEntry(),
    };
    const withStore = { ...trace, domSnapshots: entries };
    const html = renderTraceViewerHtml(withStore);
    expect(html).not.toContain('"domSnapshots"');
  });

  test("ampersands and unicode line separators are payload-escaped", () => {
    const trace = buildRichFlowTrace(
      input({ flowName: "a&b\u2028c\u2029d", error: { message: "x" } }),
    );
    const html = renderTraceViewerHtml(trace);
    const payload = /const TRACE = (.+);\n/.exec(html)?.[1] ?? "";
    expect(payload).toContain("a\\u0026b");
    expect(payload.includes("\u2028")).toBe(false);
    expect(payload.includes("\u2029")).toBe(false);
    expect(payload).toContain("\\u2028");
    expect(JSON.parse(payload)).toMatchObject({ flowName: "a&b\u2028c\u2029d" });
  });

  test("the title escapes html entities in flow and platform names", () => {
    const trace = buildRichFlowTrace(input({ flowName: '<b>&"x"', platform: "web" }));
    const html = renderTraceViewerHtml(trace);
    const titleMatch = /<title>([^<]*)<\/title>/.exec(html);
    expect(titleMatch?.[1]).toContain("&lt;b&gt;");
    expect(titleMatch?.[1]).toContain("&amp;");
    expect(titleMatch?.[1]).toContain("&quot;");
    expect(titleMatch?.[1]).not.toContain("<b>");
  });

  test("payload escaping roundtrips arbitrary names without raw angle brackets", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 60 }), (flowName) => {
        const trace = buildRichFlowTrace(input({ flowName }));
        const html = renderTraceViewerHtml(trace);
        const payload = /const TRACE = (.+);\n/.exec(html)?.[1] ?? "";
        expect(JSON.parse(payload).flowName).toBe(flowName);
        expect(payload.toLowerCase().includes("</script")).toBe(false);
        expect(payload.includes("<")).toBe(false);
        expect(payload.includes(">")).toBe(false);
      }),
      { numRuns: 40 },
    );
  });
});
