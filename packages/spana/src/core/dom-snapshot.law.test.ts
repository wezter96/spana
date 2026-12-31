import { expect, test } from "bun:test";
import fc from "fast-check";
import {
  createDomSnapshotStore,
  parseDomRect,
  parseDomSnapshots,
  sanitizeSnapshotHtml,
} from "./dom-snapshot.js";

// Fragments a hostile page could combine; the law: no dangerous tag, no on*=/srcdoc= attribute
// inside any HTML tag, no script URL inside any HTML attribute value, idempotence, and ordinary
// text mentioning onclick=/javascript: is left intact.
const fragment = fc.constantFrom(
  "<",
  ">",
  "/",
  "<!",
  "<!--",
  "-->",
  "<script>",
  "<SCRIPT ",
  "</script>",
  "<noscript>",
  "<meta ",
  "<scr",
  "ipt>",
  "<base href=x>",
  "<img",
  '<template shadowrootmode="open">',
  " src=",
  " onclick=",
  "/onerror=",
  "ONLOAD = ",
  "on",
  "load=",
  " srcdoc=",
  '"',
  "'",
  "=",
  " ",
  "\t",
  "\n",
  "javascript:",
  "java\tscript:",
  "vbscript:",
  "data:text/html,",
  "&#106;",
  "&#x6A;",
  "avascript",
  "&colon;",
  "&Tab;",
  ":",
  "alert(1)",
  "text",
  "<a",
  ".b=",
  "<style>",
  "</style>",
  "<svg>",
  "\u00a0",
  "\v",
  "<title>",
  "</title>",
  "<!x",
  "<!-->",
);

const html = fc.array(fragment, { maxLength: 40 }).map((parts) => parts.join(""));

const DANGEROUS_TAG_RE =
  /<\/?(?:script|noscript|meta|base|object|embed|frame|applet)(?=[\t\n\f\r />]|$)/i;

interface ParsedAttr {
  name: string;
  value: string;
}

