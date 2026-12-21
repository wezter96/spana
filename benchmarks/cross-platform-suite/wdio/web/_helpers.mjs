export const tid = (id) => `[data-testid="${id}"]`;

export async function openClean(path) {
  await browser.deleteCookies();
  await browser.url(path);
  await browser.execute(() => {
    try {
      localStorage.clear();
      sessionStorage.clear();
    } catch {}
    if (typeof window.__spanaReset === "function" && location.pathname === "/") {
      window.__spanaReset();
    }
  });
  await browser.url(path);
}

export async function waitText(selector, expected) {
  const el = await $(selector);
  await el.waitForExist();
  await browser.waitUntil(async () => (await el.getText()).trim() === expected, {
    timeout: 10_000,
    timeoutMsg: `expected ${selector} text "${expected}"`,
  });
}

export async function waitContains(selector, expected) {
  const el = await $(selector);
  await el.waitForExist();
  await browser.waitUntil(async () => (await el.getText()).includes(expected), {
    timeout: 10_000,
    timeoutMsg: `expected ${selector} to contain "${expected}"`,
  });
}
