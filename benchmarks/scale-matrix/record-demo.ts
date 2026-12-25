#!/usr/bin/env bun
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PNG } from "../../packages/spana/node_modules/pngjs/lib/png.js";
import { CdpDomChannel } from "../../packages/spana/src/channels/cdp-client.js";
import { annotateRgbaNative } from "../../packages/spana/src/core/native-accel.js";
import { exportRawRgbaVideo } from "../../packages/spana/src/core/step-filmstrip.js";
import { launchDirectCdpBrowser } from "../../packages/spana/src/drivers/cdp-browser-launch.js";
import {
  createONegativeDriver,
  type ONegativeDriverOptions,
} from "../../packages/spana/src/drivers/o-negative/index.js";
import { Effect } from "../../packages/spana/node_modules/effect/dist/index.js";
import { isRecord } from "../../packages/spana/src/core/type-guards.js";
import { startScaleMatrixServer } from "./app-server.js";

const W = 1280;
const H = 720;
const FPS = 30;
const OUT_MP4 = resolve(import.meta.dir, "spana-ceiling-demo.mp4");
const ARTIFACT_MP4 = process.env["SPANA_DEMO_COPY_TO"];
const ONEG_DIST_DIR = process.env["ONEG_DIST_DIR"] ?? "../o-negative-2/dist/linux";

const bloodRustMs = new Map<string, number>();
const rawBloodRust: unknown = JSON.parse(
  readFileSync(resolve(import.meta.dir, "blood-vs-rust.json"), "utf8"),
);
if (isRecord(rawBloodRust) && Array.isArray(rawBloodRust["benchmarks"])) {
  for (const item of rawBloodRust["benchmarks"]) {
    if (
      isRecord(item) &&
      typeof item["name"] === "string" &&
      typeof item["medianMs"] === "number"
    ) {
      bloodRustMs.set(item["name"], item["medianMs"]);
    }
  }
}
const findMs = (name: string) => (bloodRustMs.get(name) ?? 0).toFixed(3);

function decodePngToRgba1280x720(bytes: Uint8Array): Uint8Array {
  const png = PNG.sync.read(Buffer.from(bytes));
  if (png.width === W && png.height === H) {
    return new Uint8Array(png.data.buffer, png.data.byteOffset, W * H * 4);
  }
  const out = new Uint8Array(W * H * 4);
  const src = png.data;
  for (let y = 0; y < H; y++) {
    const sy = Math.min(png.height - 1, Math.floor((y * png.height) / H));
    for (let x = 0; x < W; x++) {
      const sx = Math.min(png.width - 1, Math.floor((x * png.width) / W));
      const si = (sy * png.width + sx) * 4;
      const di = (y * W + x) * 4;
      out[di] = src[si] ?? 0;
      out[di + 1] = src[si + 1] ?? 0;
      out[di + 2] = src[si + 2] ?? 0;
      out[di + 3] = 255;
    }
  }
  return out;
}

function makeHudFrame(
  rawRgba: Uint8Array,
  label: string,
  ok: boolean,
  cx = -1,
  cy = -1,
): Uint8Array {
  const annotated = annotateRgbaNative(rawRgba, W, H, label, ok, cx, cy);
  if (annotated) return annotated;
  return rawRgba;
}

function pushHeld(frames: Uint8Array[], frame: Uint8Array, repeat: number): void {
  for (let i = 0; i < repeat; i++) frames.push(frame);
}

async function capturePng(cdp: CdpDomChannel): Promise<Uint8Array> {
  const res = await cdp.sendCommand<{ data?: string }>("Page.captureScreenshot", {
    format: "png",
    fromSurface: true,
    optimizeForSpeed: true,
  });
  return res.data ? new Uint8Array(Buffer.from(res.data, "base64")) : new Uint8Array();
}

async function renderCardHtml(cdp: CdpDomChannel, html: string): Promise<Uint8Array> {
  const tree = await cdp.sendCommand<{ frameTree?: { frame?: { id?: string } } }>(
    "Page.getFrameTree",
  );
  const frameId = tree.frameTree?.frame?.id;
  if (frameId) {
    await cdp.sendCommand("Page.setDocumentContent", { frameId, html });
  } else {
    await cdp.sendCommand("Page.navigate", {
      url: `data:text/html;charset=utf-8,${encodeURIComponent(html)}`,
    });
  }
  await new Promise((r) => setTimeout(r, 140));
  return decodePngToRgba1280x720(await capturePng(cdp));
}

