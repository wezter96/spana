import { openClean, tid, waitText } from "./_helpers.mjs";

describe("07 Iframes & Embed", () => {
  it("07.1 Same-origin calculator iframe computes monthly cost", async () => {
    await openClean("/embed");
    const frame = await $("#calc-local");
    await frame.waitForExist();
    await browser.switchFrame(frame);
    await $(tid("calc-loan")).setValue("4000000");
    await $(tid("calc-rate")).setValue("4.5");
    await $(tid("calc-btn")).click();
    await waitText(tid("calc-out"), "15000 kr/mo");
    await browser.switchFrame(null);
  });

  it("07.2 Cross-origin OOPIF calculator iframe computes monthly cost", async () => {
    await openClean("/embed");
    const frame = await $("#calc-xorigin");
    await frame.waitForExist();
    await browser.switchFrame(frame);
    await $(tid("calc-loan")).setValue("5000000");
    await $(tid("calc-rate")).setValue("3.0");
    await $(tid("calc-btn")).click();
    await waitText(tid("calc-out"), "12500 kr/mo");
    await browser.switchFrame(null);
  });

  it("07.3 Preview preset bar toggles desktop and mobile", async () => {
    await openClean("/embed");
    await waitText(tid("preset-active"), "desktop");
    await $(tid("preset-mobile")).click();
    await waitText(tid("preset-active"), "mobile");
    await $(tid("preset-desktop")).click();
    await waitText(tid("preset-active"), "desktop");
  });

  it("07.4 Copy share link updates live status region", async () => {
    await openClean("/embed");
    await $(tid("copy-share")).click();
    await waitText(tid("share-status"), "Link copied");
  });

  it("07.5 Property rate table toggles ascending/descending sort", async () => {
    await openClean("/embed");
    await waitText('[data-testid="rate-tbody"] tr:first-child td:last-child', "3.1%");
    await $(tid("sort-rate")).click();
    await waitText('[data-testid="rate-tbody"] tr:first-child td:last-child', "3.8%");
  });
});
