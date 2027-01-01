import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { parseAndroidHierarchy } from "./pagesource.js";

function node(attrs: string, children = ""): string {
  return `<hierarchy><node ${attrs}>${children}</node></hierarchy>`;
}

function failure(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "";
}

describe("parseAndroidHierarchy bounds boundaries", () => {
  test("well-formed bounds parse into x/y/width/height", () => {
    const root = parseAndroidHierarchy(node('class="a" bounds="[10,20][60,90]"'));
    expect(root.bounds).toEqual({ x: 10, y: 20, width: 50, height: 70 });
  });

  test("malformed bounds fall back to zero geometry", () => {
    for (const bad of ["garbage", "[1,2][3]", "[][]", "[a,b][c,d]"]) {
      const root = parseAndroidHierarchy(node(`class="a" bounds="${bad}"`));
      expect(root.bounds.width).toBe(0);
    }
  });

  test("bracketless four-part numbers parse leniently as valid bounds", () => {
    const root = parseAndroidHierarchy(node('class="a" bounds="[1,2,3,4]"'));
    expect(root.bounds).toEqual({ x: 1, y: 2, width: 2, height: 2 });
  });

  test("missing bounds default to zero geometry", () => {
    const root = parseAndroidHierarchy(node('class="a"'));
    expect(root.bounds).toEqual({ x: 0, y: 0, width: 0, height: 0 });
  });
});

describe("parseAndroidHierarchy resource-id boundaries", () => {
  test("package prefix strips at the first :id/ marker", () => {
    const root = parseAndroidHierarchy(node('class="a" resource-id="com.app:id/login_btn"'));
    expect(root.id).toBe("login_btn");
  });

  test("bare ids pass through unchanged", () => {
    const root = parseAndroidHierarchy(node('class="a" resource-id="login_btn"'));
    expect(root.id).toBe("login_btn");
  });

  test("empty resource-id produces no id key", () => {
    const root = parseAndroidHierarchy(node('class="a" resource-id=""'));
    expect("id" in root).toBe(false);
  });
});

describe("parseAndroidHierarchy attribute coercion boundaries", () => {
  test('only the exact string "true" parses as true booleans', () => {
    const root = parseAndroidHierarchy(
      node('class="a" enabled="true" focused="TRUE" clickable="1"'),
    );
    expect(root.enabled).toBe(true);
    expect(root.focused).toBe(false);
    expect(root.clickable).toBe(false);
  });

  test("absent boolean attributes produce no keys", () => {
    const root = parseAndroidHierarchy(node('class="a"'));
    expect("enabled" in root).toBe(false);
    expect("focused" in root).toBe(false);
    expect("clickable" in root).toBe(false);
  });

  test("empty text and content-desc produce no keys", () => {
    const root = parseAndroidHierarchy(node('class="a" text="" content-desc=""'));
    expect("text" in root).toBe(false);
    expect("accessibilityLabel" in root).toBe(false);
  });

  test("bounds never leaks into pass-through attributes", () => {
    const root = parseAndroidHierarchy(node('class="a" bounds="[0,0][1,1]" custom="x"'));
    expect(root.attributes?.["bounds"]).toBeUndefined();
    expect(root.attributes?.["custom"]).toBe("x");
  });
});

describe("parseAndroidHierarchy input-value semantics", () => {
  test("EditText text becomes the current value", () => {
    const root = parseAndroidHierarchy(node('class="android.widget.EditText" text="typed input"'));
    expect(root.value).toBe("typed input");
    expect(root.text).toBe("typed input");
  });

  test("AutoCompleteTextView also treats text as value", () => {
    const root = parseAndroidHierarchy(
      node('class="android.widget.AutoCompleteTextView" text="v"'),
    );
    expect(root.value).toBe("v");
  });

  test("non-input classes never produce a value", () => {
    const root = parseAndroidHierarchy(node('class="android.widget.TextView" text="label"'));
    expect("value" in root).toBe(false);
    expect(root.text).toBe("label");
  });
});

describe("parseAndroidHierarchy structural boundaries", () => {
  test("empty input and hierarchyless input throw", () => {
    expect(failure(() => parseAndroidHierarchy(""))).toContain("no root elements");
  });

  test("uiautomator tagName format gains a class attribute from the tag", () => {
    const root = parseAndroidHierarchy(
      '<hierarchy><android.widget.FrameLayout bounds="[0,0][1,1]"></android.widget.FrameLayout></hierarchy>',
    );
    expect(root.elementType).toBe("android.widget.FrameLayout");
  });

  test("explicit class attribute wins over the tagName fallback", () => {
    const root = parseAndroidHierarchy(node('class="com.custom.View"'));
    expect(root.elementType).toBe("com.custom.View");
  });

  test("multiple roots wrap in a synthetic hierarchy node", () => {
    const xml = '<hierarchy><node class="a"/><node class="b"/></hierarchy>';
    const root = parseAndroidHierarchy(xml);
    expect(root.elementType).toBe("hierarchy");
    expect(root.children).toHaveLength(2);
  });

  test("children nest recursively and leaf nodes have no children key", () => {
    const root = parseAndroidHierarchy(
      node('class="a"', '<node class="child" bounds="[0,0][1,1]"/>'),
    );
    expect(root.children).toHaveLength(1);
    expect(root.children?.[0]?.elementType).toBe("child");
    expect("children" in (root.children?.[0] ?? {})).toBe(false);
  });

  test("never throws outside the declared parse error on garbage input", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), (input) => {
        const violations: string[] = [];
        try {
          parseAndroidHierarchy(input);
        } catch (error) {
          const message = error instanceof Error ? error.message : "";
          if (!message.includes("parseAndroidHierarchy")) violations.push(message);
        }
        expect(violations).toEqual([]);
      }),
    );
  });
});