function isWs(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

/** The attributes a browser gives the opening tag at `lt`, by the HTML standard's tokenizer rules. */
function attrsOfTagAt(out: string, lt: number): ParsedAttr[] {
  const attrs: ParsedAttr[] = [];
  let i = lt + 1;
  while (i < out.length && !/[\t\n\f\r />]/.test(out[i] ?? "")) i++;
  while (i < out.length && out[i] !== ">") {
    if (isWs(out[i] ?? "") || out[i] === "/") {
      i++;
      continue;
    }
    const ns = i++; // a leading "=" belongs to the name
    while (i < out.length && !/[\t\n\f\r />=]/.test(out[i] ?? "")) i++;
    const name = out.slice(ns, i).toLowerCase();
    while (i < out.length && isWs(out[i] ?? "")) i++;
    if (out[i] !== "=") continue; // without a value there is nothing to run
    i++;
    while (i < out.length && isWs(out[i] ?? "")) i++;
    const q = out[i];
    const quoted = q === '"' || q === "'";
    const vs = quoted ? ++i : i;
    while (i < out.length && (quoted ? out[i] !== q : !/[\t\n\f\r >]/.test(out[i] ?? ""))) i++;
    attrs.push({ name, value: out.slice(vs, i) });
    if (quoted) i++;
  }
  return attrs;
}

/**
 * Every "<" followed by a letter, wherever it stands: whether it opens a tag depends on what came
 * before (a title, a comment), so the law holds for all of them.
 */
function everyPossibleTag(out: string): ParsedAttr[] {
  return Array.from(out.matchAll(/<(?=[a-z])/gi)).flatMap((m) => attrsOfTagAt(out, m.index));
}

function decodeForCheck(value: string): string {
  return Array.from(
    value
      .replaceAll(/&#x6a;?/gi, "j")
      .replaceAll(/&#106;?/g, "j")
      .replaceAll(/&colon;?/gi, ":")
      .replaceAll(/&tab;?/gi, "")
      .replaceAll(/&newline;?/gi, ""),
  )
    .filter((c) => c.charCodeAt(0) > 0x20)
    .join("")
    .toLowerCase();
}

test("sanitizeSnapshotHtml leaves no executable markup inside tags and is idempotent", () => {
  fc.assert(
    fc.property(html, (input) => {
      const out = sanitizeSnapshotHtml(input);
      expect(DANGEROUS_TAG_RE.test(out)).toBe(false);
      for (const { name, value } of everyPossibleTag(out)) {
        expect(/^(?:on[a-z0-9_-]*|srcdoc)$/.test(name)).toBe(false);
        const decoded = decodeForCheck(value);
        expect(/^(?:javascript|vbscript|data:text\/html)/.test(decoded)).toBe(false);
      }
      expect(sanitizeSnapshotHtml(out)).toBe(out);
    }),
    { numRuns: 2000 },
  );
});

test.each([
  '<a.b="><script>alert(1)</script>',
  '</a.b="><script>alert(1)</script>',
  '<a.b=" onclick=x>',
  '<a b=c"d=" onclick=x>',
  "<!--><script>alert(1)</script>-->",
  '<title><a x="</title><script>alert(1)</script>">',
  '<!x<a b="><script>alert(1)</script>">',
  "<img</onerror=alert(1)>",
  '<a x"="><b y=" onclick=x z=">',
])("sanitizeSnapshotHtml is not fooled by markup only a browser reads as live: %s", (input) => {
  const out = sanitizeSnapshotHtml(input);
  expect(DANGEROUS_TAG_RE.test(out)).toBe(false);
  expect(everyPossibleTag(out).filter((attr) => attr.name.startsWith("on"))).toEqual([]);
});

test("sanitizeSnapshotHtml keeps a style sheet's end and meaning, whatever text it holds", () => {
  const page = (css: string) => `<style>${css}</style><main>Welcome</main>`;
  const plain = page('<!-- a > b { color: red } --> .x::before { content: "1 < 2" }');
  expect(sanitizeSnapshotHtml(plain)).toBe(plain);
  expect(sanitizeSnapshotHtml(page('.p::before { content: "<Back"; }'))).toBe(
    page('.p::before { content: "\\3c Back"; }'),
  );
  expect(sanitizeSnapshotHtml(page("/* don't */ @media (400px<width) { a { b: c } }"))).toBe(
    page("/* don't */ @media (400px< width) { a { b: c } }"),
  );
  const selfClosing = "<svg><style/></svg><main>Welcome</main>";
  expect(sanitizeSnapshotHtml(selfClosing)).toBe(selfClosing);
  const svg = "<svg><style><img src=x onerror=alert(1)></style></svg>";
  expect(sanitizeSnapshotHtml(svg)).not.toContain("<img");
});

test("sanitizeSnapshotHtml keeps the meaning of a quoted value that holds markup", () => {
  expect(sanitizeSnapshotHtml('<p title="a <b> c">x</p>')).toBe('<p title="a &lt;b> c">x</p>');
});

test("sanitizeSnapshotHtml preserves visible text mentioning event handlers or script schemes", () => {
  const safeText = fc.constantFrom(
    "onclick=foo",
    "javascript:bar",
    "onerror=alert(1)",
    "srcdoc=baz",
    "vbscript:x",
    "data:text/html,hi",
    "plain words",
    " ",
    ":",
  );
  const textBody = fc
    .array(safeText, { minLength: 1, maxLength: 12 })
    .map((parts) => parts.join(""));
  fc.assert(
    fc.property(textBody, (body) => {
      const doc = `<p>${body}</p>`;
      expect(sanitizeSnapshotHtml(doc)).toBe(doc);
    }),
    { numRuns: 200 },
  );
});

const rawSnapshot = (pageHtml: string | undefined, extra: Record<string, unknown> = {}) => ({
  html: pageHtml,
  bytes: pageHtml?.length ?? 900_000,
  url: "https://app.test/page",
  baseURI: "https://app.test/page/",
  title: "App",
  viewport: { width: 800, height: 600 },
  scroll: { x: 0, y: 0 },
  ...extra,
});
const exactSanitizerCases = (cases: readonly (readonly [string, string])[]) => {
  for (const [input, expected] of cases) expect(sanitizeSnapshotHtml(input)).toBe(expected);
};

test("entity decoding, controls, and quoting decide script URLs exactly", () => {
  exactSanitizerCases([
    ['<a href="java&#x09script:x">x</a>', '<a href="#">x</a>'],
    ['<a href="&TAB;javascript:x">x</a>', '<a href="#">x</a>'],
    ['<a href="&#X4A;avascript:x">x</a>', '<a href="#">x</a>'],
    ['<a href="j a v a script:x">x</a>', '<a href="#">x</a>'],
    ['<a href="&#x0;javascript:x">x</a>', '<a href="#">x</a>'],
    ['<a href="\x7fjavascript:x">x</a>', '<a href="\x7fjavascript:x">x</a>'],
    ['<a href="&#x110000;javascript:x">x</a>', '<a href="&#x110000;javascript:x">x</a>'],
    ['<a href="data:text&sol;html,x">x</a>', '<a href="#">x</a>'],
    ['<a href="&#106;avascript&colon;x">x</a>', '<a href="#">x</a>'],
    ['<a href="javascript:', '<a href="#"'],
    ["<a href='javascript:x'>x</a>", '<a href="#">x</a>'],
    ["<a href='j a v a script:x'>x</a>", '<a href="#">x</a>'],
    ["<a href=javascript:x>x</a>", '<a href="#">x</a>'],
    ["<a href=\"javascript:x'>x</a>", '<a href="#"'],
  ]);
});

test("alphabetic tag starts and HTML whitespace forms control attribute scanning", () => {
  exactSanitizerCases([
    ["<zap onclick=x>t</zap>", "<zap data-spana-blocked-onclick=x>t</zap>"],
    ["<Zap onclick=x>t</Zap>", "<Zap data-spana-blocked-onclick=x>t</Zap>"],
    ["<A onclick=x>t</A>", "<A data-spana-blocked-onclick=x>t</A>"],
    ["<{cript onclick=x>", "<{cript onclick=x>"],
    ["<1script onclick=x>", "<1script onclick=x>"],
    ["<iframe srcdocfoo=x></iframe>", "<iframe srcdocfoo=x></iframe>"],
    ['<img onclick\t="x">', '<img data-spana-blocked-onclick\t="x">'],
    ["<img onclick\n=\tx>", "<img data-spana-blocked-onclick\n=\tx>"],
    ["<img onclick\f= x>", "<img data-spana-blocked-onclick\f= x>"],
    ["<img onclick\r=x>", "<img data-spana-blocked-onclick\r=x>"],
    ['<img src="a>b" onclick="x">', '<img src="a>b" data-spana-blocked-onclick="x">'],
  ]);
});

test("every HTML whitespace form still terminates dangerous tag names", () => {
  for (const ws of [" ", "\t", "\n", "\r", "\f"]) {
    const input = `<script${ws}>x</script${ws}>`;
    expect(sanitizeSnapshotHtml(input)).toBe(`&lt;script${ws}>x&lt;/script${ws}>`);
  }
});

test("comments, doctype, and unclosed input remain inert byte-for-byte", () => {
  exactSanitizerCases([
    ["<!-- <script>x</script> --><p>y</p>", "<!-- &lt;script>x&lt;/script> --><p>y</p>"],
    ["<!-- unterminated <script>", "<!-- unterminated &lt;script>"],
    ["<!DOCTYPE html><p>x</p>", "<!DOCTYPE html><p>x</p>"],
    ["<!doctype html", "<!doctype html"],
    ["<!doctype html><script>x</script>", "<!doctype html>&lt;script>x&lt;/script>"],
  ]);
});

test("style escaping handles quotes, escapes, newlines, and unterminated constructs exactly", () => {
  exactSanitizerCases([
    ['<style>.a{content:"a\\"<script>"}</style>', '<style>.a{content:"a\\"\\3c script>"}</style>'],
    ["<style>.a{content:'<script>'}</style>", "<style>.a{content:'\\3c script>'}</style>"],
    ["<style>.a{content:'a\\'<script>'}</style>", "<style>.a{content:'a\\'\\3c script>'}</style>"],
    ['<style>.a{content:"line\n<script>"}</style>', '<style>.a{content:"line\n< script>"}</style>'],
    ['<style>.a{content:"a\\x<script>"}</style>', '<style>.a{content:"a\\x\\3c script>"}</style>'],
    [
      '<style>.a{content:"unclosed<script>}</style>',
      '<style>.a{content:"unclosed\\3c script>}</style>',
    ],
    ["<style>.a{content:'a\\x<script>'}</style>", "<style>.a{content:'a\\x\\3c script>'}</style>"],
    [
      "<style>.a{content:'unclosed<script>}</style>",
      "<style>.a{content:'unclosed\\3c script>}</style>",
    ],
    ["<style>.a{/*unclosed<script>}</style>", "<style>.a{/*unclosed\\3c script>}</style>"],
    ['<style >.p{content:"<x"}</style>', '<style >.p{content:"\\3c x"}</style>'],
  ]);
});

test("iframe restoration decodes decimal, hex, and quote srcdoc entities exactly", () => {
  const expected =
    '<iframe data-spana-iframe="1" srcdoc="&lt;p data-x=&quot;A&amp;B&quot;&gt;x&lt;/p&gt;"></iframe>';
  for (const encoded of [
    "&#60;p data-x=&#34;A&#38;B&#34;&#62;x&#60;/p&#62;",
    "&#x3c;p data-x=&#x22;A&#x26;B&#x22;&#x3e;x&#x3c;/p&#x3e;",
    "&lt;p data-x=&quot;A&amp;B&quot;&gt;x&lt;/p&gt;",
  ]) {
    const store = createDomSnapshotStore();
    const input = `<iframe data-spana-iframe="1" data-spana-srcdoc="${encoded}"></iframe>`;
    const id = store.add(rawSnapshot(input, { baseURI: undefined }), 1).id ?? "";
    expect(store.snapshots[id]?.html).toBe(expected);
  }

  const apostrophe = createDomSnapshotStore();
  const input =
    '<iframe data-spana-iframe="1" data-spana-srcdoc="&lt;p data-x=&apos;A&apos;&gt;x&lt;/p&gt;"></iframe>';
  const id = apostrophe.add(rawSnapshot(input, { baseURI: undefined }), 1).id ?? "";
  expect(apostrophe.snapshots[id]?.html).toBe(
    '<iframe data-spana-iframe="1" srcdoc="&lt;p data-x=\'A\'&gt;x&lt;/p&gt;"></iframe>',
  );
});

test("unterminated iframe srcdoc quotes keep mismatched trailing text exactly", () => {
  const cases: readonly [string, string][] = [
    [
      '<iframe data-spana-iframe="1" data-spana-srcdoc="',
      '<iframe data-spana-iframe="1" srcdoc=""',
    ],
    [
      '<iframe data-spana-iframe="1" data-spana-srcdoc="x\'',
      '<iframe data-spana-iframe="1" srcdoc="x\'"',
    ],
  ];
  for (const [input, expected] of cases) {
    const store = createDomSnapshotStore();
    const id = store.add(rawSnapshot(input, { baseURI: undefined }), 1).id ?? "";
    expect(store.snapshots[id]?.html).toBe(expected);
  }
});

test("iframe promotion requires the exact marker but keeps comments inert", () => {
  const inner = "&lt;p&gt;x&lt;/p&gt;";
  const cases: readonly [string, string][] = [
    [
      `<iframe data-spana-iframe="01" data-spana-srcdoc="${inner}"></iframe>`,
      '<iframe data-spana-iframe="01" ></iframe>',
    ],
    [
      `<iframe data-spana-iframe data-spana-srcdoc="${inner}"></iframe>`,
      "<iframe data-spana-iframe ></iframe>",
    ],
    [
      `<iframe DATA-SPANA-IFRAME="1" DATA-SPANA-SRCDOC="${inner}"></iframe>`,
      '<iframe DATA-SPANA-IFRAME="1" srcdoc="&lt;p&gt;x&lt;/p&gt;"></iframe>',
    ],
    [
      `<iframe data-owner="1" data-spana-srcdoc="${inner}"></iframe>`,
      '<iframe data-owner="1" ></iframe>',
    ],
    [
      `<!-- <iframe data-spana-iframe="1" data-spana-srcdoc="${inner}"></iframe> -->`,
      `<!-- &lt;iframe data-spana-iframe="1" data-spana-srcdoc="${inner}">&lt;/iframe> -->`,
    ],
  ];
  for (const [input, expected] of cases) {
    const store = createDomSnapshotStore();
    const id = store.add(rawSnapshot(input, { baseURI: undefined }), 1).id ?? "";
    expect(store.snapshots[id]?.html).toBe(expected);
  }
});

test("parseDomRect requires finite coordinates and nonnegative finite dimensions", () => {
  const valid = { x: 0, y: -0, width: 0, height: 1 };
  expect(parseDomRect(valid)).toEqual(valid);
  expect(parseDomRect({ x: 0, y: 0, width: 1, height: 0 })).toEqual({
    x: 0,
    y: 0,
    width: 1,
    height: 0,
  });
  for (const value of [
    undefined,
    null,
    [],
    {},
    { x: 0, y: 0, width: -1, height: 1 },
    { x: 0, y: 0, width: 1, height: -0.1 },
    { x: Number.NaN, y: 0, width: 1, height: 1 },
    { x: 0, y: Infinity, width: 1, height: 1 },
    { x: 0, y: 0, width: Infinity, height: 1 },
    { x: 0, y: 0, width: 1 },
  ]) {
    expect(parseDomRect(value)).toBeUndefined();
  }
});

test("parseDomSnapshots drops malformed metadata and treats non-string html as truncated", () => {
  const good = { ...rawSnapshot("<p>x</p>"), timestampMs: 3 };
  for (const [key, mutation] of [
    ["no-viewport", { viewport: undefined }],
    ["bad-viewport", { viewport: { width: -1, height: 2 } }],
    ["string-viewport", { viewport: { width: "800", height: 600 } }],
    ["no-scroll", { scroll: undefined }],
    ["bad-scroll", { scroll: { x: 0, y: Infinity } }],
    ["no-bytes", { bytes: undefined }],
    ["nan-bytes", { bytes: Number.NaN }],
    ["negative-bytes", { bytes: -1 }],
    ["fractional-bytes", { bytes: 1.5 }],
    ["no-time", { timestampMs: undefined }],
    ["negative-time", { timestampMs: -1 }],
    ["bad-url", { url: 7 }],
    ["bad-title", { title: null }],
  ] as const) {
    const parsed = parseDomSnapshots({ [key]: { ...good, ...mutation } });
    expect(parsed.size).toBe(0);
  }
  const parsed = parseDomSnapshots({
    missing: { ...good, html: undefined },
    nulled: { ...good, html: null },
    numeric: { ...good, html: 4 },
    good,
  });
  expect(parsed.get("missing")?.truncated).toBe(true);
  expect(parsed.get("nulled")?.truncated).toBe(true);
  expect(parsed.get("numeric")?.truncated).toBe(true);
  expect(parsed.get("good")?.html).toBe("<p>x</p>");
  const zero = parseDomSnapshots({ zero: { ...good, bytes: 0, timestampMs: 0 } });
  expect(zero.get("zero")).toMatchObject({ bytes: 0, timestampMs: 0 });
});

test("store byte caps are inclusive exactly at the per-snapshot and total limits", () => {
  const markup = `<p>${"x".repeat(19)}</p>`;
  const size = new TextEncoder().encode(markup).length;
  const exactStore = createDomSnapshotStore(size, 10_000);
  const aboveStore = createDomSnapshotStore(size - 1, 10_000);
  const exactId = exactStore.add(rawSnapshot(markup, { baseURI: undefined }), 1).id ?? "";
  const aboveId = aboveStore.add(rawSnapshot(markup, { baseURI: undefined }), 1).id ?? "";
  expect(exactStore.snapshots[exactId]?.html).toBe(markup);
  expect(aboveStore.snapshots[aboveId]?.truncated).toBe(true);

  const totalStore = createDomSnapshotStore(10_000, size);
  expect(totalStore.add(rawSnapshot(markup, { baseURI: undefined }), 1).id).toBeDefined();
  expect(
    totalStore.add(rawSnapshot(markup.replace("x", "y"), { baseURI: undefined }), 2).id,
  ).toBeUndefined();
});

test("store rejects non-object raw payloads but still returns a valid action target", () => {
  const store = createDomSnapshotStore();
  const target = { x: 1, y: 2, width: 3, height: 4 };
  expect(store.add(null, 1)).toEqual({});
  expect(store.add([], 1)).toEqual({});
  expect(store.add({ target, viewport: null }, 1)).toEqual({ target });
});

test("base URI insertion is protocol-gated and head-aware", () => {
  const body = "<html><head data-x=1></head><body>x</body></html>";
  const headChecks: [string, string, boolean][] = [];
  for (const [baseURI, shouldAdd] of [
    ["https://app.test/", true],
    ["http://app.test/", true],
    ["file:///tmp/page", true],
    ["xhttps://app.test/", false],
    ["ftp://app.test/", false],
    ["javascript:alert(1)", false],
    ["", false],
  ] as const) {
    const store = createDomSnapshotStore();
    const id = store.add(rawSnapshot(body, { baseURI }), 1).id ?? "";
    const outputHtml = store.snapshots[id]?.html ?? "";
    expect(outputHtml.includes(`<base href="${baseURI}">`)).toBe(shouldAdd);
    headChecks.push([outputHtml, baseURI, shouldAdd]);
  }
  for (const [outputHtml, baseURI, shouldAdd] of headChecks) {
    expect(outputHtml.includes(`<head data-x=1><base href="${baseURI}"></head>`)).toBe(shouldAdd);
  }
  const store = createDomSnapshotStore();
  const id = store.add(rawSnapshot("<p>x</p>", { baseURI: "https://app.test/" }), 1).id ?? "";
  expect(store.snapshots[id]?.html?.startsWith('<base href="https://app.test/">')).toBe(true);
});

test("snapshot ids keep both 32-bit hash lanes padded to hexadecimal bytes", () => {
  const firstStore = createDomSnapshotStore();
  const firstId = firstStore.add(rawSnapshot("<p>14</p>", { baseURI: undefined }), 1).id;
  expect(firstId).toBe("0c8903c1309083fa");
  const secondStore = createDomSnapshotStore();
  const secondId = secondStore.add(rawSnapshot("<p>15</p>", { baseURI: undefined }), 1).id;
  expect(secondId).toBe("dd0bb82e0be0f147");
});

test("a non-string baseURI is ignored without changing the snapshot", () => {
  const store = createDomSnapshotStore();
  const id = store.add(rawSnapshot("<p>x</p>", { baseURI: 7 }), 1).id ?? "";
  expect(store.snapshots[id]?.html).toBe("<p>x</p>");
});

test("store returns action targets both for stored and budget-rejected snapshots", () => {
  const target = { x: 1, y: 2, width: 3, height: 4 };
  const storedStore = createDomSnapshotStore();
  const stored = storedStore.add(rawSnapshot("<p>x</p>", { target }), 1);
  expect(stored.id).toBeDefined();
  expect(stored.target).toEqual(target);

  const markup = `<p>${"x".repeat(19)}</p>`;
  const size = new TextEncoder().encode(markup).length;
  const fullStore = createDomSnapshotStore(10_000, size);
  fullStore.add(rawSnapshot(markup, { baseURI: undefined }), 1);
  expect(fullStore.add(rawSnapshot("<p>y</p>", { baseURI: undefined, target }), 2)).toEqual({
    target,
  });
});

test("a truncated snapshot does not consume the total storage budget", () => {
  const markup = `<p>${"x".repeat(19)}</p>`;
  const size = new TextEncoder().encode(markup).length;
  const store = createDomSnapshotStore(size - 1, size);
  const truncated = store.add(rawSnapshot(markup, { baseURI: undefined }), 1).id ?? "";
  expect(store.snapshots[truncated]?.truncated).toBe(true);
  expect(
    store.add(rawSnapshot(markup.replace("x", "y"), { baseURI: undefined }), 2).id,
  ).toBeDefined();
});

test("base insertion respects quoted greater-than signs in head attributes", () => {
  const store = createDomSnapshotStore();
  const body = '<html><head data-x="a>b"></head><body>x</body></html>';
  const id = store.add(rawSnapshot(body, { baseURI: "https://app.test/" }), 1).id ?? "";
  expect(store.snapshots[id]?.html).toBe(
    '<html><head data-x="a>b"><base href="https://app.test/"></head><body>x</body></html>',
  );
});

test("store drops negative byte and clock metadata instead of storing corrupt entries", () => {
  for (const mutation of [{ bytes: -1 }, { bytes: 1.5 }, { timestampMs: -1 }]) {
    const store = createDomSnapshotStore();
    const raw = { ...rawSnapshot(undefined), ...mutation };
    expect(store.add(raw, mutation.timestampMs ?? 1)).toEqual({});
    expect(Object.keys(store.snapshots)).toEqual([]);
  }
});

test("an omitted zero-byte snapshot keeps its exact zero byte count", () => {
  const store = createDomSnapshotStore();
  const id = store.add({ ...rawSnapshot(undefined), bytes: 0 }, 1).id ?? "";
  expect(store.snapshots[id]).toMatchObject({ bytes: 0, truncated: true });
});

test("truncated snapshot ids include their byte sizes", () => {
  const store = createDomSnapshotStore();
  const first = store.add({ ...rawSnapshot(undefined), bytes: 10 }, 1).id;
  const second = store.add({ ...rawSnapshot(undefined), bytes: 11 }, 2).id;
  expect(first).toBeDefined();
  expect(second).toBeDefined();
  expect(first).not.toBe(second);
  expect(store.snapshots[first ?? ""]?.bytes).toBe(10);
  expect(store.snapshots[second ?? ""]?.bytes).toBe(11);
});

test("an unclosed head opener uses the no-head base fallback", () => {
  const store = createDomSnapshotStore();
  const body = '<head data-x="unclosed';
  const id = store.add(rawSnapshot(body, { baseURI: "https://app.test/" }), 1).id ?? "";
  expect(store.snapshots[id]?.html).toBe(`<base href="https://app.test/">${body}`);
});
