import { flow } from "../../../packages/spana/dist/index.js";

/**
 * Single cross-platform Capacitor E2E flow executed identically across:
 *   - Web (Direct CDP headless-shell)
 *   - Android (Redroid / KVM on Linux — UiAutomator2 + WebView CDP)
 *   - iOS (x86Sim / agent-sim on Linux — real Apple WKWebView accessibility tree)
 */
export default flow(
  "capacitor counter, sign-in, and toggle flow",
  {
    tags: ["capacitor", "smoke"],
    timeout: 60_000,
  },
  async ({ app, expect }) => {
    await expect({ text: "Spana Capacitor E2E" }).toBeVisible();
    await expect({ text: "Taps: 0" }).toBeVisible();

    // Tap counter twice
    await app.tap({ role: "button", name: "Increment" });
    await expect({ text: "Taps: 1" }).toBeVisible();
    await app.tap({ role: "button", name: "Increment" });
    await expect({ text: "Taps: 2" }).toBeVisible();

    // Fill email input and submit sign-in form
    await app.tap({ role: "textbox", name: "Email" });
    await app.inputText("ci@spana.dev");
    await app.tap({ role: "button", name: "Sign In" });
    await expect({ text: "Signed in as ci@spana.dev" }).toBeVisible();

    // Toggle notifications state
    await expect({ text: "Notifications: OFF" }).toBeVisible();
    await app.tap({ role: "button", name: "Toggle Notifications" });
    await expect({ text: "Notifications: ON" }).toBeVisible();
  },
);
