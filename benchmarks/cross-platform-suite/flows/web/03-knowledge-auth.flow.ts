import { flow } from "../../../../packages/spana/dist/index.js";

const BASE = process.env.BENCH_URL || "http://127.0.0.1:4510";
const tid = (testID: string) => ({ testID });

export const w03_01 = flow(
  "03.1 Knowledge bank filters articles and opens detail",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/knowledge`);
    await expect(tid("knowledge-heading")).toHaveText("Kunskapsbank");
    await app.fill(tid("article-search"), "BRF");
    await app.tap(tid("article-a4"));
    await expect(tid("article-title")).toHaveText("Analysera BRF-ekonomi");
    await app.tap(tid("article-back"));
    await expect(tid("knowledge-heading")).toBeVisible();
  },
);

export const w03_02 = flow(
  "03.2 Unauthenticated dashboard redirects to login",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/dashboard`);
    await expect(tid("login-heading")).toHaveText("Sign in");
    const href = await app.evaluate<string>("location.href");
    if (!href.includes("/login?next=/dashboard")) {
      throw new Error(`expected redirect to /login?next=/dashboard, got ${href}`);
    }
  },
);

export const w03_03 = flow(
  "03.3 Invalid login credentials display error alert",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/login`);
    await app.fill(tid("login-email"), "wrong@sokhem.se");
    await app.fill(tid("login-password"), "badpass");
    await app.tap(tid("login-submit"));
    await expect(tid("login-error")).toHaveText("Invalid credentials");
  },
);

export const w03_04 = flow("03.4 Valid login navigates to dashboard", async ({ app, expect }) => {
  await app.openLink(`${BASE}/login`);
  await app.fill(tid("login-email"), "ada@sokhem.se");
  await app.fill(tid("login-password"), "secret123");
  await app.tap(tid("login-submit"));
  await expect(tid("dashboard-heading")).toHaveText("Welcome, Ada");
  await expect(tid("user-role")).toContainText("buyer");
});

export const w03_05 = flow(
  "03.5 Logout clears session and returns to login",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/login`);
    await app.fill(tid("login-email"), "ada@sokhem.se");
    await app.fill(tid("login-password"), "secret123");
    await app.tap(tid("login-submit"));
    await expect(tid("dashboard-heading")).toBeVisible();
    await app.tap(tid("logout-btn"));
    await expect(tid("login-heading")).toBeVisible();
  },
);

export default [w03_01, w03_02, w03_03, w03_04, w03_05];
