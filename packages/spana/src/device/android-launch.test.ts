import { beforeEach, describe, expect, test } from "bun:test";
import {
  adbRestartActivity,
  clearAndroidLauncherActivityCache,
  parseAndroidLauncherActivity,
} from "./android.js";

const SAMPLE_DUMPSYS = `
Activity Resolver Table:
  Non-Data Actions:
      android.intent.action.MAIN:
        85ddf37 dev.apksim.composeapp/.MainActivity filter 584fca4
          Action: "android.intent.action.MAIN"
          Category: "android.intent.category.LAUNCHER"
        16d39e1 dev.apksim.composeapp/androidx.fragment.app.testing.EmptyFragmentActivity filter 82a6306
          Action: "android.intent.action.MAIN"
      android.intent.action.VIEW_PERMISSION_USAGE:
        1908c40 dev.apksim.composeapp/.HealthActivity filter d041cbe
          Action: "android.intent.action.VIEW_PERMISSION_USAGE"
`;

describe("parseAndroidLauncherActivity", () => {
  test("extracts the MAIN + LAUNCHER component and ignores non-launcher MAIN activities", () => {
    expect(parseAndroidLauncherActivity(SAMPLE_DUMPSYS, "dev.apksim.composeapp")).toBe(
      "dev.apksim.composeapp/.MainActivity",
    );
  });

  test("returns null when no LAUNCHER category is declared", () => {
    const noLauncher = SAMPLE_DUMPSYS.replace('Category: "android.intent.category.LAUNCHER"', "");
    expect(parseAndroidLauncherActivity(noLauncher, "dev.apksim.composeapp")).toBeNull();
  });

  test("matches launcher activity listed second under MAIN", () => {
    const reordered = `
      android.intent.action.MAIN:
        1111111 com.example.app/.HelperActivity filter 2222222
          Action: "android.intent.action.MAIN"
        3333333 com.example.app/com.example.app.LaunchActivity filter 4444444
          Action: "android.intent.action.MAIN"
          Category: "android.intent.category.LAUNCHER"
    `;
    expect(parseAndroidLauncherActivity(reordered, "com.example.app")).toBe(
      "com.example.app/com.example.app.LaunchActivity",
    );
  });
});

describe("adbRestartActivity", () => {
  beforeEach(() => {
    clearAndroidLauncherActivityCache();
  });

  test("uses single-call am start -S for cold restarts without monkey", () => {
    const calls: string[][] = [];
    adbRestartActivity(
      "emulator-5554",
      "dev.apksim.composeapp",
      { coldRestart: true, launchArguments: { env: "ci", count: 2, fast: true } },
      {
        adbPath: () => "adb",
        command: (_file, args) => {
          calls.push(args);
          return args.includes("dumpsys") ? SAMPLE_DUMPSYS : "";
        },
      },
    );

    expect(calls).toEqual([
      ["-s", "emulator-5554", "shell", "dumpsys", "package", "dev.apksim.composeapp"],
      [
        "-s",
        "emulator-5554",
        "shell",
        "am",
        "start",
        "-S",
        "-n",
        "dev.apksim.composeapp/.MainActivity",
        "--es",
        "env",
        "ci",
        "--ei",
        "count",
        "2",
        "--ez",
        "fast",
        "true",
      ],
    ]);
  });

  test("uses fast in-process --activity-clear-task for subsequent flows", () => {
    const calls: string[][] = [];
    adbRestartActivity(
      "emulator-5554",
      "dev.apksim.composeapp",
      { coldRestart: false },
      {
        adbPath: () => "adb",
        command: (_file, args) => {
          calls.push(args);
          return args.includes("dumpsys") ? SAMPLE_DUMPSYS : "";
        },
      },
    );

    expect(calls[1]).toEqual([
      "-s",
      "emulator-5554",
      "shell",
      "am",
      "start",
      "-W",
      "--activity-clear-task",
      "-n",
      "dev.apksim.composeapp/.MainActivity",
    ]);
  });

  test("falls back to cold am start -S if --activity-clear-task fails", () => {
    const calls: string[][] = [];
    adbRestartActivity(
      "emulator-5554",
      "dev.apksim.composeapp",
      { coldRestart: false },
      {
        adbPath: () => "adb",
        command: (_file, args) => {
          calls.push(args);
          if (args.includes("dumpsys")) return SAMPLE_DUMPSYS;
          if (args.includes("--activity-clear-task")) throw new Error("rejected");
          return "";
        },
      },
    );

    expect(calls).toHaveLength(3);
    expect(calls[2]).toEqual([
      "-s",
      "emulator-5554",
      "shell",
      "am",
      "start",
      "-S",
      "-n",
      "dev.apksim.composeapp/.MainActivity",
    ]);
  });
});
