import { expect, test } from "bun:test";
import results from "./results.json";

const read = (path: string) => Bun.file(new URL("../../" + path, import.meta.url)).text();
const readme = await read("README.md");
const docs = await read("apps/docs/src/content/docs/compare.mdx");
const chart = await read("docs/assets/benchmark-20flows.svg");
const rows = chart.match(/<g\b[^>]*>(?:(?!<g\b)[\s\S])*?<\/g>/g) ?? [];
const suite = results.liveMultiStep20Flows;
const ms = (n: number) => n.toLocaleString("en-US");
const seconds = (n: number) => (Math.round(n / 10) / 100).toFixed(2) + " s";

function line(text: string, label: string) {
  const match = text.split("\n").find((row) => row.includes(label));
  if (!match) throw new Error("Missing benchmark row: " + label);
  return match;
}

test("published chart matches the README chart", async () => {
  expect(await read("apps/docs/public/assets/benchmark-20flows.svg")).toBe(chart);
});

const one = suite.playwrightStorageStateSerial.totalMs;
const four = suite.playwrightParallel4.totalMs;
const wdio = suite.webdriverioHttpUiLogin.totalMs;

// Each row binds a chart label and, where published, the README and docs labels.
const cases = [
  [suite.webdriverioHttpUiLogin, "HTTP, UI login"],
  [
    suite.playwrightStorageStateSerial,
    "storageState, 1w",
    "library mode",
    "Playwright, `storageState`",
  ],
  [suite.webdriverioHttpStateInject, "HTTP, state inject"],
  [
    suite.playwrightParallel4,
    "Playwright (4 parallel",
    "Playwright (4 parallel",
    "Playwright, 4 parallel",
  ],
  [suite.spanaDirectCdpSerial1w, "CDP (1w, fresh", "CDP (`engine:", "CDP (`engine:", one],
  [suite.spanaDirectCdpPlayback4w, "Video Playback", "Video Playback", "Video Playback", four],
  [
    suite.spanaDirectCdpPool4w,
    "Pool (4w, fresh",
    "CDP Pool (`engine:",
    "CDP Pool, 4 workers",
    four,
  ],
  [
    suite.spanaDirectCdpHotCache1w,
    "hot-cache (1w",
    'contextIsolation: "hot-cache"',
    "`hot-cache`, 1 worker",
    one,
    true,
  ],
  [
    suite.spanaDirectCdpHotCache4w,
    "hot-cache (4w",
    'contextIsolation: "hot-cache"',
    "`hot-cache`, 4 workers",
    four,
    true,
  ],
  [
    suite.spanaBridgeSerial,
    "spana-bridge (1w",
    "Spana + `spana-bridge`",
    "Spana + `spana-bridge`",
    one,
    true,
  ],
  [
    suite.spanaSharedPoolParallel4,
    "Shared Pool (4w",
    "Shared Pool (4w",
    "Shared Pool, 4 workers",
    four,
    true,
  ],
] as const;

for (const [{ totalMs }, label, brief, detail, baseline, optional] of cases) {
  test("20-flow benchmark: " + label, () => {
    const row = rows.find((group) => group.includes(label));
    expect(row).toContain(">" + ms(totalMs) + " ms<");
    // The horizontal scale is 500 pixels for 20 seconds.
    expect(row?.match(/<rect\b[^>]*width="(\d+)"/)?.[1]).toBe(String(Math.round(totalMs / 40)));
    if (!brief || !detail) return;
    const summary = line(readme, brief);
    const comparison = line(docs, detail);
    expect(summary.match(/[\d,]+/g)).toContain(ms(totalMs));
    expect(comparison.match(/\d+\.\d+ s/g)).toContain(seconds(totalMs));
    if (!baseline) return;
    const ratio = baseline / totalMs;
    expect(row).toContain(ratio.toFixed(1) + "× vs PW");
    expect(comparison).toContain(ratio.toFixed(optional ? 1 : 2) + "×");
    const reference = optional ? (wdio / totalMs).toFixed(1) + "× WDIO" : ratio.toFixed(2) + "×";
    expect(optional ? row : summary).toContain(reference);
  });
}

test("PR subset timing and flow counts", () => {
  const { totalMs, flowsKept, flowsTotal } = suite.spanaDirectCdpPathRule4w;
  const counts = flowsKept + " of " + flowsTotal;
  const summary = line(readme, "PR Subset Filter");
  expect(summary).toContain(counts);
  expect(summary).toContain(ms(totalMs) + " ms");
  expect(docs).toContain("**" + counts + "** flows");
  expect(docs).toContain("in `" + seconds(totalMs) + "` (4w Direct CDP)");
});

const diff = results.rustNativePngDiff;
const replay = results.agenticVsReplayCache;
for (const [label, before, after, speedup] of [
  ["pixelmatch", diff.jsMs, diff.rustMs, diff.speedup],
  [
    "Verified Replay Cache (`--strict-cache`) vs",
    replay.liveLlmActMs,
    replay.strictReplayCacheMs,
    replay.speedup,
  ],
] as const) {
  test("utility benchmark: " + label, () => {
    expect(speedup).toBe(Number((before / after).toFixed(1)));
    for (const text of [readme, docs]) {
      const row = line(text, label);
      expect(row).toContain((label === "pixelmatch" ? before.toFixed(1) : ms(before)) + " ms");
      expect(row).toContain(ms(after) + " ms");
      expect(row).toContain(speedup + "× faster");
    }
    expect(chart).toContain(">" + speedup + "× faster<");
    expect(chart).toContain(">" + ms(before) + "ms → " + ms(after) + "ms<");
  });
}
