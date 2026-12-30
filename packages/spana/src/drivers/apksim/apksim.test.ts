import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { rejectionOf } from "../../testing/rejection-of.js";
import { createApkSimDriver, parseApkSimHierarchy } from "./index.js";
import { createApkSimTcpClient } from "./driver.js";

describe("apksim driver & hierarchy parser", () => {
  test("parses Compose semantics, testTag, toggle, bounds, and Android View attributes", () => {
    const sample = JSON.stringify({
      rev: 3,
      display: { width: 822, height: 1782, density: 2 },
      windows: [
        {
          id: "w1",
          type: "window",
          class: "com.android.internal.policy.DecorView",
          bounds: [0, 0, 822, 1782],
          children: [
            {
              id: "c19",
              type: "compose",
              bounds: [630, 1414, 790, 1574],
              semantics: { testTag: "fab", role: "Button", clickable: true },
            },
            {
              id: "c69",
              type: "compose",
              bounds: [80, 264, 395, 344],
              semantics: { text: "FAB clicks: 0" },
            },
            {
              id: "c85",
              type: "compose",
              bounds: [32, 688, 131, 784],
              semantics: { role: "Checkbox", toggle: "On", clickable: true },
            },
            {
              id: "v3",
              type: "view",
              class: "android.view.ViewStub",
              resId: "android:id/action_mode_bar_stub",
              bounds: [0, 0, 0, 0],
              visibility: "gone",
            },
          ],
        },
      ],
    });

    const root = parseApkSimHierarchy(sample);
    expect(root.bounds).toEqual({ x: 0, y: 0, width: 822, height: 1782 });
    const win = root.children?.[0];
    expect(win?.children?.length).toBe(4);

    const fab = win?.children?.[0];
    expect(fab?.id).toBe("fab");
    expect(fab?.elementType).toBe("android.widget.Button");
    expect(fab?.clickable).toBe(true);
    expect(fab?.bounds).toEqual({ x: 630, y: 1414, width: 160, height: 160 });

    const label = win?.children?.[1];
    expect(label?.text).toBe("FAB clicks: 0");
    expect(label?.elementType).toBe("android.widget.TextView");

    const chip = win?.children?.[2];
    expect(chip?.checked).toBe(true);
    expect(chip?.elementType).toBe("android.widget.CheckBox");

    const gone = win?.children?.[3];
    expect(gone?.visible).toBe(false);
  });

  test("handles malformed hierarchy JSON gracefully", () => {
    const root = parseApkSimHierarchy("not-json");
    expect(root.children).toEqual([]);
  });

  test("routes tap, swipe, inputText, pressKey, and dumpHierarchy through control sender", async () => {
    const sent: string[] = [];
    const driver = await Effect.runPromise(
      createApkSimDriver("dev.apksim.composeapp", {
        sender: async (cmd) => {
          sent.push(cmd);
          if (cmd === "ui tree") {
            return JSON.stringify({
              display: { width: 822, height: 1782 },
              windows: [],
            });
          }
          return "ok";
        },
      }),
    );

    const info = await Effect.runPromise(driver.getDeviceInfo);
    expect(info.platform).toBe("android");
    expect(info.driverType).toBe("apksim");
    expect(info.screenWidth).toBe(822);

    await Effect.runPromise(driver.tapAtCoordinate(100.4, 200.6));
    await Effect.runPromise(driver.swipe(10, 500, 10, 100, 300));
    await Effect.runPromise(driver.inputText("Stockholm"));
    await Effect.runPromise(driver.pressKey("back"));
    await Effect.runPromise(driver.pressKey("enter"));

    expect(sent).toEqual([
      "ui tree",
      "tap 100 201",
      "drag 10 500 10 100 300",
      "type Stockholm",
      "back",
      "key ENTER",
    ]);
  });

  test("rejects non-finite gesture input before sending control commands", async () => {
    const sent: string[] = [];
    const driver = await Effect.runPromise(
      createApkSimDriver("dev.apksim.composeapp", {
        sender: async (cmd) => {
          sent.push(cmd);
          if (cmd === "ui tree")
            return JSON.stringify({ display: { width: 100, height: 100 }, windows: [] });
          return "ok";
        },
      }),
    );
    sent.length = 0;

    expect(await rejectionOf(Effect.runPromise(driver.tapAtCoordinate(Number.NaN, 20)))).toContain(
      "finite",
    );
    expect(
      await rejectionOf(Effect.runPromise(driver.longPressAtCoordinate(10, 20, Infinity))),
    ).toContain("finite");
    expect(await rejectionOf(Effect.runPromise(driver.swipe(0, 0, Infinity, 20, 100)))).toContain(
      "finite",
    );
    expect(sent).toEqual([]);
  });

  test("reuses one persistent TCP socket across multiple apksim commands", async () => {
    let connections = 0;
    const server = createServer((sock) => {
      connections++;
      const rl = createInterface({ input: sock });
      rl.on("line", (line) => {
        sock.write(`${JSON.stringify({ ok: true, echo: line })}\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no port");
    const client = createApkSimTcpClient(addr.port);
    try {
      for (let i = 0; i < 5; i++) {
        const reply = await client.send(`cmd-${i}`);
        expect(reply).toContain(`cmd-${i}`);
      }
      expect(connections).toBe(1);
    } finally {
      client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
