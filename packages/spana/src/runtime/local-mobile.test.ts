import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { uncheckedCast } from "../core/unchecked-generic.js";
import {
  defineDriverAdapter,
  registerDriverAdapter,
  type DriverAdapterContext,
} from "../drivers/adapter-registry.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { parseIOSHierarchy } from "../drivers/wda/pagesource.js";
import type { Element } from "../schemas/element.js";
import type { ProvConfig } from "../schemas/config.js";
import { rejectionOf } from "../testing/rejection-of.js";
import {
  buildLocalAndroidRuntime,
  buildLocalIOSRuntime,
  parseAndroidPackageList,
  type LocalAndroidRuntimeDeps,
} from "./local-mobile.js";
import type { RuntimeResult } from "./types.js";

function fakeMobileDriver(platform: "android" | "ios", driverType: "uiautomator2" | "wda") {
  return uncheckedCast<RawDriverService>({
    getDeviceInfo: Effect.succeed({
      platform,
      deviceId: `${platform}-device`,
      name: `${platform} custom device`,
      isEmulator: true,
      screenWidth: platform === "android" ? 360 : 390,
      screenHeight: platform === "android" ? 800 : 844,
      driverType,
    }),
  });
}

function requireRuntime(result: RuntimeResult | null): RuntimeResult {
  if (!result) throw new Error("expected a local mobile runtime");
  return result;
}

describe("buildLocalAndroidRuntime custom adapters", () => {
  test("creates the adapter with exact context and preserves its driver metadata, parser, and cleanup", async () => {
    const calls: string[] = [];
    const contexts: string[] = [];
    const customParse = (raw: string) => uncheckedCast<Element>(JSON.parse(raw));
    const adapter = defineDriverAdapter({
      name: "test-android-runtime-adapter",
      platforms: ["android"],
      create: async (ctx: DriverAdapterContext) => {
        contexts.push(
          [ctx.platform, ctx.engine ?? "none", ctx.appId, ctx.resolvePath("app.apk")].join(":"),
        );
        return {
          driver: fakeMobileDriver("android", "uiautomator2"),
          parseHierarchy: customParse,
          cleanup: async () => {
            calls.push("cleanup");
          },
          metadata: { customKey: "custom-value" },
        };
      },
    });
    const unregister = registerDriverAdapter(adapter);
    try {
      const config = uncheckedCast<ProvConfig>({
        apps: { android: { packageName: "com.example.app" } },
        defaults: { waitTimeout: 125 },
      });
      const result = requireRuntime(
        await buildLocalAndroidRuntime(config, null, (p) => `/cfg/${p}`),
      );

      expect(contexts).toEqual(["android:none:com.example.app:/cfg/app.apk"]);
      expect(result.runtime.metadata).toMatchObject({
        platform: "android",
        mode: "local",
        adapter: "test-android-runtime-adapter",
      });
      expect(Reflect.get(result.runtime.metadata, "customKey")).toBe("custom-value");
      expect(result.engineConfig.appId).toBe("com.example.app");
      expect(result.engineConfig.platform).toBe("android");
      expect(result.engineConfig.driverType).toBe("uiautomator2");
      expect(result.engineConfig.flowTimeout).toBe(1_250);
      expect(result.engineConfig.coordinatorConfig.parse).toBe(customParse);
      expect(result.engineConfig.coordinatorConfig.screenWidth).toBe(360);
      expect(result.engineConfig.coordinatorConfig.screenHeight).toBe(800);

      await result.runtime.cleanup();
      await result.runtime.cleanup();
      expect(calls).toEqual(["cleanup"]);
    } finally {
      unregister();
    }
  });

  test("propagates adapter creation failures without hiding the original error", async () => {
    const adapter = defineDriverAdapter({
      name: "test-android-failing-adapter",
      platforms: ["android"],
      create: async () => {
        throw new Error("adapter create failed");
      },
    });
    const unregister = registerDriverAdapter(adapter);
    try {
      const config = uncheckedCast<ProvConfig>({
        apps: { android: { packageName: "com.example.app" } },
      });
      expect(await rejectionOf(buildLocalAndroidRuntime(config, null, (p) => p))).toBe(
        "adapter create failed",
      );
    } finally {
      unregister();
    }
  });
});

describe("buildLocalIOSRuntime custom adapters", () => {
  test("creates the adapter with exact context and falls back to the iOS hierarchy parser", async () => {
    const contexts: string[] = [];
    const adapter = defineDriverAdapter({
      name: "test-ios-runtime-adapter",
      platforms: ["ios"],
      create: async (ctx: DriverAdapterContext) => {
        contexts.push([ctx.platform, ctx.engine ?? "none", ctx.appId].join(":"));
        return {
          driver: fakeMobileDriver("ios", "wda"),
          cleanup: async () => {},
          metadata: { customKey: "ios-value" },
        };
      },
    });
    const unregister = registerDriverAdapter(adapter);
    try {
      const config = uncheckedCast<ProvConfig>({
        apps: { ios: { bundleId: "se.example.app" } },
      });
      const result = requireRuntime(await buildLocalIOSRuntime(config, null, (p) => `/cfg/${p}`));

      expect(contexts).toEqual(["ios:none:se.example.app"]);
      expect(result.runtime.metadata).toMatchObject({
        platform: "ios",
        mode: "local",
        adapter: "test-ios-runtime-adapter",
      });
      expect(Reflect.get(result.runtime.metadata, "customKey")).toBe("ios-value");
      expect(result.engineConfig.driverType).toBe("wda");
      expect(result.engineConfig.coordinatorConfig.parse).toBe(parseIOSHierarchy);
      expect(result.engineConfig.coordinatorConfig.screenWidth).toBe(390);
      expect(result.engineConfig.coordinatorConfig.screenHeight).toBe(844);
    } finally {
      unregister();
    }
  });
});

