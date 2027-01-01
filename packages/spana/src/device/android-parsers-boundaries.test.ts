import { describe, expect, test } from "bun:test";
import {
  isAndroidTvProperties,
  hiddenApiPolicyCommand,
  adbAppState,
  adbKeyboardShown,
  adbForegroundPackage,
} from "./android.js";
import { uncheckedCast } from "../core/unchecked-generic.js";

type AdbDeps = Parameters<typeof adbAppState>[2];

function fakeAdb(responses: Record<string, string>): { deps: AdbDeps; calls: string[][] } {
  const calls: string[][] = [];
  const deps = uncheckedCast<AdbDeps>({
    command: (_file: string, args: string[]): string => {
      calls.push(args);
      const key = args.join(" ");
      for (const [pattern, output] of Object.entries(responses)) {
        if (key.includes(pattern)) return output;
      }
      return "";
    },
  });
  return { deps, calls };
}

describe("isAndroidTvProperties classification boundaries", () => {
  test("tv token matches case-insensitively among comma parts", () => {
    expect(isAndroidTvProperties("tv", "")).toBe(true);
    expect(isAndroidTvProperties("TV", "")).toBe(true);
    expect(isAndroidTvProperties("emulator, tv, wide", "")).toBe(true);
    expect(isAndroidTvProperties("emulator,tv,wide", "")).toBe(true);
  });

  test("tv substrings inside other tokens do not match", () => {
    expect(isAndroidTvProperties("atvremote", "")).toBe(false);
    expect(isAndroidTvProperties("emulator,notv", "")).toBe(false);
    expect(isAndroidTvProperties("", "")).toBe(false);
  });

  test("leanback feature matches regardless of characteristics", () => {
    expect(isAndroidTvProperties("", "feature:android.software.leanback")).toBe(true);
    expect(isAndroidTvProperties("phone", "android.software.LEANBACK")).toBe(true);
    expect(isAndroidTvProperties("", "android.hardware.touchscreen")).toBe(false);
  });
});

describe("hiddenApiPolicyCommand construction boundaries", () => {
  test("put sets every hidden api key to 1 joined by semicolons", () => {
    const cmd = hiddenApiPolicyCommand("put");
    expect(cmd).toBe(
      "settings put global hidden_api_policy 1; " +
        "settings put global hidden_api_policy_pre_p_apps 1; " +
        "settings put global hidden_api_policy_p_apps 1",
    );
  });

  test("delete clears every key", () => {
    const cmd = hiddenApiPolicyCommand("delete");
    expect(cmd).toContain("settings delete global hidden_api_policy;");
    expect(cmd).not.toContain("put");
    expect(cmd.split("; ")).toHaveLength(3);
  });
});

describe("adbAppState classification boundaries", () => {
  const pkg = "com.example.app";

  test("not_installed when neither pidof nor pm match", () => {
    const { deps } = fakeAdb({ "pidof com.example.app": "__not_installed" });
    expect(adbAppState("emu", pkg, deps)).toBe("not_installed");
  });

  test("not_running when installed but no process", () => {
    const { deps } = fakeAdb({ "pidof com.example.app": "__not_running" });
    expect(adbAppState("emu", pkg, deps)).toBe("not_running");
  });

  test("foreground when focus names the package", () => {
    const { deps } = fakeAdb({
      pidof: `mCurrentFocus=Window{1 u0 com.example.app/com.example.app.MainActivity}\n__running`,
    });
    expect(adbAppState("emu", pkg, deps)).toBe("foreground");
  });

  test("background when running but focus names another package", () => {
    const { deps } = fakeAdb({
      pidof: `mCurrentFocus=Window{1 u0 com.other.app/com.other.app.Main}\n__running`,
    });
    expect(adbAppState("emu", pkg, deps)).toBe("background");
  });

  test("ANR dialogs classify as background, not foreground", () => {
    const { deps } = fakeAdb({
      pidof: `mCurrentFocus=Window{1 u0 Application Not Responding: com.example.app}\n__running`,
    });
    expect(adbAppState("emu", pkg, deps)).toBe("background");
  });

  test("mFocusedApp is used when mCurrentFocus is absent", () => {
    const { deps } = fakeAdb({
      pidof: `mFocusedApp=ActivityRecord{1 u0 com.example.app/.MainActivity}\n__running`,
    });
    expect(adbAppState("emu", pkg, deps)).toBe("foreground");
  });

  test("shell metacharacters in package names are rejected before reaching adb", () => {
    const { deps, calls } = fakeAdb({});
    for (const evil of [
      "com.example;rm",
      "com.example$(x)",
      "com.example`id`",
      "com.example app",
    ]) {
      let threw = false;
      try {
        adbAppState("emu", evil, deps);
      } catch {
        threw = true;
      }
      expect(threw).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });
});

describe("adbForegroundPackage parsing boundaries", () => {
  test("extracts the package before the component slash", () => {
    const { deps } = fakeAdb({
      "dumpsys window": "mCurrentFocus=Window{1 u0 com.example.app/com.example.app.MainActivity}",
    });
    expect(adbForegroundPackage("emu", deps)).toBe("com.example.app");
  });

  test("returns empty when no focus lines exist", () => {
    const { deps } = fakeAdb({});
    expect(adbForegroundPackage("emu", deps)).toBe("");
  });
});

describe("adbKeyboardShown ownership boundaries", () => {
  test("false input shown state short-circuits without ownership checks", () => {
    const { deps, calls } = fakeAdb({ input_method: "mInputShown=false" });
    expect(adbKeyboardShown("emu", "com.example.app", deps)).toBe(false);
    expect(calls.filter((c) => c.join(" ").includes("dumpsys window"))).toHaveLength(0);
  });

  test("true shown state with exact input target ownership", () => {
    const { deps } = fakeAdb({
      input_method: "mInputShown=true\nmInputMethodTarget=com.example.app/com.example.app.Main",
    });
    expect(adbKeyboardShown("emu", "com.example.app", deps)).toBe(true);
  });

  test("shown keyboard owned by another package reports false", () => {
    const { deps } = fakeAdb({
      input_method: "mInputShown=true mInputMethodTarget=com.other.app/com.other.app.Main",
      "dumpsys window": "mCurrentFocus=Window{1 u0 com.other.app/com.other.app.Main}",
    });
    expect(adbKeyboardShown("emu", "com.example.app", deps)).toBe(false);
  });

  test("missing mInputShown line is a hard error, not a silent false", () => {
    const { deps } = fakeAdb({ input_method: "some unrelated dumpsys" });
    let threw = false;
    try {
      adbKeyboardShown("emu", undefined, deps);
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
  });
});