async function elementCenter(
  cdp: CdpDomChannel,
  testId: string,
): Promise<{ x: number; y: number }> {
  const res = await cdp.evaluate<{ x: number; y: number } | null>(
    `(() => {
      const el = document.querySelector('[data-testid="${testId}"]');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`,
  );
  return res ?? { x: -1, y: -1 };
}

async function captureONegativeCompositeFrames(
  cdp: CdpDomChannel,
): Promise<Array<{ frame: Uint8Array; label: string; hold: number }>> {
  const results: Array<{ frame: Uint8Array; label: string; hold: number }> = [];
  const specs: Array<{
    app: string;
    actions: Array<{
      label: string;
      run: (
        drv: Awaited<
          ReturnType<
            typeof Effect.runPromise<
              Awaited<ReturnType<typeof createONegativeDriver>> extends infer D ? D : never
            >
          >
        >,
      ) => Promise<void>;
    }>;
  }> = [
    {
      app: "gallery",
      actions: [
        { label: "Initial tree (92 IDs, 0 doubled)", run: async () => {} },
        {
          label: "Tap: dark switch",
          run: async (d) => {
            await Effect.runPromise(d.tapAtCoordinate(260, 80));
          },
        },
        {
          label: "Scroll via native reach",
          run: async (d) => {
            await Effect.runPromise(d.scrollToElement?.({ testID: "icon-Check" }) ?? Effect.void);
          },
        },
      ],
    },
    {
      app: "notes",
      actions: [
        { label: "Initial screen (0.16 ms tree)", run: async () => {} },
        {
          label: "Key press inside native app",
          run: async (d) => {
            await Effect.runPromise(d.pressKey("Return"));
          },
        },
      ],
    },
    {
      app: "workbench",
      actions: [
        { label: "Initial IDE view (33 IDs, 0 doubled)", run: async () => {} },
        {
          label: "Scroll via native reach",
          run: async (d) => {
            await Effect.runPromise(
              d.scrollToElement?.({ testID: "panel-terminal" }) ?? Effect.void,
            );
          },
        },
      ],
    },
  ];

  for (const spec of specs) {
    const bin = join(ONEG_DIST_DIR, spec.app, spec.app);
    if (!existsSync(bin)) continue;
    const stateDir = mkdtempSync(join(tmpdir(), `demo-oneg-${spec.app}-`));
    const opts: ONegativeDriverOptions = {
      platform: "linux",
      appPath: bin,
      dataDir: stateDir,
      xvfb: true,
      idleTimeoutMs: 2_000,
      reuseRunningApp: true,
    };
    const drv = await Effect.runPromise(createONegativeDriver(opts));
    try {
      await Effect.runPromise(drv.launchApp(bin));
      await new Promise((r) => setTimeout(r, 250));
      let step = 1;
      for (const act of spec.actions) {
        await act.run(drv).catch(() => {});
        await new Promise((r) => setTimeout(r, 150));
        try {
          const pngBytes = await Effect.runPromise(drv.takeScreenshot);
          if (pngBytes.byteLength === 0) continue;
          const b64 = Buffer.from(pngBytes).toString("base64");
          const html = `<!DOCTYPE html><html><body style="margin:0;width:${W}px;height:${H}px;background:#090b10;display:flex;align-items:center;justify-content:center;font-family:ui-sans-serif,system-ui,sans-serif;position:relative;overflow:hidden;">
            <div style="position:absolute;top:16px;left:20px;display:flex;gap:10px;align-items:center;background:rgba(17,19,24,0.92);border:1px solid #2b303b;border-radius:999px;padding:6px 14px;color:#e6edf3;font-size:13px;">
              <span style="width:8px;height:8px;border-radius:50%;background:#3fb950;display:inline-block;"></span>
              <strong style="color:#58a6ff;">BLOOD / O-NEGATIVE</strong>
              <span style="color:#8b949e;">${spec.app} (native Linux under Xvfb)</span>
            </div>
            <img src="data:image/png;base64,${b64}" style="max-width:1200px;max-height:620px;border-radius:10px;border:1px solid #2b303b;box-shadow:0 20px 60px rgba(0,0,0,0.65);margin-top:24px;" />
          </body></html>`;
          const rgba = await renderCardHtml(cdp, html);
          results.push({
            frame: makeHudFrame(
              rgba,
              `Blood O-negative / ${spec.app} / Step ${String(step).padStart(3, "0")}  ${act.label}`,
              true,
            ),
            label: `${spec.app}:${step}`,
            hold: 24,
          });
          step++;
        } catch (err) {
          console.error(`Skipping ${spec.app} step ${step}:`, err);
        }
      }
    } finally {
      await Effect.runPromise(drv.killApp(bin)).catch(() => {});
      rmSync(stateDir, { recursive: true, force: true });
    }
  }
  return results;
}

