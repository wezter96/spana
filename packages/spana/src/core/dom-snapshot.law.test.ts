import { expect, test } from "bun:test";
import fc from "fast-check";
import { sanitizeSnapshotHtml } from "./dom-snapshot.js";

// Fragments a hostile page could combine; the law: no script tag, no on*= handler and no
// javascript: value survives, and a second pass changes nothing.
const fragment = fc.constantFrom(
  "<",
  ">",
  "/",
  "<script>",
  "<SCRIPT ",
  "</script>",
  "<scr",
  "ipt>",
  "<base href=x>",
  "<img",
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

function attrValues(out: string): string[] {
  return [...out.matchAll(/=\s*("[^"]*"|'[^']*'|[^\s>"']+)/g)].map((m) => m[1] ?? "");
}

test("sanitizeSnapshotHtml leaves no executable markup and is idempotent", () => {
  fc.assert(
    fc.property(html, (input) => {
      const out = sanitizeSnapshotHtml(input);
      expect(out).not.toMatch(/<\/?(?:script|base)(?![a-z0-9-])/i);
      expect(out).not.toMatch(/[\s/"'](?:on[a-z0-9_-]*|srcdoc)\s*=/i);
      for (const value of attrValues(out)) {
        const decoded = Array.from(
          value
            .replaceAll(/&#x6a;?/gi, "j")
            .replaceAll(/&#106;?/g, "j")
            .replaceAll(/&colon;?/gi, ":")
            .replaceAll(/&tab;?/gi, ""),
        )
          .filter((c) => c.charCodeAt(0) > 0x20 && c !== '"' && c !== "'")
          .join("")
          .toLowerCase();
        expect(decoded.startsWith("javascript:")).toBe(false);
      }
      expect(sanitizeSnapshotHtml(out)).toBe(out);
    }),
    { numRuns: 2000 },
  );
});
