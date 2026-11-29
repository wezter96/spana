import { flow } from "spana-test";

export default flow(
  "micro evals: 100 evaluate calls on a page with 30 iframes",
  async ({ app }) => {
    await app.openLink(`${process.env["MICRO_URL"]}/manyframes`);
    await app.evaluate(
      "new Promise((r) => (document.readyState === 'complete' ? r(1) : addEventListener('load', () => r(1))))",
    );
    for (let i = 0; i < 100; i++) await app.evaluate("document.title");
  },
);
