import { flow } from "spana-test";

// The calls a suite's own helpers make between steps (evaluate, isVisible, getAttribute,
// count, a visibility check), 20 rounds of 9 calls plus one tap and one assert.
export default flow("micro helpers: untimed calls between steps", async ({ app, expect }) => {
  await app.openLink(`${process.env["MICRO_URL"]}/helpers`);
  for (let i = 1; i <= 20; i++) {
    await app.evaluate("document.title");
    await app.evaluate("document.querySelectorAll('li').length");
    await app.evaluate(() => window.innerWidth);
    await app.isVisible({ css: "#save" });
    await app.getAttribute({ css: "#save" }, "data-state");
    await app.count({ css: "li" });
    await expect({ css: "#saved" }).toBeVisible();
    await app.evaluate("document.getElementById('saved').textContent");
    await app.evaluate("1");
    // Negative checks, as helpers make them ("is the spinner gone?", "any error banners?").
    await app.isVisible({ css: "#spinner" });
    await app.count({ css: ".error-banner" });
    await app.isVisible({ testID: "toast" });
    await app.tap({ css: "#save" });
    await expect({ css: "#saved" }).toHaveText(String(i));
  }
});