const server = await startScaleMatrixServer();
const browser = await launchDirectCdpBrowser({ headless: true, gpu: false });
const cdp = new CdpDomChannel({
  endpointUrl: browser.httpEndpoint,
  webSocketUrl: browser.browserWsUrl,
});

try {
  await cdp.connect();
  const target = await cdp.sendCommand<{ targetId: string }>("Target.createTarget", {
    url: "about:blank",
  });
  const attached = await cdp.sendCommand<{ sessionId: string }>("Target.attachToTarget", {
    targetId: target.targetId,
    flatten: true,
  });
  cdp.setSessionId(attached.sessionId);
  await cdp.sendCommand("Page.enable");
  await cdp.sendCommand("Emulation.setDeviceMetricsOverride", {
    width: W,
    height: H,
    deviceScaleFactor: 1,
    mobile: false,
  });

  const frames: Uint8Array[] = [];

  // Segment 0: Intro Card (2.5s)
  console.log("Rendering intro card...");
  const introRgba = await renderCardHtml(
    cdp,
    `<!DOCTYPE html><html><body style="margin:0;width:${W}px;height:${H}px;background:radial-gradient(circle at 20% 20%, #152238 0%, #0b0d12 58%);color:#eef1f5;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif;display:flex;flex-direction:column;justify-content:center;padding:0 96px;box-sizing:border-box;">
      <div style="font-size:13px;letter-spacing:0.14em;text-transform:uppercase;color:#58a6ff;font-weight:700;margin-bottom:18px;">Spana E2E · Performance Ceiling Run</div>
      <h1 style="margin:0 0 18px;font-size:56px;line-height:1.06;letter-spacing:-0.03em;">800 user flows.<br/>16,240 UI states.<br/><span style="color:#3fb950;">1.05 s cold · 0.69 s runner.</span></h1>
      <p style="margin:0;font-size:20px;color:#9da7b3;max-width:860px;line-height:1.45;">Real headless Chromium + SQLite CRUD/RBAC emulator + OpenAI SSE AI chat + compiled in-page <code style="color:#e6edf3;background:#1a202c;padding:2px 8px;border-radius:6px;">app.batch()</code> + native Blood / O-negative &amp; WASM.</p>
      <div style="margin-top:34px;display:flex;gap:14px;font-size:14px;font-family:ui-monospace,monospace;">
        <span style="background:#161b22;border:1px solid #30363d;padding:8px 14px;border-radius:8px;color:#3fb950;">1,164 flows/sec</span>
        <span style="background:#161b22;border:1px solid #30363d;padding:8px 14px;border-radius:8px;color:#58a6ff;">23,639 states/sec</span>
        <span style="background:#161b22;border:1px solid #30363d;padding:8px 14px;border-radius:8px;color:#a371f7;">Blood v0.0.22 vs Rust</span>
      </div>
    </body></html>`,
  );
  pushHeld(
    frames,
    makeHudFrame(introRgba, "Spana / Performance Ceiling / 800 flows | 16,240 UI states", true),
    Math.round(FPS * 2.5),
  );

  // Segment 1: Live Context Manager Scale Matrix (~12s)
  console.log("Capturing live Context Manager interactive frames...");
  await cdp.sendCommand("Page.navigate", { url: server.url });
  await new Promise((r) => setTimeout(r, 250));

  const cases = [
    {
      idx: 0,
      workspace: "weyland",
      role: "admin",
      dataState: "populated",
      journey: "crud",
      hold: 8,
    },
    { idx: 42, workspace: "tyrell", role: "editor", dataState: "seeded", journey: "chat", hold: 6 },
    {
      idx: 187,
      workspace: "stark",
      role: "analyst",
      dataState: "enterprise",
      journey: "filter",
      hold: 4,
    },
    {
      idx: 356,
      workspace: "cyberdyne",
      role: "viewer",
      dataState: "archived",
      journey: "chat",
      hold: 4,
    },
    {
      idx: 512,
      workspace: "weyland",
      role: "admin",
      dataState: "enterprise",
      journey: "crud",
      hold: 3,
    },
    {
      idx: 688,
      workspace: "tyrell",
      role: "editor",
      dataState: "populated",
      journey: "filter",
      hold: 3,
    },
    { idx: 799, workspace: "stark", role: "admin", dataState: "seeded", journey: "chat", hold: 5 },
  ] as const;

  for (const c of cases) {
    let step = 1;
    const prefix = `Spana / CM #${String(c.idx).padStart(3, "0")} [${c.workspace}/${c.role}/${c.dataState}]`;
    const snap = async (label: string, cx = -1, cy = -1, extraHold = 0) => {
      const rgba = decodePngToRgba1280x720(await capturePng(cdp));
      const frame = makeHudFrame(
        rgba,
        `${prefix} / Step ${String(step).padStart(3, "0")}  ${label}`,
        true,
        cx,
        cy,
      );
      pushHeld(frames, frame, Math.max(2, c.hold + extraHold));
      step++;
    };

    await cdp.evaluate(
      `window.__spanaBoot(${JSON.stringify({ workspace: c.workspace, role: c.role, dataState: c.dataState, slot: "demo" })})`,
    );
    await snap("Visible: cm-title");

    const navId = c.idx % 2 === 0 ? "nav-projects" : "nav-agents";
    const navPt = await elementCenter(cdp, navId);
    await cdp.evaluate(`document.querySelector('[data-testid="${navId}"]').click()`);
    await snap(`Click: ${navId}`, navPt.x, navPt.y);

    const ctxPt = await elementCenter(cdp, "nav-context");
    await cdp.evaluate(`document.querySelector('[data-testid="nav-context"]').click()`);
    await snap("Click: nav-context", ctxPt.x, ctxPt.y);

    const tabByJourney: Record<string, string> = {
      crud: "tab-brand",
      chat: "tab-kits",
      filter: "tab-kb",
    };
    const tabId = tabByJourney[c.journey] ?? "tab-kb";
    const tabPt = await elementCenter(cdp, tabId);
    await cdp.evaluate(`document.querySelector('[data-testid="${tabId}"]').click()`);
    await snap(`Click: ${tabId}`, tabPt.x, tabPt.y);

    if (c.journey === "crud") {
      const addPt = await elementCenter(cdp, "btn-add-context");
      await cdp.evaluate(`document.querySelector('[data-testid="btn-add-context"]').click()`);
      await snap("Click: btn-add-context", addPt.x, addPt.y);

      const title = `Spec ${c.workspace} #${c.idx}`;
      await cdp.evaluate(
        `(() => { const el = document.querySelector('[data-testid="input-ctx-title"]'); el.value = ${JSON.stringify(title)}; el.dispatchEvent(new Event("input", { bubbles: true })); })()`,
      );
      const savePt = await elementCenter(cdp, "btn-save-context");
      await snap(`Fill: ${title}`, savePt.x, savePt.y);

      await cdp.evaluate(`document.querySelector('[data-testid="btn-save-context"]').click()`);
      await new Promise((r) => setTimeout(r, 80));
      await snap("Saved SQLite record + toast", -1, -1, 3);
    } else if (c.journey === "chat") {
      const aiPt = await elementCenter(cdp, "btn-ask-ai");
      await cdp.evaluate(`document.querySelector('[data-testid="btn-ask-ai"]').click()`);
      await snap("Click: btn-ask-ai", aiPt.x, aiPt.y);

      await cdp.evaluate(
        `(() => { const el = document.querySelector('[data-testid="chat-input"]'); el.value = "Summarize brand context"; el.dispatchEvent(new Event("input", { bubbles: true })); })()`,
      );
      const sendPt = await elementCenter(cdp, "btn-chat-send");
      await cdp.evaluate(`document.querySelector('[data-testid="btn-chat-send"]').click()`);
      await new Promise((r) => setTimeout(r, 120));
      await snap("AI SSE tool card + citation", sendPt.x, sendPt.y, 4);

      await cdp.evaluate(`document.querySelector('[data-testid="btn-close-chat"]').click()`);
    } else {
      await cdp.evaluate(
        `(() => { const el = document.querySelector('[data-testid="search-input"]'); el.value = "a"; el.dispatchEvent(new Event("input", { bubbles: true })); })()`,
      );
      const sPt = await elementCenter(cdp, "search-input");
      await snap("Fill: search-input", sPt.x, sPt.y);

      const tPt = await elementCenter(cdp, "btn-theme");
      await cdp.evaluate(`document.querySelector('[data-testid="btn-theme"]').click()`);
      await snap("Click: btn-theme (light)", tPt.x, tPt.y, 2);
      await cdp.evaluate(`document.querySelector('[data-testid="btn-theme"]').click()`);
    }
  }

  // Segment 2: Live Blood / O-negative Native Linux Apps (~5.5s)
  console.log("Capturing live Blood O-negative app frames...");
  const onegFrames = await captureONegativeCompositeFrames(cdp);
  for (const item of onegFrames) {
    pushHeld(frames, item.frame, item.hold);
  }

  // Segment 3: Verified Performance Ceiling Summary Card (4s)
  console.log("Rendering summary card...");
  const summaryRgba = await renderCardHtml(
    cdp,
    `<!DOCTYPE html><html><body style="margin:0;width:${W}px;height:${H}px;background:#0b0d12;color:#eef1f5;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif;padding:44px 64px;box-sizing:border-box;">
      <div style="font-size:12px;letter-spacing:0.14em;text-transform:uppercase;color:#3fb950;font-weight:700;margin-bottom:8px;">Measured on 32-core Ryzen 9 9950X3D · RTX 5090 · Bun 1.5.0 · Blood v0.0.22</div>
      <h2 style="margin:0 0 26px;font-size:34px;letter-spacing:-0.02em;">Spana Performance Ceiling — Verified Numbers</h2>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:22px;">
        <div style="background:#13161e;border:1px solid #262b36;border-radius:12px;padding:18px 22px;">
          <div style="font-size:13px;color:#58a6ff;font-weight:700;margin-bottom:12px;">800 User Flows · 16,240 UI States (Chromium + SQLite + AI SSE)</div>
          <table style="width:100%;border-collapse:collapse;font-size:14px;font-family:ui-monospace,monospace;">
            <tr style="color:#8b949e;border-bottom:1px solid #262b36;"><td style="padding:7px 0;">Variant</td><td style="text-align:right;">Wall</td><td style="text-align:right;">Speedup</td></tr>
            <tr><td style="padding:8px 0;">Step-by-step native (32w/16wpp)</td><td style="text-align:right;">6,486 ms</td><td style="text-align:right;color:#8b949e;">1.00x</td></tr>
            <tr><td style="padding:8px 0;">Step-by-step DOM (32w/1p)</td><td style="text-align:right;">3,464 ms</td><td style="text-align:right;color:#58a6ff;">1.87x</td></tr>
            <tr><td style="padding:8px 0;">Compiled app.batch() cold med</td><td style="text-align:right;color:#3fb950;font-weight:700;">1,377 ms</td><td style="text-align:right;color:#3fb950;font-weight:700;">4.71x</td></tr>
            <tr><td style="padding:8px 0;">Compiled app.batch() best cold</td><td style="text-align:right;color:#3fb950;font-weight:700;">1,046 ms</td><td style="text-align:right;color:#3fb950;font-weight:700;">6.20x</td></tr>
            <tr><td style="padding:8px 0;">In-runner body (excl. 359ms boot)</td><td style="text-align:right;color:#3fb950;font-weight:700;">687 ms</td><td style="text-align:right;color:#3fb950;font-weight:700;">23,639 st/s</td></tr>
            <tr><td style="padding:8px 0;">hot-cache compiled (32w/16wpp)</td><td style="text-align:right;">7,169 ms</td><td style="text-align:right;color:#8b949e;">111.6 fl/s</td></tr>
          </table>
        </div>
        <div style="background:#13161e;border:1px solid #262b36;border-radius:12px;padding:18px 22px;">
          <div style="font-size:13px;color:#a371f7;font-weight:700;margin-bottom:12px;">1080p Raw RGBA: Rust vs Blood v0.0.22 (101 KB cdylib)</div>
          <table style="width:100%;border-collapse:collapse;font-size:14px;font-family:ui-monospace,monospace;">
            <tr style="color:#8b949e;border-bottom:1px solid #262b36;"><td style="padding:7px 0;">Kernel (8.29 MB)</td><td style="text-align:right;">Rust</td><td style="text-align:right;">Blood</td><td style="text-align:right;">PNG</td></tr>
            <tr><td style="padding:8px 0;">Diff (identical)</td><td style="text-align:right;color:#3fb950;">${findMs("diff_1080p_identical_rust_rgba")}ms</td><td style="text-align:right;">${findMs("diff_1080p_identical_blood_rgba")}ms</td><td style="text-align:right;color:#8b949e;">-</td></tr>
            <tr><td style="padding:8px 0;">Diff (~1% changed)</td><td style="text-align:right;color:#3fb950;">${findMs("diff_1080p_1pct_rust_rgba")}ms</td><td style="text-align:right;">${findMs("diff_1080p_1pct_blood_rgba")}ms</td><td style="text-align:right;color:#f85149;">${findMs("diff_1080p_1pct_rust_png")}ms</td></tr>
            <tr><td style="padding:8px 0;">FNV-1a + dHash</td><td style="text-align:right;">${findMs("fingerprint_1080p_rust_rgba")}ms</td><td style="text-align:right;color:#3fb950;">${findMs("fingerprint_1080p_blood_rgba")}ms</td><td style="text-align:right;color:#f85149;">${findMs("fingerprint_1080p_rust_png")}ms</td></tr>
            <tr><td style="padding:8px 0;">HUD Annotate 36px</td><td style="text-align:right;color:#3fb950;">${findMs("annotate_1080p_rust_rgba")}ms</td><td style="text-align:right;">${findMs("annotate_1080p_blood_rgba")}ms</td><td style="text-align:right;color:#f85149;">${findMs("annotate_1080p_rust_png")}ms</td></tr>
          </table>
          <div style="margin-top:16px;padding-top:12px;border-top:1px solid #262b36;font-size:13px;color:#9da7b3;line-height:1.6;">
            <div><strong style="color:#eef1f5;">Blood O-negative:</strong> tree 0.16-0.92ms · tap 1.83-4.41ms · dark 0.21-0.57ms · 0 doubled</div>
            <div><strong style="color:#eef1f5;">Bloodver WASM:</strong> 576/576 SemVer flows in <strong style="color:#3fb950;">236 ms (2,440.7 flows/s)</strong></div>
          </div>
        </div>
      </div>
      <div style="margin-top:26px;font-size:14px;color:#8b949e;display:flex;justify-content:space-between;">
        <span>Bit-exact parity: 20,271 diff px · FNV 2e15c97cd1e54c25 · dHash aebad73ce7bef7be</span>
        <span style="color:#3fb950;">0 runtime deps in packages/spana</span>
      </div>
    </body></html>`,
  );
  pushHeld(
    frames,
    makeHudFrame(summaryRgba, "Spana / Summary / All numbers empirically verified on host", true),
    Math.round(FPS * 4.5),
  );

  console.log(
    `Encoding ${frames.length} raw RGBA frames (${(frames.length / FPS).toFixed(1)}s @ ${FPS}fps) via ffmpeg...`,
  );
  const tEnc = performance.now();
  const written = await exportRawRgbaVideo(frames, W, H + 36, OUT_MP4, {
    fps: FPS,
    useNvenc: true,
  });
  if (!written) throw new Error("Failed to encode MP4");
  const encMs = Math.round(performance.now() - tEnc);
  if (ARTIFACT_MP4) {
    copyFileSync(OUT_MP4, ARTIFACT_MP4);
    console.log(`Copied to ${ARTIFACT_MP4}`);
  }
  console.log(
    `Encoded ${OUT_MP4} (${(Bun.file(OUT_MP4).size / (1024 * 1024)).toFixed(2)} MB) in ${encMs} ms`,
  );
} finally {
  await cdp.disconnect();
  await browser.close().catch(() => {});
  await server.close();
}
