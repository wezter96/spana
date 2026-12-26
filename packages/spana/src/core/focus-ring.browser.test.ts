import { test, expect, beforeAll, afterAll } from "bun:test";
import { chromium, type Browser } from "playwright-core";
import { measureFocusRing, assertFocusRing } from "./focus-ring.js";

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});

for (const scale of [1, 2])
  test("real keyboard focus reveals every clipped outline edge at scale " + scale, async () => {
    const page = await browser.newPage({
      viewport: { width: 240, height: 240 },
      deviceScaleFactor: scale,
    });
    await page.setContent(`<style>body{margin:30px}button{display:block;width:120px;height:40px;margin-bottom:20px;border:0}button:focus-visible{outline:2px solid blue;outline-offset:1px}</style>
      <button>First</button><button>Second</button><button>Last</button>
      <script>document.onkeydown=e=>{
        if(e.key==='ArrowDown'||e.key==='End'){e.preventDefault();document.querySelectorAll('button')[e.key==='End'?2:1].focus()}
      }</script>`);
    const before = await page.screenshot();
    for (const [index, key] of ["Tab", "ArrowDown", "End"].entries()) {
      await page.keyboard.press(key);
      const button = page.locator("button").nth(index);
      expect(await button.evaluate((el) => el.matches(":focus-visible"))).toBe(true);
      const bounds = await button.boundingBox();
      if (!bounds) throw new Error("Missing button");
      const opts = { bounds, scale, offset: 1 };
      assertFocusRing(before, await page.screenshot(), opts);
      for (const [edge, clip] of Object.entries({
        top: "0 -5px -5px -5px",
        right: "-5px 0 -5px -5px",
        bottom: "-5px -5px 0 -5px",
        left: "-5px -5px -5px 0",
      })) {
        await button.evaluate((el, v) => (el.style.clipPath = "inset(" + v + ")"), clip);
        const after = await page.screenshot();
        expect(measureFocusRing(before, after, opts).failed).toEqual([edge]);
        expect(() => assertFocusRing(before, after, opts)).toThrow(edge);
      }
      await button.evaluate((el) => (el.style.clipPath = "none"));
    }
    await page.close();
  });
