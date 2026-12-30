import { afterAll, describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectDiagnosticSections } from "./failure-diagnostics.js";

interface GeneratedElement {
  readonly id: string;
  readonly children: readonly GeneratedElement[];
}

const dir = mkdtempSync(join(tmpdir(), "spana-diagnostics-law-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function countElements(element: GeneratedElement): number {
  let count = 0;
  const stack: GeneratedElement[] = [element];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) break;
    count += 1;
    stack.push(...current.children);
  }
  return count;
}

const elementTree: fc.Arbitrary<GeneratedElement> = fc.letrec<{ node: GeneratedElement }>(
  (tie) => ({
    node: fc.record({
      id: fc.stringMatching(/^[a-z0-9_-]{0,12}$/),
      children: fc.oneof(
        { depthSize: "small" },
        fc.constant([]),
        fc.array(tie("node"), { maxLength: 3 }),
      ),
    }),
  }),
).node;

describe("failure diagnostics laws", () => {
  test("hierarchy previews count every generated node exactly once", () => {
    let index = 0;
    fc.assert(
      fc.property(elementTree, (tree) => {
        index += 1;
        const path = join(dir, `hierarchy-${index}.json`);
        writeFileSync(path, JSON.stringify(tree));
        const [section] = collectDiagnosticSections([
          { name: "app-hierarchy", contentType: "application/json", path },
        ]);
        const nodeCount = countElements(tree);
        const visibleCount = Math.min(nodeCount, 24);
        const lines = section?.body.split("\n") ?? [];
        const elementLines = lines.filter((line) => line.includes("- "));
        expect(elementLines).toHaveLength(visibleCount);
        const tail = lines.at(-1);
        expect(nodeCount > 24 ? tail : "").toBe(
          nodeCount > 24 ? `... truncated ${nodeCount - 24} more element(s)` : "",
        );
        expect(nodeCount <= 24 ? tail?.startsWith("... truncated") : false).toBe(false);
      }),
    );
  });
});
