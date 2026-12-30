import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateFlowCode } from "../core/flow-generator.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { ProvConfig } from "../schemas/config.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { studioRouter } from "./api.js";
import type { StudioContext } from "./context.js";
import { devicesRouter } from "./routers/devices.js";
import { recordingRouter } from "./routers/recording.js";

type RpcHandler<Input, Output> = (args: {
  input: Input;
  context: StudioContext;
}) => Promise<Output>;

function procedureHandler<Input, Output>(procedure: unknown): RpcHandler<Input, Output> {
  const internals = uncheckedCast<Record<string, { handler: unknown }>>(procedure);
  const handler = internals["~orpc"]?.handler;
  if (!handler) throw new Error("Procedure internals are unavailable");
  return uncheckedCast<RpcHandler<Input, Output>>(handler);
}

function studioContext(config: Partial<ProvConfig> = {}): StudioContext {
  return uncheckedCast<StudioContext>({ config });
}

describe("studio router wiring and device contracts", () => {
  test("exposes the exact public router groups", () => {
    expect(Object.keys(studioRouter)).toEqual(["devices", "inspector", "recording", "tests"]);
    expect(studioRouter.devices).toBe(devicesRouter);
    expect(studioRouter.recording).toBe(recordingRouter);
  });

  test("lists exact static web devices without probing mobile platforms", async () => {
    const list = procedureHandler<{ platforms: Array<"web" | "android" | "ios"> }, unknown>(
      devicesRouter.list,
    );
    expect(await list({ input: { platforms: ["web"] }, context: studioContext() })).toEqual([
      {
        platform: "web",
        id: "playwright-chromium",
        name: "Chromium (Playwright)",
        type: "browser",
        state: "available",
      },
    ]);
  });
});

describe("recorded flow generation", () => {
  test("escapes flow names, selectors, and parameters as JavaScript strings", () => {
    const text = 'quote " newline\nbackslash\\';
    const code = generateFlowCode('bad";\ninjected()', [
      {
        id: "a1",
        type: "tap",
        selector: { text },
        selectorAlternatives: [],
        params: {},
        timestamp: 1,
      },
      {
        id: "a2",
        type: "inputText",
        selector: { testID: text },
        selectorAlternatives: [],
        params: { text },
        timestamp: 2,
      },
      {
        id: "a3",
        type: "expect.toHaveText",
        selector: { accessibilityLabel: text },
        selectorAlternatives: [],
        params: { expected: text },
        timestamp: 3,
      },
    ]);

    expect(code).toContain(`export default flow(${JSON.stringify('bad";\ninjected()')},`);
    expect(code).toContain(`await app.tap({ text: ${JSON.stringify(text)} });`);
    expect(code).toContain(
      `await app.inputText(${JSON.stringify(text)}, { testID: ${JSON.stringify(text)} });`,
    );
    expect(code).toContain(
      `await expect({ accessibilityLabel: ${JSON.stringify(text)} }).toHaveText(${JSON.stringify(text)});`,
    );
    expect(code).not.toContain("injected()\n");
  });

  test("preserves exact generated output for ordinary recordings", () => {
    expect(
      generateFlowCode("Recorded flow", [
        {
          id: "a1",
          type: "tap",
          selector: { testID: "submit" },
          selectorAlternatives: [],
          params: {},
          timestamp: 1,
        },
      ]),
    ).toBe(
      'import { flow } from "spana-test";\n\nexport default flow("Recorded flow", async ({ app, expect }) => {\n  await app.tap({ testID: "submit" });\n});',
    );
  });
});

describe("recording save contracts", () => {
  test("saves inside the selected flow directory and rejects path-separator traversal", async () => {
    const root = mkdtempSync(join(tmpdir(), "studio-save-test-"));
    try {
      const context = studioContext();
      const start = procedureHandler<{ platform: "web" }, { sessionId: string }>(
        recordingRouter.start,
      );
      const save = procedureHandler<
        { sessionId: string; flowName: string; flowDir?: string },
        { filePath: string; code: string }
      >(recordingRouter.save);
      const { sessionId } = await start({ input: { platform: "web" }, context });
      const flowDir = join(root, "flows");

      const saved = await save({
        input: { sessionId, flowName: "Recorded flow", flowDir },
        context,
      });
      expect(saved.filePath).toBe(join(flowDir, "Recorded flow.ts"));
      expect(existsSync(saved.filePath)).toBe(true);
      expect(saved.code).toContain('export default flow("Recorded flow",');

      expect(
        await rejectionOf(save({ input: { sessionId, flowName: "../escaped", flowDir }, context })),
      ).toBe("flowName must not contain path separators.");
      expect(existsSync(join(root, "escaped.ts"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
