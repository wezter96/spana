import { flow } from "spana-test";

// User code between steps on a busy page: Node sleeps and a few calls. Any time spana spends
// on the event loop handling the page's events shows up here, outside every step.
export default flow("micro lag: sleeps and helpers on a noisy page", async ({ app }) => {
  await app.openLink(`${process.env["MICRO_URL"]}/noisy`);
  let lag = 0;
  for (let i = 0; i < 20; i++) {
    const t = performance.now();
    await new Promise((r) => setTimeout(r, 50));
    lag += performance.now() - t - 50;
    await app.evaluate("document.title");
    await app.isVisible({ css: "#title" });
  }
  console.log(`MICRO_LAG ${lag.toFixed(1)}`);
});
