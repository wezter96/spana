import assert from "node:assert/strict";

const byText = (t) => `android=new UiSelector().text("${t}")`;
const byTextContains = (t) => `android=new UiSelector().textContains("${t}")`;
const byDesc = (d) => `~${d}`;

describe("Android ComposeApp Suite (6 flows)", () => {
  it("A01 Home screen renders ComposeApp title, hero, and 100 places", async () => {
    await $(byText("ComposeApp")).waitForDisplayed();
    await $(byText("Where to next?")).waitForDisplayed();
    await $(byText("100 places")).waitForDisplayed();
  });

  it("A02 FAB button increments click counter", async () => {
    await $(byText("ComposeApp")).waitForDisplayed();
    await $(byDesc("Add")).click();
    await browser.waitUntil(
      async () => {
        const el = await $(byTextContains("FAB clicks:"));
        if (!(await el.isExisting())) return false;
        const txt = await el.getText();
        return /FAB clicks: [1-9]\d*/.test(txt);
      },
      { timeout: 10_000 },
    );
  });

  it("A03 Filter chips toggle Saved view and back to All", async () => {
    await $(byTextContains("Saved ")).click();
    await $(byText("All")).click();
    await $(byText("100 places")).waitForDisplayed();
  });

  it("A04 Bottom tabs navigate Home -> Trips -> Settings -> Home", async () => {
    await $(byText("Trips")).click();
    await $(byText("Settings")).click();
    await $(byText("Home")).click();
    await $(byText("Where to next?")).waitForDisplayed();
  });

  it("A05 Scroll places list reveals deeper items", async () => {
    await $(byText("Where to next?")).waitForDisplayed();
    const { width, height } = await browser.getWindowRect();
    await browser.performActions([
      {
        type: "pointer",
        id: "finger1",
        parameters: { pointerType: "touch" },
        actions: [
          {
            type: "pointerMove",
            duration: 0,
            x: Math.round(width * 0.5),
            y: Math.round(height * 0.72),
          },
          { type: "pointerDown", button: 0 },
          {
            type: "pointerMove",
            duration: 250,
            x: Math.round(width * 0.5),
            y: Math.round(height * 0.28),
          },
          { type: "pointerUp", button: 0 },
        ],
      },
    ]);
    await $(byTextContains("Item ")).waitForDisplayed();
    await browser.performActions([
      {
        type: "pointer",
        id: "finger1",
        parameters: { pointerType: "touch" },
        actions: [
          {
            type: "pointerMove",
            duration: 0,
            x: Math.round(width * 0.5),
            y: Math.round(height * 0.28),
          },
          { type: "pointerDown", button: 0 },
          {
            type: "pointerMove",
            duration: 250,
            x: Math.round(width * 0.5),
            y: Math.round(height * 0.72),
          },
          { type: "pointerUp", button: 0 },
        ],
      },
    ]);
    await $(byText("ComposeApp")).waitForDisplayed();
    assert.equal(await $(byText("ComposeApp")).isDisplayed(), true);
  });

  it("A06 Shader tab renders and returns cleanly to Home", async () => {
    await $(byText("Shader")).click();
    await $(byText("Home")).click();
    await $(byText("ComposeApp")).waitForDisplayed();
  });
});
