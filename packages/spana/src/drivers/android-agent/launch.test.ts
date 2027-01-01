import { describe, expect, test } from "bun:test";
import { adbAppState } from "../../device/android.js";
import { rejectionOf } from "../../testing/rejection-of.js";
import { launchWithAdb } from "./launch.js";

const pkg = "dev.spana.test";
const launcher = "com.google.android.apps.nexuslauncher/.NexusLauncherActivity";
const app = `${pkg}/.MainActivity`;

function fixture(...focus: string[]) {
  const commands: string[] = [];
  const taps: number[][] = [];
  const ui = {
    hierarchy: async () => ({
      bounds: { x: 0, y: 0, width: 1080, height: 2400 },
      children: ["aerr_close", "aerr_wait"].map((id, i) => ({
        attributes: { package: "android", "resource-id": `android:id/${id}` },
        clickable: true,
        bounds: { x: 70, y: 1178 + 126 * i, width: 940, height: 126 },
      })),
    }),
    tap: async (x: number, y: number) => {
      taps.push([x, y]);
    },
  };
  const deps = {
    adbPath: () => "adb",
    command: (_file: string, args: string[]) => {
      const command = args.slice(3).join(" ");
      commands.push(command);
      if (!command.includes("dumpsys")) return "Success";
      const current = focus.length > 1 ? focus.shift() : focus[0];
      return `mCurrentFocus=Window{1 u0 ${current}}\nmFocusedApp=ActivityRecord{2 u0 ${app}}\n`;
    },
  };
  return { ui, deps, commands, taps };
}

describe("Android foreground after clear", () => {
  test("a launcher over a stale focused activity is not foreground", () => {
    const { deps } = fixture(launcher);
    expect(adbAppState("emulator-5554", pkg, deps)).toBe("background");
  });

  test("replays the same dropped deep link once without clearing twice", async () => {
    const { deps, ui, commands, taps } = fixture(app, launcher, launcher, app);
    await launchWithAdb(
      "emulator-5554",
      pkg,
      { clearState: true, deepLink: "spana://playground" },
      ui,
      deps,
    );
    const starts = commands.filter((cmd) => cmd.includes("am start"));
    expect(starts).toHaveLength(2);
    expect(starts[0]).toContain("spana://playground");
    expect(starts[1]).toBe(starts[0]);
    expect(commands.filter((cmd) => cmd.startsWith("pm clear"))).toEqual([`pm clear ${pkg}`]);
    expect(commands).toContain(`am force-stop ${pkg}`);
    expect(taps).toEqual([]);
  });

  test("chooses Wait over Close app on a System UI ANR", async () => {
    const { deps, ui, commands, taps } = fixture(
      "Application Not Responding: com.android.systemui",
      app,
    );
    await launchWithAdb("emulator-5554", pkg, { clearState: true }, ui, deps);
    expect(taps).toEqual([[540, 1367]]);
    expect(commands.filter((cmd) => cmd.includes("am start"))).toHaveLength(1);
  });

  test("fails at launch if the launcher keeps the window, without looping or retapping", async () => {
    const { deps, ui, commands, taps } = fixture(launcher);
    const message = await rejectionOf(
      launchWithAdb(
        "emulator-5554",
        pkg,
        {
          clearState: true,
          launchArguments: { seed: "on cold start" },
        },
        ui,
        deps,
      ),
    );
    expect(message).toContain("com.google.android.apps.nexuslauncher");
    const starts = commands.filter((cmd) => cmd.includes("am start"));
    expect(starts).toHaveLength(2);
    expect(starts[0]).toContain("--es 'seed' 'on cold start'");
    expect(starts[1]).toBe(starts[0]);
    expect(taps).toEqual([]);
  });

  test("taps Wait and recovers when the window dump includes a stale LAST ANR block", async () => {
    const commands: string[] = [];
    const taps: number[][] = [];
    let dismissed = false;
    const anr =
      "  mCurrentFocus=null\n" +
      "  mFocusedApp=ActivityRecord{992d6cb u0 com.google.android.apps.nexuslauncher/.NexusLauncherActivity} t8}\n" +
      "  mCurrentFocus=Window{eeb69bf u0 Application Not Responding: com.google.android.apps.nexuslauncher}\n" +
      "  mFocusedApp=ActivityRecord{8a9ebdf u0 dev.spana.test/.MainActivity} t18}\n";
    const foreground = `  mCurrentFocus=Window{8a9ebdf u0 ${app}}\n  mFocusedApp=ActivityRecord{8a9ebdf u0 ${app}}\n`;
    const ui = {
      hierarchy: async () => ({
        bounds: { x: 0, y: 0, width: 1080, height: 2400 },
        children: [
          {
            attributes: { package: "android", "resource-id": "android:id/aerr_close" },
            clickable: true,
            bounds: { x: 70, y: 1174, width: 940, height: 126 },
          },
          {
            attributes: { package: "android", "resource-id": "android:id/aerr_wait" },
            clickable: true,
            bounds: { x: 70, y: 1300, width: 940, height: 126 },
          },
        ],
      }),
      tap: async (x: number, y: number) => {
        taps.push([x, y]);
        dismissed = true;
      },
    };
    const deps = {
      adbPath: () => "adb",
      command: (_file: string, args: string[]) => {
        const command = args.slice(3).join(" ");
        commands.push(command);
        if (!command.includes("dumpsys")) return "Success";
        return dismissed ? foreground : anr;
      },
    };
    await launchWithAdb("emulator-5554", pkg, { clearState: true }, ui, deps);
    expect(taps).toEqual([[540, 1363]]);
    expect(commands.filter((cmd) => cmd.includes("am start"))).toHaveLength(1);
  });

  test("does not mistake an unrelated system confirmation for a crash or SDK warning", async () => {
    const { deps, ui, taps } = fixture("android/.Dialog", app);
    const hierarchy = async () => ({
      attributes: { package: "android", "resource-id": "android:id/button1" },
      text: "Delete",
      clickable: true,
      bounds: { x: 0, y: 0, width: 40, height: 50 },
    });
    await launchWithAdb("emulator-5554", pkg, { clearState: true }, { ...ui, hierarchy }, deps);
    expect(taps).toEqual([]);
  });
});
