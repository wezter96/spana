import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { createContext, runInContext } from "node:vm";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { ARIA_SNAPSHOT_HELPERS } from "./aria-snapshot-script.js";

interface AriaYamlNode {
  readonly role: string;
  readonly name: string;
  readonly children: ReadonlyArray<string | AriaYamlNode>;
  readonly props: Record<string, string>;
  readonly checked?: boolean | "mixed";
  readonly disabled?: boolean;
  readonly expanded?: boolean;
  readonly level?: number;
  readonly pressed?: boolean | "mixed";
  readonly selected?: boolean;
}

interface AriaHelpers {
  readonly yamlKey: (value: string) => string;
  readonly yamlValue: (value: string) => string;
  readonly snapWs: (value: unknown) => string;
  readonly renderAria: (nodes: ReadonlyArray<string | AriaYamlNode>) => string;
}

function hasYamlControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 31 || (code >= 127 && code <= 159)) return true;
  }
  return false;
}

function loadAriaHelpers(): AriaHelpers {
  const context = createContext({});
  runInContext(
    `${ARIA_SNAPSHOT_HELPERS}\n;this.__helpers = { yamlKey, yamlValue, snapWs, renderAria };`,
    context,
  );
  const holder = uncheckedCast<Record<string, unknown>>(context);
  return uncheckedCast<AriaHelpers>(holder["__helpers"]);
}

const helpers = loadAriaHelpers();

function node(overrides: Partial<AriaYamlNode> & Pick<AriaYamlNode, "role">): AriaYamlNode {
  return { name: "", children: [], props: {}, ...overrides };
}

describe("ARIA snapshot YAML helpers", () => {
  test("quotes YAML keys and values for exactly the unsafe scalar forms", () => {
    const cases = [
      ["button", "button", "button"],
      ["-foo", "'-foo'", '"-foo"'],
      ["123", "'123'", '"123"'],
      ["true", "'true'", '"true"'],
      ["null", "'null'", '"null"'],
      [" leading", "' leading'", '" leading"'],
      ["trailing ", "'trailing '", '"trailing "'],
      ["a: b", "'a: b'", '"a: b"'],
      ["a #b", "'a #b'", '"a #b"'],
      ["[x]", "'[x]'", '"[x]"'],
      ["`x`", "'`x`'", '"`x`"'],
      ["can't", "can't", "can't"],
      ["-can't", "'-can''t'", '"-can\'t"'],
    ] as const;
    for (const [input, key, value] of cases) {
      expect(helpers.yamlKey(input)).toBe(key);
      expect(helpers.yamlValue(input)).toBe(value);
    }
    expect(helpers.yamlValue("line\nnext")).toBe('"line\\nnext"');
    expect(helpers.yamlValue('say "hi" \\')).toBe('say "hi" \\');
  });

  test("normalizes zero-width characters and whitespace idempotently", () => {
    expect(helpers.snapWs("\u200b leading\u00ad  and\ntrailing \u200b")).toBe(
      "leading and trailing",
    );
    fc.assert(
      fc.property(fc.string(), (input) => {
        const once = helpers.snapWs(input);
        expect(helpers.snapWs(once)).toBe(once);
        expect(once).not.toMatch(/[\u200b\u00ad\r\n\t]/);
        expect(once).not.toMatch(/^\s|\s$/);
      }),
    );
  });

  test("keeps unsafe YAML scalars quoted across arbitrary input", () => {
    fc.assert(
      fc.property(fc.string(), (input) => {
        const key = helpers.yamlKey(input);
        const value = helpers.yamlValue(input);
        const keyIsPlain = key === input;
        const valueIsPlain = value === input;
        expect(keyIsPlain || (key.startsWith("'") && key.endsWith("'"))).toBe(true);
        expect(valueIsPlain || (value.startsWith('"') && value.endsWith('"'))).toBe(true);
        expect(hasYamlControlChar(value)).toBe(false);
      }),
    );
  });

  test("renders states, props, nested children, and single text children byte-exactly", () => {
    expect(
      helpers.renderAria([
        node({
          role: "button",
          name: "Save",
          checked: "mixed",
          disabled: true,
          expanded: true,
          level: 2,
          pressed: true,
          selected: true,
        }),
      ]),
    ).toBe('- button "Save" [checked=mixed] [disabled] [expanded] [level=2] [pressed] [selected]');

    expect(
      helpers.renderAria([node({ role: "paragraph", name: "Hello", children: ["Hello"] })]),
    ).toBe('- paragraph "Hello": Hello');
    expect(
      helpers.renderAria([
        node({
          role: "link",
          name: "Docs",
          children: ["Docs"],
          props: { url: "https://example.test/" },
        }),
      ]),
    ).toBe('- link "Docs":\n  - /url: https://example.test/\n  - text: Docs');
    expect(
      helpers.renderAria([
        node({
          role: "list",
          children: [node({ role: "listitem", name: "One", children: ["One"] }), "tail"],
        }),
      ]),
    ).toBe('- list:\n  - listitem "One": One\n  - text: tail');
  });

  test("omits overlong names and quotes generated scalar lines exactly", () => {
    expect(helpers.renderAria([node({ role: "button", name: "x".repeat(901) })])).toBe("- button");
    expect(helpers.renderAria(["- starts like a list item"])).toBe(
      '- text: "- starts like a list item"',
    );
    expect(helpers.renderAria([node({ role: "button", name: "-not-plain" })])).toBe(
      '- button "-not-plain"',
    );
  });

  test("helper source is self-contained enough to evaluate without a DOM", () => {
    expect(ARIA_SNAPSHOT_HELPERS).toContain("function renderAria(nodes)");
    expect(ARIA_SNAPSHOT_HELPERS).toContain("function ariaSnapshotOf(rootEl)");
    expect(ARIA_SNAPSHOT_HELPERS).not.toContain("require(");
    expect(ARIA_SNAPSHOT_HELPERS).not.toContain("import ");
  });
});
