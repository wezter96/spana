import assert from "node:assert/strict";
import { test } from "node:test";
import conformanceConfig from "./conformance.config.js";
import { resolveCapabilities } from "./src/runtime/capabilities.js";

void test("supplies the UiAutomator2 driver for Android conformance without CLI capabilities", async () => {
  const result = await resolveCapabilities(conformanceConfig.execution?.appium ?? {}, {
    platform: "android",
  });
  assert.equal(result["appium:automationName"], "UiAutomator2");
  assert.equal(result["appium:app"], conformanceConfig.apps?.android?.appPath);
});
