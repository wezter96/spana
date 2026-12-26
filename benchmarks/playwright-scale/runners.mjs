import { randomUUID } from "node:crypto";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "@playwright/test";

/** Keep a frame with its wall-clock time, for `video.ts`. */
function keepFrame(bytes, { dir, lane, flow }) {
  const at = Date.now();
  const file = join(dir, `${lane}-${at}-${randomUUID().slice(0, 8)}.jpg`);
  writeFileSync(file, bytes);
  appendFileSync(join(dir, `${lane}.jsonl`), `${JSON.stringify({ at, file, flow, lane })}\n`);
}

/** Ordinary Playwright: locators, trusted input and web-first assertions. */
export async function runStepByStep(page, ops, capture) {
  for (const o of ops) {
    const target = o.id ? page.getByTestId(o.id) : undefined;
    if (o.op === "boot") await page.evaluate((c) => window.__spanaBoot(c), o.config);
    else if (o.op === "tap") await target.click();
    else if (o.op === "fill") await target.fill(o.text);
    else if (o.op === "visible") await expect(target).toBeVisible();
    else if (o.op === "text") await expect(target).toHaveText(o.text);
    else if (o.op === "contains") await expect(target).toContainText(o.text);
    else if (o.op === "enabled") await expect(target).toBeEnabled();
    else if (o.op === "disabled") await expect(target).toBeDisabled();
    else throw new Error(`Unknown op: ${o.op}`);
    if (capture) {
      const bytes = await page.screenshot({ type: "jpeg", quality: 70 });
      if (capture.dir) keepFrame(bytes, capture);
    }
  }
}

/**
 * Control: the whole flow in one `page.evaluate`. Events are synthetic, as in Spana's `app.batch()`.
 * It checks visibility, disabled state and hit target, and waits up to 5 s per step.
 */
export async function runInPage(page, ops) {
  await page.evaluate(async (steps) => {
    const shown = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
    };
    const hittable = (el) => {
      if (!shown(el) || el.disabled) return false;
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      return hit === el || el.contains(hit);
    };
    const norm = (el) => el.textContent.replaceAll(/\s+/g, " ").trim();
    const checks = {
      tap: hittable,
      fill: (el) => shown(el) && !el.disabled,
      visible: shown,
      text: (el, o) => shown(el) && norm(el) === o.text,
      contains: (el, o) => shown(el) && norm(el).includes(o.text),
      enabled: (el) => shown(el) && !el.disabled,
      disabled: (el) => shown(el) && el.disabled,
    };
    for (const o of steps) {
      if (o.op === "boot") {
        await window.__spanaBoot(o.config);
        continue;
      }
      const deadline = performance.now() + 5_000;
      let el = document.querySelector(`[data-testid="${o.id}"]`);
      while (!(el && checks[o.op](el, o))) {
        if (performance.now() > deadline) throw new Error(`${o.op} ${o.id} timed out`);
        await new Promise((done) => setTimeout(done, 1));
        el = document.querySelector(`[data-testid="${o.id}"]`);
      }
      if (o.op === "tap") el.click();
      if (o.op === "fill") {
        el.focus();
        el.value = o.text;
        el.dispatchEvent(new InputEvent("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }
  }, ops);
}
