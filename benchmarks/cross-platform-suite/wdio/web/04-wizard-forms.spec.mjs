import assert from "node:assert/strict";
import { openClean, tid, waitContains, waitText } from "./_helpers.mjs";

describe("04 Wizard Forms", () => {
  it("04.1 Wizard step 1 validates required fields", async () => {
    await openClean("/wizard");
    await $(tid("wiz-next-1")).click();
    await waitText(tid("wiz-err"), "Enter valid name and email");
  });

  it("04.2 Wizard step 1 accepts valid applicant and advances to step 2", async () => {
    await openClean("/wizard");
    await $(tid("wiz-name")).setValue("Klara Lind");
    await $(tid("wiz-email")).setValue("klara@sokhem.se");
    await $(tid("wiz-next-1")).click();
    await waitText(tid("wizard-heading"), "Application Step 2 of 3");
  });

  it("04.3 Wizard step 2 tier selection and live note char counter", async () => {
    await openClean("/wizard");
    await $(tid("wiz-name")).setValue("Ada Lovelace");
    await $(tid("wiz-email")).setValue("ada@sokhem.se");
    await $(tid("wiz-next-1")).click();
    await $(tid("wiz-income")).setValue("780000");
    await $(tid("wiz-tier")).selectByAttribute("value", "priority");
    await $(tid("wiz-note")).setValue("Pre-approved loan ready");
    await waitText(tid("wiz-note-count"), "23 chars");
  });

  it("04.4 Wizard step 3 submit stays disabled until terms checked", async () => {
    await openClean("/wizard");
    await $(tid("wiz-name")).setValue("Ada Lovelace");
    await $(tid("wiz-email")).setValue("ada@sokhem.se");
    await $(tid("wiz-next-1")).click();
    await $(tid("wiz-next-2")).click();
    assert.equal(await $(tid("wiz-submit")).isEnabled(), false);
    await $(tid("wiz-terms")).click();
    assert.equal(await $(tid("wiz-submit")).isEnabled(), true);
  });

  it("04.5 Full 3-step wizard submits inquiry and shows reference", async () => {
    await openClean("/wizard");
    await $(tid("wiz-name")).setValue("Ada Lovelace");
    await $(tid("wiz-email")).setValue("ada@sokhem.se");
    await $(tid("wiz-next-1")).click();
    await $(tid("wiz-income")).setValue("850000");
    await $(tid("wiz-tier")).selectByAttribute("value", "priority");
    await $(tid("wiz-next-2")).click();
    await waitContains(tid("wiz-review"), "priority");
    await $(tid("wiz-terms")).click();
    await $(tid("wiz-submit")).click();
    await waitText(tid("wizard-complete"), "Application Submitted");
    await waitContains(tid("wizard-ref"), "INQ-");
  });
});
