import { describe, expect, test } from "bun:test";
import { parseExploreArgs } from "./explore-command.js";

describe("parseExploreArgs", () => {
  test("rejects documented max-values outside their bounds", () => {
    expect(parseExploreArgs(["goal", "--max-steps", "1.5"])).toEqual({
      error: "--max-steps must be between 1 and 100",
    });
    expect(parseExploreArgs(["goal", "--max-steps", "101"])).toEqual({
      error: "--max-steps must be between 1 and 100",
    });
    expect(parseExploreArgs(["goal", "--timeout", "7200001"])).toEqual({
      error: "--timeout must be between 1 and 7200000 ms",
    });
    expect(parseExploreArgs(["goal", "--max-steps", "100"])).not.toHaveProperty("error");
    expect(parseExploreArgs(["goal", "--timeout", "7200000"])).not.toHaveProperty("error");
  });

  test("rejects a value flag at the end of argv", () => {
    expect(parseExploreArgs(["goal", "--output"])).toEqual({
      error: "Missing value for --output",
    });
  });
});