describe("buildLocalAndroidRuntime device preparation", () => {
  const target = {
    platform: "android" as const,
    id: "target-serial",
    name: "Target Android",
    type: "device" as const,
    state: "device",
  };

  function preparationDeps(packagesOutput: string) {
    const shellCalls: Array<{ serial: string; command: string }> = [];
    const installCalls: Array<{ serial: string; apkPath: string }> = [];
    const animationCalls: Array<{ serial: string; enabled: boolean }> = [];
    const connectSerials: string[] = [];
    const deps: LocalAndroidRuntimeDeps = {
      ensureAndroidDevice: () => {
        throw new Error("targeted runtime must not probe adb devices");
      },
      setAndroidAnimations: (serial, enabled) => {
        animationCalls.push({ serial, enabled });
      },
      adbShell: (serial, command) => {
        shellCalls.push({ serial, command });
        return packagesOutput;
      },
      adbInstall: (serial, apkPath) => {
        installCalls.push({ serial, apkPath });
      },
      connectRuntime: (params) => {
        connectSerials.push(params.serial);
        return Promise.resolve(null);
      },
    };
    return { deps, shellCalls, installCalls, animationCalls, connectSerials };
  }

  function preparationConfig() {
    return uncheckedCast<ProvConfig>({
      apps: {
        android: {
          packageName: "com.example.app",
          appPath: "app.apk",
          disableAnimations: true,
        },
      },
    });
  }

  test("an installed package prefix does not satisfy the exact package check", async () => {
    const harness = preparationDeps("package:com.example.app.extra\n");
    await buildLocalAndroidRuntime(preparationConfig(), target, (p) => `/cfg/${p}`, harness.deps);

    expect(harness.shellCalls).toEqual([
      { serial: "target-serial", command: "pm list packages com.example.app" },
    ]);
    expect(harness.installCalls).toEqual([{ serial: "target-serial", apkPath: "/cfg/app.apk" }]);
    expect(harness.animationCalls).toEqual([{ serial: "target-serial", enabled: false }]);
    expect(harness.connectSerials).toEqual(["target-serial"]);
  });

  test("an exact installed package or raw substring output is handled distinctly", async () => {
    const exact = preparationDeps("package:com.example.app\r\n");
    await buildLocalAndroidRuntime(preparationConfig(), target, (p) => `/cfg/${p}`, exact.deps);
    expect(exact.installCalls).toEqual([]);

    const rawSubstring = preparationDeps("com.example.app\n");
    await buildLocalAndroidRuntime(
      preparationConfig(),
      target,
      (p) => `/cfg/${p}`,
      rawSubstring.deps,
    );
    expect(rawSubstring.installCalls).toEqual([
      { serial: "target-serial", apkPath: "/cfg/app.apk" },
    ]);
  });

  test("missing automatic devices stop before shell, install, animation, or connection work", async () => {
    const harness = preparationDeps("package:com.example.app\n");
    const deps: LocalAndroidRuntimeDeps = {
      ...harness.deps,
      ensureAndroidDevice: () => null,
    };
    const result = await buildLocalAndroidRuntime(
      preparationConfig(),
      null,
      (p) => `/cfg/${p}`,
      deps,
    );

    expect(result).toBeNull();
    expect(harness.shellCalls).toEqual([]);
    expect(harness.installCalls).toEqual([]);
    expect(harness.animationCalls).toEqual([]);
    expect(harness.connectSerials).toEqual([]);
  });

  test("non-Android targets fall back to the automatically selected device", async () => {
    const harness = preparationDeps("package:com.example.app\n");
    const deps: LocalAndroidRuntimeDeps = {
      ...harness.deps,
      ensureAndroidDevice: () => ({ serial: "auto-serial", state: "device", type: "emulator" }),
    };
    await buildLocalAndroidRuntime(
      preparationConfig(),
      {
        platform: "ios",
        id: "ios-device",
        name: "Not Android",
        type: "device",
        state: "available",
      },
      (p) => `/cfg/${p}`,
      deps,
    );

    expect(harness.connectSerials).toEqual(["auto-serial"]);
  });

  test("missing APK paths or package names skip package inspection and installation", async () => {
    for (const android of [
      { packageName: "com.example.app" },
      { packageName: "", appPath: "app.apk" },
    ]) {
      const harness = preparationDeps("package:com.example.app\n");
      await buildLocalAndroidRuntime(
        uncheckedCast<ProvConfig>({ apps: { android } }),
        target,
        (p) => `/cfg/${p}`,
        harness.deps,
      );

      expect(harness.shellCalls).toEqual([]);
      expect(harness.installCalls).toEqual([]);
      expect(harness.connectSerials).toEqual(["target-serial"]);
    }
  });
});

describe("parseAndroidPackageList", () => {
  test("parses only exact package records and trims CRLF output", () => {
    expect(
      parseAndroidPackageList(
        "junk package:ignored\r\npackage:com.example.one\r\npackage:com.example.two\npackage:\n",
      ),
    ).toEqual(["com.example.one", "com.example.two"]);
  });

  test("trims whitespace around package records before exact matching", () => {
    expect(
      parseAndroidPackageList("  package:com.example.one  \r\n\tpackage:com.example.two\t"),
    ).toEqual(["com.example.one", "com.example.two"]);
  });
});
