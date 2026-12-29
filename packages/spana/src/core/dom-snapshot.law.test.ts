import { expect, test } from "bun:test";
import fc from "fast-check";
import { sanitizeSnapshotHtml } from "./dom-snapshot.js";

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
