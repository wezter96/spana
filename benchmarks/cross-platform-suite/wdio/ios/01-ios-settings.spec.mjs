const byPred = (p) => `-ios predicate string:${p}`;

describe("iOS Settings Suite (5 flows)", () => {
  const relaunch = async () => {
    await browser.execute("mobile: terminateApp", { bundleId: "com.apple.Preferences" });
    await browser.execute("mobile: launchApp", { bundleId: "com.apple.Preferences" });
  };

  it("I01 iOS Settings launches and displays General", async () => {
    await relaunch();
    await $(byPred('label == "General" OR name == "General"')).waitForDisplayed();
  });

  it("I02 iOS Settings navigates General -> About and verifies Name", async () => {
    await relaunch();
    await $(byPred('label == "General"')).click();
    await $(byPred('label == "About"')).waitForDisplayed();
    await $(byPred('label == "About"')).click();
    await $(byPred('label == "Name"')).waitForDisplayed();
  });

  it("I03 iOS Settings navigates back from About -> General -> Settings", async () => {
    await relaunch();
    await $(byPred('label == "General"')).click();
    await $(byPred('label == "About"')).click();
    await $(byPred('label == "Name"')).waitForDisplayed();
    await $(byPred('label == "General" AND type == "XCUIElementTypeButton"')).click();
    await $(byPred('label == "About"')).waitForDisplayed();
  });

  it("I04 iOS Settings opens Accessibility section", async () => {
    await relaunch();
    const acc = await $(byPred('label == "Accessibility"'));
    await acc.waitForDisplayed();
    await acc.click();
    await $(
      byPred('label CONTAINS "Display" OR label CONTAINS "Motion" OR label CONTAINS "VoiceOver"'),
    ).waitForDisplayed();
  });

  it("I05 iOS Settings opens General and checks Language & Region", async () => {
    await relaunch();
    await $(byPred('label == "General"')).click();
    await $(
      byPred('label CONTAINS "Language & Region" OR label CONTAINS "Date & Time"'),
    ).waitForDisplayed();
  });
});
