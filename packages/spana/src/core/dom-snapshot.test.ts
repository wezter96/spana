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

  test("defeats split tags and malformed prefixes that reassemble after a naive delete", () => {
    expect(sanitizeSnapshotHtml("<scr<script>ipt>alert(1)</script>")).not.toMatch(/<script/i);
    expect(sanitizeSnapshotHtml("<scr</script>ipt>")).not.toMatch(/<\/?script/i);
    expect(sanitizeSnapshotHtml("<!<script>alert(1)</script>")).not.toMatch(/<script/i);
  });

  test("neutralizes noscript, meta, object, embed, frame, applet, vbscript and data:text/html", () => {
    const out = sanitizeSnapshotHtml(
      `<noscript><img src=x></noscript><meta http-equiv="refresh"><object data="x"></object>` +
        `<embed src="x"><frame src="x"><applet></applet>` +
        `<a href="vbscript:msgbox(1)">v</a><a href="data:text/html,<script>1</script>">d</a>` +
        `<img src="data:image/png;base64,AAAA">`,
    );
    expect(out).not.toMatch(/<\/?(?:noscript|meta|object|embed|frame|applet|script)(?![a-z0-9-])/i);
    expect(out).toContain('<a href="#">v</a>');
    expect(out).toContain('<a href="#">d</a>');
    expect(out).toContain('src="data:image/png;base64,AAAA"');
  });

  test("handles unclosed tags and attributes immediately after quotes", () => {
    const unclosed = sanitizeSnapshotHtml("<img onclick=alert(1)");
    expect(unclosed).toContain("data-spana-blocked-onclick=");
    const unclosedUrl = sanitizeSnapshotHtml('<a href="javascript:alert(1)');
    expect(unclosedUrl).toBe('<a href="#"');
    const glued = sanitizeSnapshotHtml('<img src="x"onerror=alert(1)>');
    expect(glued).toContain("data-spana-blocked-onerror=");
  });

  test("preserves visible text mentioning onclick= or javascript: and leaves ordinary markup alone", () => {
    const html =
      '<p class="on" data-x="1">online = yes; Use onclick=foo or javascript:bar carefully</p>' +
      "<p>Mention onerror=1 and srcdoc=2 safely</p>" +
      '<a href="/next">javascript:not-a-url</a>';
    expect(sanitizeSnapshotHtml(html)).toBe(html);
    const dirty = '<button onclick="x()">Use onclick= carefully</button><script>';
    const once = sanitizeSnapshotHtml(dirty);
    expect(once).toContain(">Use onclick= carefully</button>");
    expect(once).toContain("data-spana-blocked-onclick=");
    expect(once).not.toMatch(/<script/i);
    expect(sanitizeSnapshotHtml(once)).toBe(once);
  });

  test("preserves Declarative Shadow DOM templates and rasterized canvas images", () => {
    const html =
      '<my-card><template shadowrootmode="open"><style data-spana-inlined="">:host{color:red}</style>' +
      "<p>Shadow onclick=ok</p></template></my-card>" +
      '<img data-spana-canvas="1" src="data:image/png;base64,iVBORw0KGgo=" width="40" height="20" style="width:40px;height:20px">';
    expect(sanitizeSnapshotHtml(html)).toBe(html);
  });
});

describe("createDomSnapshotStore", () => {
  test("restores an iframe that follows a style sheet with a comment opener in a string", () => {
    const store = createDomSnapshotStore();
    const added = store.add(
      raw(
        `<body><style>.a::before { content: "<!--"; }</style>` +
          `<iframe data-spana-iframe="1" data-spana-srcdoc="&lt;p&gt;inside&lt;/p&gt;"></iframe></body>`,
      ),
      1,
    );
    expect(store.snapshots[added.id ?? ""]?.html).toContain(' srcdoc="&lt;p&gt;inside');
  });

  test("promotes data-spana-srcdoc on marked iframes after recursive sanitization up to depth 2", () => {
    const esc = (s: string) =>
      s
        .replaceAll("&", "&amp;")
        .replaceAll('"', "&quot;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;");
    const store = createDomSnapshotStore();
    const depth3 = `<iframe data-spana-iframe="1" data-spana-srcdoc="${esc("<p>too deep</p>")}"></iframe>`;
    const depth2 = `<html><body><p>d2</p>${depth3}</body></html>`;
    const depth1 =
      `<!DOCTYPE html><html><body><p>inner onclick=ok</p><script>bad()</script>` +
      `<a href="javascript:alert(1)">x</a>` +
      `<iframe data-spana-iframe="1" data-spana-srcdoc="${esc(depth2)}"></iframe>` +
      `</body></html>`;
    const outer =
      `<!DOCTYPE html><html><head></head><body>` +
      `<iframe data-spana-iframe="1" data-spana-srcdoc="${esc(depth1)}"></iframe>` +
      `<iframe data-spana-srcdoc="${esc("<p>unmarked</p>")}"></iframe>` +
      `<div data-spana-iframe="1" data-spana-srcdoc="${esc("<p>not-iframe</p>")}"></div>` +
      `</body></html>`;

    const added = store.add(raw(outer), 1);
    const html = store.snapshots[added.id ?? ""]?.html ?? "";
    expect(html).toContain('data-spana-iframe="1"');
    expect(html).toContain('srcdoc="');
    expect(html).not.toMatch(/<iframe[^>]*\sdata-spana-srcdoc=/i);
    expect(html).not.toMatch(/<div[^>]*\ssrcdoc=/i);
    expect(html).toContain("inner onclick=ok");
    expect(html).toContain("d2");
    expect(html).not.toContain("too deep");
    expect(html).not.toContain("unmarked");
    expect(html).not.toMatch(/<script|&lt;script|javascript:/i);
    expect(html).toContain("&amp;lt;script&gt;bad()&amp;lt;/script&gt;");
  });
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
