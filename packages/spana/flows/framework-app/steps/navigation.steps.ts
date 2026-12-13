import { Given, When, Then } from "spana-test/steps";
import { buildFrameworkHref, navigateToHomeScreen } from "../support/navigation.js";

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new TypeError(`Expected ${label} step argument to be a string, got ${typeof value}`);
  }
  return value;
}

function requireNumber(value: unknown, label: string): number {
  if (typeof value !== "number") {
    throw new TypeError(`Expected ${label} step argument to be a number, got ${typeof value}`);
  }
  return value;
}

// --- Navigation steps ---

Given("I navigate to the home screen", navigateToHomeScreen);

Given("I navigate to {string}", async ({ app, expect: expectFn, platform }, path: unknown) => {
  const targetPath = requireString(path, "path");
  if (platform === "ios") {
    // iOS: launch app then navigate via drawer menu
    // WDA's openUrl with custom schemes (spana://) routes through Safari
    // which breaks the WDA session, so we navigate through the UI instead.
    // clearState wipes residual input state between tests.
    await app.launch({ clearState: true });
    await expectFn({ accessibilityLabel: "Show navigation menu" }).toBeVisible({ timeout: 10_000 });
    const drawerItemId = `drawer-${targetPath.replace(/^\/+/, "")}-item`;
    await app.tap({ accessibilityLabel: "Show navigation menu" });
    await expectFn({ testID: drawerItemId }).toBeVisible({ timeout: 5_000 });
    await app.tap({ testID: drawerItemId });
  } else {
    await app.launch({
      clearState: platform === "android",
      deepLink: buildFrameworkHref(platform, targetPath),
    });
  }
});

When("I open the navigation menu", async ({ app }) => {
  await app.tap({ accessibilityLabel: "Show navigation menu" });
});

When("I tap the {string} drawer item", async ({ app }, testID: unknown) => {
  await app.tap({ testID: requireString(testID, "testID") });
});

When("I tap the {string} tab", async ({ app, platform }, label: unknown) => {
  const tabLabel = requireString(label, "label");
  const androidTextMatch = platform === "android" ? /^Open (.+) tab$/i.exec(tabLabel) : null;
  if (androidTextMatch?.[1]) {
    await app.tap({ text: androidTextMatch[1] });
    return;
  }

  await app.tap({ accessibilityLabel: tabLabel });
});

When("I take a screenshot named {string}", async ({ app }, name: unknown) => {
  await app.takeScreenshot(requireString(name, "name"));
});

// --- Interaction steps ---

When(
  "I type {string} into the {string} field",
  async ({ app, expect: expectFn }, text: unknown, testID: unknown) => {
    const id = requireString(testID, "testID");
    await expectFn({ testID: id }).toBeVisible();
    await app.tap({ testID: id });
    await app.inputText(requireString(text, "text"));
  },
);

When("I dismiss the keyboard", async ({ app, platform }) => {
  // iOS WDA's hideKeyboard cannot introspect RN keyboards; prefer the
  // explicit Dismiss Keyboard control the framework app exposes.
  if (platform === "ios") {
    await app.tap({ testID: "playground-dismiss-keyboard" });
  } else {
    await app.dismissKeyboard();
  }
});

When("I tap the {string} element", async ({ app }, testID: unknown) => {
  await app.tap({ testID: requireString(testID, "testID") });
});

When("I double tap the {string} element", async ({ app }, testID: unknown) => {
  await app.doubleTap({ testID: requireString(testID, "testID") });
});

When("I long press the {string} element", async ({ app }, testID: unknown) => {
  await app.longPress({ testID: requireString(testID, "testID") });
});

When("I scroll down", async ({ app }) => {
  await app.scroll("up");
});

When("I scroll until I see the element {string}", async ({ app }, testID: unknown) => {
  await app.scrollUntilVisible(
    { testID: requireString(testID, "testID") },
    { timeout: 20_000, maxScrolls: 10 },
  );
});

// --- Assertion steps ---

Then("I should see the element {string}", async ({ expect }, testID: unknown) => {
  await expect({ testID: requireString(testID, "testID") }).toBeVisible();
});

Then(
  "I should see the element {string} within {int}ms",
  async ({ expect }, testID: unknown, timeout: unknown) => {
    await expect({ testID: requireString(testID, "testID") }).toBeVisible({
      timeout: requireNumber(timeout, "timeout"),
    });
  },
);

Then("I should see the text {string}", async ({ expect }, text: unknown) => {
  await expect({ text: requireString(text, "text") }).toBeVisible();
});

Then(
  "the element {string} should have text {string}",
  async ({ expect }, testID: unknown, text: unknown) => {
    await expect({ testID: requireString(testID, "testID") }).toHaveText(
      requireString(text, "text"),
    );
  },
);

Then("I should not see the element {string}", async ({ expect }, testID: unknown) => {
  await expect({ testID: requireString(testID, "testID") }).toBeHidden();
});

Then("I should see the navigation menu button", async ({ expect }) => {
  await expect({ accessibilityLabel: "Show navigation menu" }).toBeVisible({ timeout: 10_000 });
});
