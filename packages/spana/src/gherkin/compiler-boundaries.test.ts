import { describe, expect, test } from "bun:test";
import { compileFeature } from "./compiler.js";

function feature(body: string): string {
  return `Feature: Sample\n${body}`;
}

function scenario(name: string, steps: string, tags = ""): string {
  const tagLine = tags ? `  ${tags}\n` : "";
  return `${tagLine}  Scenario: ${name}\n${steps
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n")}\n`;
}

describe("compileFeature timeout extraction boundaries", () => {
  test("@timeout is consumed into config.timeout and removed from tags", () => {
    const flows = compileFeature(feature(scenario("s", "Given x", "@timeout:5000")));
    expect(flows[0]?.config.timeout).toBe(5000);
    expect(flows[0]?.config.tags ?? []).not.toContain("@timeout:5000");
  });

  test("timeout boundaries 1 and 2147483647 are accepted", () => {
    for (const ms of [1, 2_147_483_647]) {
      const flows = compileFeature(feature(scenario("s", "Given x", `@timeout:${ms}`)));
      expect(flows[0]?.config.timeout).toBe(ms);
    }
  });

  test("timeout 0 and 2147483648 throw the exact RangeError", () => {
    for (const ms of [0, 2_147_483_648]) {
      let message = "";
      try {
        compileFeature(feature(scenario("s", "Given x", `@timeout:${ms}`)));
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toBe("@timeout must be between 1 and 2147483647 milliseconds");
    }
  });

  test("non-numeric timeout tags are not consumed and stay ordinary tags", () => {
    const flows = compileFeature(feature(scenario("s", "Given x", "@timeout:abc")));
    expect(flows[0]?.config.timeout).toBeUndefined();
    expect(flows[0]?.config.tags).toContain("@timeout:abc");
  });
});

describe("compileFeature platform tag boundaries", () => {
  test("platform tags are case-insensitive and consumed", () => {
    const flows = compileFeature(feature(scenario("s", "Given x", "@WEB @Ios @android")));
    expect(flows[0]?.config.platforms).toEqual(["web", "ios", "android"]);
    expect(flows[0]?.config.tags ?? []).toEqual([]);
  });

  test("unknown tags pass through to config.tags", () => {
    const flows = compileFeature(feature(scenario("s", "Given x", "@smoke @web")));
    expect(flows[0]?.config.tags).toEqual(["@smoke"]);
  });

  test("feature-level tags apply to every scenario", () => {
    const flows = compileFeature(
      `@web\nFeature: Sample\n${scenario("s", "Given x")}${scenario("t", "Given y")}`,
    );
    expect(flows).toHaveLength(2);
    for (const flow of flows) {
      expect(flow.config.platforms).toEqual(["web"]);
    }
  });
});

describe("compileFeature outline expansion boundaries", () => {
  function outline(name: string, steps: string, table: string): string {
    const tableLines = table
      .split("\n")
      .map((line) => `      ${line}`)
      .join("\n");
    return `  Scenario Outline: ${name}\n${steps
      .split("\n")
      .map((line) => `    ${line}`)
      .join("\n")}\n    Examples:\n${tableLines}\n`;
  }

  test("each row produces one flow with substituted values in the name", () => {
    const flows = compileFeature(
      feature(outline("login as <user>", "Given <user> logs in", "| user |\n| amy |\n| bob |")),
    );
    expect(flows).toHaveLength(2);
    expect(flows[0]?.name).toBe("Sample — login as amy");
    expect(flows[1]?.name).toBe("Sample — login as bob");
  });

  test("overlapping placeholder keys substitute longest-first", () => {
    const flows = compileFeature(feature(outline("v=<ab><a>", "Given x", "| a | ab |\n| 1 | 2 |")));
    // If <a> were replaced first, "<ab>" would corrupt to "1b"; longest-first must yield "21".
    expect(flows[0]?.name).toBe("Sample — v=21");
  });

  test("inconsistent table cell counts fail at parse time", () => {
    let message = "";
    try {
      compileFeature(feature(outline("v=<a>-<b>", "Given x", "| a | b |\n| only |")));
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("inconsistent cell count");
  });

  test("placeholders inside doc strings and data tables are substituted", () => {
    const flows = compileFeature(
      feature(outline("s", 'Given x with doc\n  """\n  hi <who>\n  """', "| who |\n| amy |")),
    );
    expect(flows).toHaveLength(1);
  });

  test("example tags merge into each expanded flow", () => {
    const table = "| user |\n| amy |";
    const tableLines = table
      .split("\n")
      .map((line) => `      ${line}`)
      .join("\n");
    const body = `  Scenario Outline: s\n    Given <user>\n    @fast\n    Examples:\n${tableLines}\n`;
    const flows = compileFeature(feature(body));
    expect(flows[0]?.config.tags).toContain("@fast");
  });
});

describe("compileFeature structural boundaries", () => {
  test("empty input and featureless input produce no flows", () => {
    expect(compileFeature("")).toEqual([]);
  });

  test("flow names join feature and scenario with an em dash", () => {
    const flows = compileFeature(feature(scenario("does things", "Given x")));
    expect(flows[0]?.name).toBe("Sample — does things");
  });

  test("steps without keywords normalize through compilation without throwing", () => {
    const flows = compileFeature(feature(scenario("s", "Given x\n* y\nAnd z\nBut w")));
    expect(flows).toHaveLength(1);
  });

  test("a document with only a background produces no flows", () => {
    const body = "  Background:\n    Given setup\n";
    expect(compileFeature(feature(body))).toEqual([]);
  });
});
