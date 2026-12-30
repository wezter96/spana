import { describe, expect, test } from "bun:test";
import { exportFuzzTraceToFlow } from "./export-flow.js";

describe("exportFuzzTraceToFlow", () => {
  test("preserves regex selectors and modifier structure in generated flows", () => {
    const generated = exportFuzzTraceToFlow({
      seed: 7,
      platform: "web",
      propertyName: "no-console-errors",
      originalSteps: 1,
      actions: [
        {
          kind: "tap",
          selector: {
            text: /save changes/i,
            within: { testID: "settings-form", hasText: /required/u },
            nth: -1,
          },
        },
      ],
    });

    expect(generated).toContain('new RegExp("save changes", "i")');
    expect(generated).toContain('new RegExp("required", "u")');
    expect(generated).toContain('["testID"]:"settings-form"');
    expect(generated).toContain('["nth"]:-1');
    expect(generated).not.toContain('"text":{}');
  });
});
