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
import { buildLocalAndroidRuntime, buildLocalIOSRuntime } from "./local-mobile.js";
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
