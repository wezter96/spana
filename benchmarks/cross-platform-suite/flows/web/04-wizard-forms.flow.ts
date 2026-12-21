import { flow } from "../../../../packages/spana/dist/index.js";

const BASE = process.env.BENCH_URL || "http://127.0.0.1:4510";
const tid = (testID: string) => ({ testID });

export const w04_01 = flow(
  "04.1 Wizard step 1 validates required fields",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/wizard`);
    await app.tap(tid("wiz-next-1"));
    await expect(tid("wiz-err")).toHaveText("Enter valid name and email");
  },
);

export const w04_02 = flow(
  "04.2 Wizard step 1 accepts valid applicant and advances to step 2",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/wizard`);
    await app.fill(tid("wiz-name"), "Klara Lind");
    await app.fill(tid("wiz-email"), "klara@sokhem.se");
    await app.tap(tid("wiz-next-1"));
    await expect(tid("wizard-heading")).toHaveText("Application Step 2 of 3");
  },
);

export const w04_03 = flow(
  "04.3 Wizard step 2 tier selection and live note char counter",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/wizard`);
    await app.fill(tid("wiz-name"), "Ada Lovelace");
    await app.fill(tid("wiz-email"), "ada@sokhem.se");
    await app.tap(tid("wiz-next-1"));
    await app.fill(tid("wiz-income"), "780000");
    await app.selectOption(tid("wiz-tier"), "priority");
    await app.fill(tid("wiz-note"), "Pre-approved loan ready");
    await expect(tid("wiz-note-count")).toHaveText("23 chars");
  },
);

export const w04_04 = flow(
  "04.4 Wizard step 3 submit stays disabled until terms checked",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/wizard`);
    await app.fill(tid("wiz-name"), "Ada Lovelace");
    await app.fill(tid("wiz-email"), "ada@sokhem.se");
    await app.tap(tid("wiz-next-1"));
    await app.tap(tid("wiz-next-2"));
    await expect(tid("wiz-submit")).toBeDisabled();
    await app.tap(tid("wiz-terms"));
    await expect(tid("wiz-submit")).toBeEnabled();
  },
);

export const w04_05 = flow(
  "04.5 Full 3-step wizard submits inquiry and shows reference",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/wizard`);
    await app.fill(tid("wiz-name"), "Ada Lovelace");
    await app.fill(tid("wiz-email"), "ada@sokhem.se");
    await app.tap(tid("wiz-next-1"));
    await app.fill(tid("wiz-income"), "850000");
    await app.selectOption(tid("wiz-tier"), "priority");
    await app.tap(tid("wiz-next-2"));
    await expect(tid("wiz-review")).toContainText("priority");
    await app.tap(tid("wiz-terms"));
    await app.tap(tid("wiz-submit"));
    await expect(tid("wizard-complete")).toHaveText("Application Submitted");
    await expect(tid("wizard-ref")).toContainText("INQ-");
  },
);

export default [w04_01, w04_02, w04_03, w04_04, w04_05];
