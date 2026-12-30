import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { createComputerUseClient, parseAppWindows, type ComputerUseClient } from "./background.js";
import { rejectionOf } from "../../testing/rejection-of.js";
import { createMacOSDriver } from "./driver.js";

const WINDOWS = [
  '<app-content trust="untrusted">',
  "w1 Notes Helper: “All” (900×900 at 0,0)",
  "w2 Notes: “Second (2)” (300×200 at 500,100)",
  "w3 Notes: “All” (720×592 at -100,-50, on another desktop)",
  "w4 Notes: “Away” (900×900 at 0,0, minimized)",
  "</app-content>",
].join("\n");

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A stand-in for `computer-use` that answers each line with the given shell lines. */
function fakeProgram(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), "spana-computer-use-"));
  dirs.push(dir);
  const file = join(dir, "computer-use");
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

async function backgroundDriver() {
  const steps: unknown[] = [];
  const commands: Array<{ file: string; args: string[] }> = [];
  let isClosed = false;
  let list = WINDOWS;
  const computerUse: ComputerUseClient = {
    call: async (tool, given) => {
      if (tool === "windows") return list;
      steps.push(given);
      return "1. done";
    },
    close: () => {
      isClosed = true;
    },
  };
  const driver = await Effect.runPromise(
    createMacOSDriver({
      appName: "Notes",
      engine: "background",
      computerUse,
      runner: async (file, args) => {
        commands.push({ file, args });
        return "";
      },
      readFile: () => new Uint8Array([1]),
    }),
  );
  const openWindow = (line: string) => {
    list = `${line}\n${list}`;
  };
  return { driver, steps, commands, openWindow, isClosed: () => isClosed };
}

describe("macOS background engine", () => {
  test("finds only windows of exactly the app", () => {
    expect(parseAppWindows(WINDOWS, "Notes")).toEqual([
      { id: "w2", x: 500, y: 100, width: 300, height: 200 },
      { id: "w3", x: -100, y: -50, width: 720, height: 592 },
    ]);
  });

  test("sends taps, drags and keys to the window under the point, never to osascript", async () => {
    const { driver, steps, commands, isClosed } = await backgroundDriver();
    expect((await Effect.runPromise(driver.getDeviceInfo)).driverType).toBe("macos-background");
    await Effect.runPromise(driver.launchApp("Notes"));
    await Effect.runPromise(driver.tapAtCoordinate(10, 20));
    await Effect.runPromise(driver.inputText("hej"));
    await Effect.runPromise(driver.pressKey("delete"));
    await Effect.runPromise(driver.pressKey("shift+Delete"));
    await Effect.runPromise(driver.pressKey(" "));
    await Effect.runPromise(driver.doubleTapAtCoordinate(510, 120));
    await Effect.runPromise(driver.swipe(510, 120, 510, 60, 200));
    await Effect.runPromise(driver.takeScreenshot);
    await Effect.runPromise(driver.killApp(""));

    expect(steps).toEqual([
      { window: "w3", steps: [{ do: "click", at: [110, 70] }] },
      { window: "w3", steps: [{ do: "type", text: "hej" }] },
      { window: "w3", steps: [{ do: "press", key: "Backspace" }] },
      { window: "w3", steps: [{ do: "press", key: "shift+Backspace" }] },
      { window: "w3", steps: [{ do: "press", key: "Space" }] },
      { window: "w2", steps: [{ do: "double_click", at: [10, 20] }] },
      { window: "w2", steps: [{ do: "drag", at: [10, 20], to: { at: [10, -40] } }] },
    ]);
    expect(commands.map((one) => one.file)).toEqual(["open", "screencapture"]);
    expect(commands[0]?.args[0]).toBe("-g");
    expect(commands[1]?.args).toContain("2");
    expect(isClosed()).toBe(true);
  });

  test("rejects non-finite gesture coordinates before window dispatch", async () => {
    const { driver, steps } = await backgroundDriver();

    expect(await rejectionOf(Effect.runPromise(driver.tapAtCoordinate(Number.NaN, 20)))).toContain(
      "finite",
    );
    expect(
      await rejectionOf(Effect.runPromise(driver.doubleTapAtCoordinate(10, Infinity))),
    ).toContain("finite");
    expect(
      await rejectionOf(Effect.runPromise(driver.longPressAtCoordinate(10, 20, Number.NaN))),
    ).toContain("finite");
    expect(
      await rejectionOf(Effect.runPromise(driver.swipe(10, 20, 30, Number.NaN, 100))),
    ).toContain("finite");
    expect(steps).toEqual([]);
  });

  test("types into, and pictures, the window a tap opened", async () => {
    const { driver, steps, openWindow } = await backgroundDriver();
    await Effect.runPromise(driver.tapAtCoordinate(10, 20));
    openWindow("w9 Notes: “New” (200×100 at 40,30)");
    await Effect.runPromise(driver.inputText("a"));
    await Effect.runPromise(driver.pressKey("Enter"));
    expect(steps.slice(1)).toEqual([
      { window: "w9", steps: [{ do: "type", text: "a" }] },
      { window: "w9", steps: [{ do: "press", key: "Enter" }] },
    ]);
    // Elements are placed on the screen, the picture starts at the window's corner.
    const metrics = driver.captureMetrics && (await Effect.runPromise(driver.captureMetrics));
    expect(metrics).toEqual({ x: -40, y: -30, width: 200 });
  });

  test("fails outside the app's windows, on a long press and without an app name", async () => {
    const { driver, steps } = await backgroundDriver();
    const tap = Effect.runPromise(driver.tapAtCoordinate(5000, 5000));
    expect(await rejectionOf(tap)).toContain("no window at 5000,5000");
    const press = Effect.runPromise(driver.longPressAtCoordinate(10, 20, 500));
    expect(await rejectionOf(press)).toContain("no long press");
    expect(steps).toEqual([]);
    const nameless = Effect.runPromise(createMacOSDriver({ engine: "background" }));
    expect(await rejectionOf(nameless)).toContain("appName");
  });

  test("a step that was not done, a refusal and a lost program are errors", async () => {
    const answer = (reply: unknown) =>
      createComputerUseClient(
        fakeProgram(`while read -r line; do printf '%s\\n' '${JSON.stringify(reply)}'; done`),
      );
    const done = answer({ text: "1. clicked", refused: false });
    expect(await done.call("act", {})).toBe("1. clicked");
    expect(await done.call("act", {})).toBe("1. clicked");
    done.close();

    const missed = answer({ text: "1. not done: Nothing is there.\nmore", refused: false });
    expect(await rejectionOf(missed.call("act", {}))).toContain("Nothing is there.");
    missed.close();

    const refused = answer({ text: "There is no window w9.", refused: true });
    expect(await rejectionOf(refused.call("act", {}))).toContain("no window w9");
    refused.close();

    // An app's own text may hold a line separator, which is not the end of a reply.
    const separated = answer({ text: "1. clicked\n\u2028Notes", refused: false });
    expect(await separated.call("act", {})).toContain("\u2028Notes");
    separated.close();

    const garbled = createComputerUseClient(fakeProgram("while read -r line; do echo oops; done"));
    expect(await rejectionOf(garbled.call("act", {}))).toContain("unknown reply: oops");
    garbled.close();

    const dying = createComputerUseClient(fakeProgram("read -r line; exit 3"));
    expect(await rejectionOf(dying.call("act", {}))).toContain("stopped with code 3");
    const absent = createComputerUseClient("/no/such/computer-use");
    expect(await rejectionOf(absent.call("act", {}))).toContain("Install it from");
  });
});
