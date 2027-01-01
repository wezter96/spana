import { describe, expect, test } from "bun:test";
import { buildStorybookUrl } from "./storybook.js";

function failure(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "";
}

describe("buildStorybookUrl boundaries", () => {
  test("whitespace-only story ids reject like empty ones", () => {
    expect(
      failure(() => buildStorybookUrl("   ", undefined, { appBaseUrl: "http://x" })),
    ).toContain("non-empty Storybook story ID");
  });

  test("story ids are trimmed before encoding", () => {
    const url = buildStorybookUrl("  button--primary  ", undefined, {
      appBaseUrl: "http://sb.test",
    });
    expect(url).toContain("id=button--primary");
    expect(url).not.toContain("%20%20");
  });

  test("baseUrl resolution prefers options over storybook config over app url", () => {
    const runtime = {
      appBaseUrl: "http://app.test",
      storybook: { url: "http://configured.test" },
    };
    const overridden = buildStorybookUrl("s", { baseUrl: "http://option.test" }, runtime);
    expect(overridden.startsWith("http://option.test")).toBe(true);
    const configured = buildStorybookUrl("s", undefined, runtime);
    expect(configured.startsWith("http://configured.test")).toBe(true);
    const fallback = buildStorybookUrl("s", undefined, { appBaseUrl: "http://app.test" });
    expect(fallback.startsWith("http://app.test")).toBe(true);
  });

  test("missing every baseUrl source throws the exact requirement", () => {
    const message = failure(() => buildStorybookUrl("s", undefined, {}));
    expect(message).toContain("apps.web.url");
    expect(message).toContain("execution.web.storybook.url");
    expect(message).toContain("options.baseUrl");
  });

  test("unparseable base URLs name the offending base in the error", () => {
    const message = failure(() => buildStorybookUrl("s", undefined, { appBaseUrl: "not a url" }));
    expect(message).toContain("could not build a Storybook URL");
    expect(message).toContain('"not a url"');
  });

  test("iframe path defaults to /iframe.html and honors overrides", () => {
    const standard = buildStorybookUrl("s", undefined, { appBaseUrl: "http://x.test" });
    expect(standard).toContain("/iframe.html?");
    const custom = buildStorybookUrl("s", undefined, {
      appBaseUrl: "http://x.test",
      storybook: { url: "http://x.test", iframePath: "/custom-frame.htm" },
    });
    expect(custom).toContain("/custom-frame.htm?");
    expect(custom).not.toContain("iframe.html");
  });

  test("viewMode defaults to story and docs is encoded when chosen", () => {
    const standard = buildStorybookUrl("s", undefined, { appBaseUrl: "http://x.test" });
    expect(standard).toContain("viewMode=story");
    const docs = buildStorybookUrl("s", { viewMode: "docs" }, { appBaseUrl: "http://x.test" });
    expect(docs).toContain("viewMode=docs");
    expect(docs).not.toContain("viewMode=story");
  });

  test("null values encode as !null in args", () => {
    const url = buildStorybookUrl("s", { args: { count: null } }, { appBaseUrl: "http://x.test" });
    expect(url).toContain("args=count%3A%21null");
  });

  test("numbers and booleans encode as their string form", () => {
    const url = buildStorybookUrl(
      "s",
      { args: { n: 42, flag: true } },
      { appBaseUrl: "http://x.test" },
    );
    expect(url).toContain("n%3A42");
    expect(url).toContain("flag%3Atrue");
  });

  test("multiple entries join with semicolons", () => {
    const url = buildStorybookUrl(
      "s",
      { globals: { theme: "dark", locale: "sv" } },
      { appBaseUrl: "http://x.test" },
    );
    expect(url).toContain("globals=theme%3Adark%3Blocale%3Asv");
  });

  test("empty args/globals objects add no query params", () => {
    const url = buildStorybookUrl("s", { args: {}, globals: {} }, { appBaseUrl: "http://x.test" });
    expect(url).not.toContain("args=");
    expect(url).not.toContain("globals=");
  });

  test("keys with semicolon, colon or equals reject per group", () => {
    for (const bad of ["a;b", "a:b", "a=b"]) {
      const message = failure(() =>
        buildStorybookUrl("s", { args: { [bad]: 1 } }, { appBaseUrl: "http://x.test" }),
      );
      expect(message).toContain("args");
      expect(message).toContain(`"${bad}"`);
      expect(message).toContain("unsupported Storybook query characters");
    }
    const globalsMessage = failure(() =>
      buildStorybookUrl("s", { globals: { "x:y": 1 } }, { appBaseUrl: "http://x.test" }),
    );
    expect(globalsMessage).toContain("globals");
  });

  test("string values with semicolons or colons reject naming the key", () => {
    const message = failure(() =>
      buildStorybookUrl("s", { args: { note: "a;b" } }, { appBaseUrl: "http://x.test" }),
    );
    expect(message).toContain("args.note");
    expect(message).toContain("unsupported Storybook query characters");
    const colon = failure(() =>
      buildStorybookUrl("s", { args: { note: "a:b" } }, { appBaseUrl: "http://x.test" }),
    );
    expect(colon).toContain("args.note");
  });

  test("equals signs in string values are allowed", () => {
    const url = buildStorybookUrl("s", { args: { expr: "a=b" } }, { appBaseUrl: "http://x.test" });
    expect(url).toContain("expr%3Aa%3Db");
  });

  test("numeric and boolean values bypass string character checks", () => {
    const url = buildStorybookUrl(
      "s",
      { args: { ratio: 0.5, on: false } },
      { appBaseUrl: "http://x.test" },
    );
    expect(url).toContain("ratio%3A0.5");
    expect(url).toContain("on%3Afalse");
  });
});
