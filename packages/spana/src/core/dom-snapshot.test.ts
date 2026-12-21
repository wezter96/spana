import { describe, expect, test } from "bun:test";
import {
  createDomSnapshotStore,
  domSnapshotScript,
  parseDomRect,
  parseDomSnapshots,
  sanitizeSnapshotHtml,
} from "./dom-snapshot.js";
import { buildRichFlowTrace, renderTraceViewerHtml } from "./trace-viewer.js";

function raw(html: string | undefined, extra: Record<string, unknown> = {}) {
  return {
    html,
    bytes: html?.length ?? 900_000,
    url: "http://127.0.0.1/app",
    baseURI: "http://127.0.0.1/app/",
    title: "App",
    viewport: { width: 800, height: 600 },
    scroll: { x: 0, y: 40 },
    ...extra,
  };
}

describe("sanitizeSnapshotHtml", () => {
  test("escapes script tags, renames on* handlers and blanks javascript: URLs", () => {
    const out = sanitizeSnapshotHtml(
      `<body><script>alert(1)</script><SCRIPT src=x></SCRIPT><button onclick="go()" ` +
        `ONMOUSEOVER='x'>Go</button><img/onerror=alert(1) src=a.png>` +
        `<a href="javascript:alert(1)">a</a><a href=' java&#x09;script:x'>b</a>` +
        `<a href=&#106;avascript&colon;x>c</a><iframe srcdoc="<b>x</b>"></iframe></body>`,
    );
    expect(out).not.toMatch(/<script/i);
    expect(out).not.toMatch(/[\s/"']on[a-z]+\s*=/i);
    expect(out).not.toMatch(/javascript|&#106;/i);
    expect(out).not.toMatch(/\ssrcdoc=/i);
    expect(out).toContain("data-spana-blocked-onclick=");
    expect(out).toContain("src=a.png");
    expect(out).toContain('<a href="#">a</a>');
  });

  test("defeats split tags that reassemble after a naive delete", () => {
    expect(sanitizeSnapshotHtml("<scr<script>ipt>alert(1)</script>")).not.toMatch(/<script/i);
  });

  test("leaves ordinary markup alone and is idempotent", () => {
    const html = '<p class="on" data-x="1">online = yes</p><a href="/next">next</a>';
    expect(sanitizeSnapshotHtml(html)).toBe(html);
    const dirty = '<a onclick="x" href="javascript:y">z</a><script>';
    const once = sanitizeSnapshotHtml(dirty);
    expect(sanitizeSnapshotHtml(once)).toBe(once);
  });
});

describe("createDomSnapshotStore", () => {
  test("dedupes identical snapshots by content hash and adds a <base>", () => {
    const store = createDomSnapshotStore();
    const html = "<!DOCTYPE html><html><head></head><body><p>hi</p></body></html>";
    const a = store.add(raw(html), 1);
    const b = store.add(raw(html), 2);
    const c = store.add(raw(html.replace("hi", "bye")), 3);
    expect(a.id).toBeDefined();
    expect(b.id).toBe(a.id);
    expect(c.id).not.toBe(a.id);
    expect(Object.keys(store.snapshots)).toHaveLength(2);
    const entry = store.snapshots[a.id ?? ""];
    expect(entry?.timestampMs).toBe(1);
    expect(entry?.html).toContain('<head><base href="http://127.0.0.1/app/"></head>');
  });

  test("different scroll positions are different snapshots", () => {
    const store = createDomSnapshotStore();
    const a = store.add(raw("<p>x</p>"), 1);
    const b = store.add(raw("<p>x</p>", { scroll: { x: 0, y: 0 } }), 2);
    expect(a.id).not.toBe(b.id);
  });

  test("keeps a truncated entry without HTML when the page is over the cap", () => {
    const store = createDomSnapshotStore(1024);
    const big = store.add(raw(`<p>${"x".repeat(2048)}</p>`), 1);
    const omitted = store.add(raw(undefined), 2);
    for (const id of [big.id, omitted.id]) {
      const entry = store.snapshots[id ?? ""];
      expect(entry?.truncated).toBe(true);
      expect(entry?.html).toBeUndefined();
      expect(entry?.bytes).toBeGreaterThan(1024);
    }
  });

  test("stops storing new snapshots past the total budget", () => {
    const store = createDomSnapshotStore(4096, 150);
    expect(store.add(raw(`<p>${"a".repeat(60)}</p>`), 1).id).toBeDefined();
    expect(store.add(raw(`<p>${"b".repeat(60)}</p>`), 2).id).toBeUndefined();
  });

  test("returns the action target even when the page data is unusable", () => {
    const store = createDomSnapshotStore();
    const target = { x: 1, y: 2, width: 3, height: 4 };
    expect(store.add({ target, viewport: "nope" }, 1)).toEqual({ target });
    expect(store.add("garbage", 1)).toEqual({});
  });
});

describe("trace.json compatibility", () => {
  test("parses old traces without snapshots and drops malformed entries", () => {
    expect(parseDomSnapshots(undefined).size).toBe(0);
    expect(parseDomSnapshots([1, 2]).size).toBe(0);
    const parsed = parseDomSnapshots(
      JSON.parse(
        JSON.stringify({
          good: { ...raw("<p>x</p>"), timestampMs: 5 },
          truncated: { ...raw(undefined), timestampMs: 5 },
          bad: { html: "<p>x</p>" },
          ["__proto__"]: { ...raw("<p>p</p>"), timestampMs: 5 },
        }),
      ),
    );
    expect([...parsed.keys()].toSorted()).toEqual(["__proto__", "good", "truncated"]);
    expect(parsed.get("truncated")?.truncated).toBe(true);
    expect(parsed.get("missing")).toBeUndefined();
    expect(parseDomRect({ x: 1, y: 2, width: -1, height: 1 })).toBeUndefined();
    expect(parseDomRect({ x: 1, y: 2, width: 3, height: Number.NaN })).toBeUndefined();
  });

  test("builds a trace with step refs and keeps snapshots out of trace-viewer.html", () => {
    const store = createDomSnapshotStore();
    const before = store.add(raw("<p>before</p>"), 10);
    const step = { command: "tap", status: "passed" as const, durationMs: 5 };
    const trace = buildRichFlowTrace({
      flowName: "f",
      platform: "web",
      status: "passed",
      durationMs: 5,
      steps: [step, { command: "assert", status: "passed", durationMs: 1 }],
      domSnapshots: {
        snapshots: store.snapshots,
        steps: new Map([
          [
            step,
            {
              ...(before.id ? { beforeSnapshotId: before.id } : {}),
              targetRect: { x: 1, y: 2, width: 3, height: 4 },
              wallTimeMs: { start: 10, end: 15 },
            },
          ],
        ]),
      },
    });
    expect(trace.steps[0]?.beforeSnapshotId).toBe(before.id);
    expect(trace.steps[0]?.targetRect).toEqual({ x: 1, y: 2, width: 3, height: 4 });
    expect(trace.steps[1]?.beforeSnapshotId).toBeUndefined();
    expect(Object.keys(trace.domSnapshots ?? {})).toEqual([before.id ?? ""]);
    expect(renderTraceViewerHtml(trace)).not.toContain("before</p>");

    const old = buildRichFlowTrace({ ...trace, steps: [step], domSnapshots: undefined });
    expect(old.domSnapshots).toBeUndefined();
  });
});

test("domSnapshotScript calls the page serializer with the phase and cap", () => {
  expect(domSnapshotScript("after", 2048).endsWith('("after", 2048)')).toBe(true);
});
