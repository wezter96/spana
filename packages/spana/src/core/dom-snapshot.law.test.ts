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
);

const html = fc.array(fragment, { maxLength: 40 }).map((parts) => parts.join(""));

const DANGEROUS_TAG_RE =
  /<\/?(?:script|noscript|meta|base|object|embed|frame|applet)(?![a-z0-9:-])/i;

interface ParsedAttr {
  name: string;
  value: string;
}

function isAlpha(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z");
}

function isWs(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

function isTagHead(input: string, idx: number): boolean {
  const next = input[idx + 1] ?? "";
  return isAlpha(next) || (next === "/" && isAlpha(input[idx + 2] ?? ""));
}

/** Independent HTML opening-tag attribute scanner for the property test. */
function collectTagAttrs(out: string): { attrs: ParsedAttr[]; tags: string[] } {
  const attrs: ParsedAttr[] = [];
  const tags: string[] = [];
  let i = 0;
  while (i < out.length) {
    const lt = out.indexOf("<", i);
    if (lt === -1) break;
    if (out.startsWith("<!--", lt)) {
      const end = out.indexOf("-->", lt + 4);
      i = end === -1 ? out.length : end + 3;
      continue;
    }
    if (out.slice(lt, lt + 9).toLowerCase() === "<!doctype") {
      const gt = out.indexOf(">", lt + 9);
      i = gt === -1 ? out.length : gt + 1;
      continue;
    }
    if (out[lt + 1] === "/") {
      const first = out[lt + 2] ?? "";
      if (isAlpha(first)) {
        let end = lt + 3;
        while (end < out.length && /[a-z0-9:-]/i.test(out[end] ?? "")) end++;
        tags.push(`/${out.slice(lt + 2, end).toLowerCase()}`);
        i = end;
        continue;
      }
      i = lt + 1;
      continue;
    }
    if (!isAlpha(out[lt + 1] ?? "")) {
      i = lt + 1;
      continue;
    }
    let nameEnd = lt + 2;
    while (nameEnd < out.length && /[a-z0-9:-]/i.test(out[nameEnd] ?? "")) nameEnd++;
    tags.push(out.slice(lt + 1, nameEnd).toLowerCase());
    i = nameEnd;
    while (i < out.length) {
      const ch = out[i] ?? "";
      if (ch === ">") {
        i++;
        break;
      }
      if (ch === "<" && isTagHead(out, i)) break;
      if (isWs(ch) || ch === "/" || ch === '"' || ch === "'" || ch === "=") {
        i++;
        continue;
      }
      const ns = i;
      while (i < out.length && !/[\s/>="'<]/.test(out[i] ?? "")) i++;
      const name = out.slice(ns, i);
      if (name.length === 0) {
        i++;
        continue;
      }
      while (i < out.length && isWs(out[i] ?? "")) i++;
      if (out[i] !== "=") continue;
      i++;
      while (i < out.length && isWs(out[i] ?? "")) i++;
      const q = out[i];
      let value = "";
      if (q === '"' || q === "'") {
        const vs = ++i;
        while (i < out.length && out[i] !== q) i++;
        value = out.slice(vs, i);
        if (out[i] === q) i++;
      } else {
        const vs = i;
        while (
          i < out.length &&
          !/[\s>"']/.test(out[i] ?? "") &&
          !(out[i] === "<" && isTagHead(out, i))
        ) {
          i++;
        }
        value = out.slice(vs, i);
      }
      attrs.push({ name: name.toLowerCase(), value });
    }
  }
  return { attrs, tags };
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
      const { attrs, tags } = collectTagAttrs(out);
      for (const tag of tags) {
        const bare = tag.startsWith("/") ? tag.slice(1) : tag;
        expect(DANGEROUS_TAG_RE.test(`<${bare}`)).toBe(false);
      }
      for (const { name, value } of attrs) {
        expect(/^(?:on[a-z0-9_-]*|srcdoc)$/.test(name)).toBe(false);
        const decoded = decodeForCheck(value);
        expect(/^(?:javascript|vbscript|data:text\/html)/.test(decoded)).toBe(false);
      }
      expect(sanitizeSnapshotHtml(out)).toBe(out);
    }),
    { numRuns: 2000 },
  );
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
