import { Given, When, Then } from "spana-test/steps";
import { buildFrameworkHref, navigateToHomeScreen } from "../support/navigation.js";

function assertString(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string") {
    throw new TypeError(`Expected ${label} step argument to be a string, got ${typeof value}`);
  }
}

function assertNumber(value: unknown, label: string): asserts value is number {
  if (typeof value !== "number") {
    throw new TypeError(`Expected ${label} step argument to be a number, got ${typeof value}`);
  }
}

// --- Navigation steps ---

Given("I navigate to the home screen", navigateToHomeScreen);

Given("I navigate to {string}", async ({ app, expect: expectFn, platform }, path) => {
  assertString(path, "path");
  if (platform === "ios") {
    // iOS: launch app then navigate via drawer menu
    // WDA's openUrl with custom schemes (spana://) routes through Safari
    // which breaks the WDA session, so we navigate through the UI instead.
    // clearState wipes residual input state between tests.
    await app.launch({ clearState: true });
    await expectFn({ accessibilityLabel: "Show navigation menu" }).toBeVisible({ timeout: 10_000 });
    const drawerItemId = `drawer-${path.replace(/^\/+/, "")}-item`;
    await app.tap({ accessibilityLabel: "Show navigation menu" });
    await expectFn({ testID: drawerItemId }).toBeVisible({ timeout: 5_000 });
    await app.tap({ testID: drawerItemId });
  } else {
    await app.launch({
      clearState: platform === "android",
      deepLink: buildFrameworkHref(platform, path),
    });
  }
});

When("I open the navigation menu", async ({ app }) => {
  await app.tap({ accessibilityLabel: "Show navigation menu" });
});

When("I tap the {string} drawer item", async ({ app }, testID) => {
  assertString(testID, "testID");
  await app.tap({ testID });
});

When("I tap the {string} tab", async ({ app, platform }, label) => {
  assertString(label, "label");
  const androidTextMatch = platform === "android" ? /^Open (.+) tab$/i.exec(label) : null;
  if (androidTextMatch?.[1]) {
    await app.tap({ text: androidTextMatch[1] });
    return;
  }

  await app.tap({ accessibilityLabel: label });
});

When("I take a screenshot named {string}", async ({ app }, name) => {
  assertString(name, "name");
  await app.takeScreenshot(name);
});

// --- Interaction steps ---

When("I type {string} into the {string} field", async ({ app, expect: expectFn }, text, testID) => {
  assertString(testID, "testID");
  assertString(text, "text");
  await expectFn({ testID }).toBeVisible();
  await app.tap({ testID });
  await app.inputText(text);
});

When("I dismiss the keyboard", async ({ app, platform }) => {
  // iOS WDA's hideKeyboard cannot introspect RN keyboards; prefer the
  // explicit Dismiss Keyboard control the framework app exposes.
  if (platform === "ios") {
    await app.tap({ testID: "playground-dismiss-keyboard" });
  } else {
    await app.dismissKeyboard();
  }
});

When("I tap the {string} element", async ({ app }, testID) => {
  assertString(testID, "testID");
  await app.tap({ testID });
});

When("I double tap the {string} element", async ({ app }, testID) => {
  assertString(testID, "testID");
  await app.doubleTap({ testID });
});

When("I long press the {string} element", async ({ app }, testID) => {
  assertString(testID, "testID");
  await app.longPress({ testID });
});

When("I scroll down", async ({ app }) => {
  await app.scroll("up");
});

When("I scroll until I see the element {string}", async ({ app }, testID) => {
  assertString(testID, "testID");
  await app.scrollUntilVisible({ testID }, { timeout: 20_000, maxScrolls: 10 });
});

// --- Assertion steps ---

Then("I should see the element {string}", async ({ expect }, testID) => {
  assertString(testID, "testID");
  await expect({ testID }).toBeVisible();
});

Then("I should see the element {string} within {int}ms", async ({ expect }, testID, timeout) => {
  assertString(testID, "testID");
  assertNumber(timeout, "timeout");
  await expect({ testID }).toBeVisible({ timeout });
});

Then("I should see the text {string}", async ({ expect }, text) => {
  assertString(text, "text");
  await expect({ text }).toBeVisible();
});

Then("the element {string} should have text {string}", async ({ expect }, testID, text) => {
  assertString(testID, "testID");
  assertString(text, "text");
  await expect({ testID }).toHaveText(text);
});

Then("I should not see the element {string}", async ({ expect }, testID) => {
  assertString(testID, "testID");
  await expect({ testID }).toBeHidden();
});

Then("I should see the navigation menu button", async ({ expect }) => {
  await expect({ accessibilityLabel: "Show navigation menu" }).toBeVisible({ timeout: 10_000 });
});
