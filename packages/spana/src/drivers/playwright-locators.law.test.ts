import { describe, expect, test } from "bun:test";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { PlaywrightLocatorScope } from "./playwright-locators.js";
import { resolvePlaywrightLocator } from "./playwright-locators.js";

describe("playwright locator text contracts", () => {
  test("text selectors keep visible-text matching when descendant filters apply", () => {
    const calls: string[] = [];
    const locator = (name: string): Record<string, unknown> => ({
      or: (other: unknown) => {
        calls.push(`${name}.or`);
        return other;
      },
      filter: () => {
        calls.push(`${name}.filter`);
        return locator(`${name}.filtered`);
      },
      nth: () => locator(name),
      first: () => locator(name),
      last: () => locator(name),
    });
    const scope = uncheckedCast<PlaywrightLocatorScope>({
      getByLabel: () => {
        calls.push("getByLabel");
        return locator("label");
      },
      getByText: () => {
        calls.push("getByText");
        return locator("text");
      },
      locator: () => locator("css"),
    });

    resolvePlaywrightLocator(scope, {
      text: "Upload",
      has: { css: "input[type=file]" },
    });

    expect(calls).toEqual(["getByLabel", "getByText", "label.or", "text.filter"]);
  });
});
