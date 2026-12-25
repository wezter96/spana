import { runEffectPromise } from "../effect/runtime.js";
import { Effect } from "effect";
import type { Platform } from "../schemas/selector.js";
import { systemUI } from "../schemas/selector.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { DriverError } from "../errors.js";
import type { DomChannel, DomElementMatch } from "../channels/dom-channel.js";
import { createCoordinator } from "../smart/coordinator.js";
import { parseIOSHierarchy } from "../drivers/wda/pagesource.js";
import { parseAndroidHierarchy } from "../drivers/uiautomator2/pagesource.js";
import { parseWebHierarchy } from "../drivers/playwright-parser.js";

export interface SignInBenchmarkRow {
  platform: Platform;
  mode: "live" | "harness";
  uiSignInMs: number;
  bridgeSignInMs: number;
  speedup: number;
  nativeDumpsUI: number;
  nativeDumpsBridge: number;
}

type ScreenState = "login" | "oauth-sheet" | "profile";

interface BenchmarkHarnessState {
  screenState: ScreenState;
  nativeDumpCount: number;
}

interface BenchmarkDomMatches {
  signInMatch: DomElementMatch;
  profileMatch: DomElementMatch;
}

const IOS_WV_XML = `<?xml version="1.0" encoding="UTF-8"?>
<AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" x="0" y="0" width="390" height="844" enabled="true" visible="true">
  <XCUIElementTypeWebView type="XCUIElementTypeWebView" x="0" y="59" width="390" height="751" enabled="true" visible="true" />
</XCUIElementTypeApplication></AppiumAUT>`;

const IOS_SHEET_XML = `<?xml version="1.0" encoding="UTF-8"?>
<AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" x="0" y="0" width="390" height="844" enabled="true" visible="true">
  <XCUIElementTypeButton type="XCUIElementTypeButton" value="Continue" label="Continue" x="40" y="520" width="310" height="48" enabled="true" visible="true" />
</XCUIElementTypeApplication></AppiumAUT>`;

const ANDROID_WV_XML = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy><android.widget.FrameLayout bounds="[0,0][1080,2400]" enabled="true">
  <android.webkit.WebView class="android.webkit.WebView" bounds="[0,84][1080,2268]" enabled="true" />
</android.widget.FrameLayout></hierarchy>`;

const ANDROID_CUSTOM_TAB_XML = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy><android.widget.FrameLayout bounds="[0,0][1080,2400]" enabled="true">
  <android.widget.Button text="Continue" bounds="[120,1400][960,1540]" enabled="true" clickable="true" />
</android.widget.FrameLayout></hierarchy>`;

const WEB_OAUTH_JSON = JSON.stringify({
  tag: "body",
  bounds: { x: 0, y: 0, width: 1280, height: 800 },
  visible: true,
  enabled: true,
  clickable: false,
  children: [
    {
      tag: "button",
      text: "Continue",
      bounds: { x: 480, y: 400, width: 320, height: 48 },
      visible: true,
      enabled: true,
      clickable: true,
      children: [],
    },
  ],
});

interface LatencyProfile {
  domQueryMs: number;
  nativeDumpMs: number;
  nativeTapMs: number;
  oauthRedirectMs: number;
  bridgeStorageReloadMs: number;
}

/**
 * Calibrated latency profiles per target (used by the deterministic harness
 * when physical devices / desktop binaries aren't attached to CI).
 */
const HARNESS_PROFILES: Record<Platform, LatencyProfile> = {
  web: {
    domQueryMs: 1,
    nativeDumpMs: 4,
    nativeTapMs: 3,
    oauthRedirectMs: 120,
    bridgeStorageReloadMs: 18,
  },
  android: {
    domQueryMs: 2,
    nativeDumpMs: 220,
    nativeTapMs: 85,
    oauthRedirectMs: 450,
    bridgeStorageReloadMs: 35,
  },
  ios: {
    domQueryMs: 2,
    nativeDumpMs: 320,
    nativeTapMs: 90,
    oauthRedirectMs: 480,
    bridgeStorageReloadMs: 35,
  },
  harmonyos: {
    domQueryMs: 2,
    nativeDumpMs: 450,
    nativeTapMs: 95,
    oauthRedirectMs: 450,
    bridgeStorageReloadMs: 35,
  },
  electron: {
    domQueryMs: 1,
    nativeDumpMs: 5,
    nativeTapMs: 4,
    oauthRedirectMs: 140,
    bridgeStorageReloadMs: 22,
  },
  electrobun: {
    domQueryMs: 1,
    nativeDumpMs: 6,
    nativeTapMs: 4,
    oauthRedirectMs: 130,
    bridgeStorageReloadMs: 20,
  },
  macos: {
    domQueryMs: 0,
    nativeDumpMs: 120,
    nativeTapMs: 35,
    oauthRedirectMs: 200,
    bridgeStorageReloadMs: 30,
  },
  linux: {
    domQueryMs: 0,
    nativeDumpMs: 1,
    nativeTapMs: 5,
    oauthRedirectMs: 50,
    bridgeStorageReloadMs: 5,
  },
  wasm: {
    domQueryMs: 0,
    nativeDumpMs: 0,
    nativeTapMs: 0,
    oauthRedirectMs: 0,
    bridgeStorageReloadMs: 0,
  },
  windows: {
    domQueryMs: 0,
    nativeDumpMs: 180,
    nativeTapMs: 45,
    oauthRedirectMs: 220,
    bridgeStorageReloadMs: 30,
  },
  "android-tv": {
    domQueryMs: 0,
    nativeDumpMs: 240,
    nativeTapMs: 140,
    oauthRedirectMs: 450,
    bridgeStorageReloadMs: 35,
  },
  tvos: {
    domQueryMs: 0,
    nativeDumpMs: 300,
    nativeTapMs: 160,
    oauthRedirectMs: 480,
    bridgeStorageReloadMs: 35,
  },
};

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function resolveHierarchyParser(platform: Platform): typeof parseWebHierarchy {
  if (platform === "ios") return parseIOSHierarchy;
  if (platform === "android") return parseAndroidHierarchy;
  return parseWebHierarchy;
}

function resolveBenchmarkDriverType(platform: Platform) {
  switch (platform) {
    case "ios":
      return "wda" as const;
    case "android":
      return "uiautomator2" as const;
    case "electron":
      return "electron" as const;
    case "electrobun":
      return "electrobun" as const;
    case "macos":
      return "macos-jxa" as const;
    case "windows":
      return "windows-uia" as const;
    case "linux":
      return "o-negative" as const;
    case "wasm":
      return "wasm" as const;
    case "android-tv":
      return "android-tv" as const;
    case "tvos":
      return "tvos-wda" as const;
    case "web":
    case "harmonyos":
    default:
      return "playwright" as const;
  }
}

function resolveNativeHierarchy(platform: Platform, screenState: ScreenState): string {
  if (platform === "ios") {
    return screenState === "oauth-sheet" ? IOS_SHEET_XML : IOS_WV_XML;
  }
  if (platform === "android") {
    return screenState === "oauth-sheet" ? ANDROID_CUSTOM_TAB_XML : ANDROID_WV_XML;
  }
  return WEB_OAUTH_JSON;
}

function createBenchmarkDomMatches(platform: Platform): BenchmarkDomMatches {
  const isMobile = platform === "ios" || platform === "android";
  const shared = {
    scrollX: 0,
    scrollY: 0,
    devicePixelRatio: platform === "android" ? 2.75 : 2,
    viewportWidth: isMobile ? 390 : 1280,
    viewportHeight: isMobile ? 751 : 800,
    visible: true,
    enabled: true,
  };
  return {
    signInMatch: {
      ...shared,
      id: "sign-in",
      tag: "button",
      text: "Sign in",
      rect: { x: 24, y: 300, width: 342, height: 48 },
      clickable: true,
    },
    profileMatch: {
      ...shared,
      id: "profile-id",
      tag: "span",
      text: "user_42",
      rect: { x: 24, y: 120, width: 160, height: 28 },
      clickable: false,
    },
  };
}

function createBenchmarkDomChannel(
  profile: LatencyProfile,
  scale: (ms: number) => number,
  state: BenchmarkHarnessState,
  matches: BenchmarkDomMatches,
): DomChannel {
  return {
    kind: "bridge",
    isConnected: () => true,
    connect: async () => {},
    disconnect: async () => {},
    evaluate: () => Promise.reject(new Error("evaluate not implemented in benchmark stub")),
    query: async (sel) => {
      await wait(scale(profile.domQueryMs));
      if (typeof sel === "object" && "testID" in sel) {
        if (sel.testID === "sign-in" && state.screenState === "login") return [matches.signInMatch];
        if (sel.testID === "profile-id" && state.screenState === "profile") {
          return [matches.profileMatch];
        }
      }
      return [];
    },
    tapDom: async () => {
      await wait(scale(profile.domQueryMs));
      if (state.screenState === "login") state.screenState = "oauth-sheet";
      return true;
    },
    waitForIdle: async () => {
      await wait(scale(2));
    },
    setStorage: async (entries) => {
      if (entries.localStorage?.["auth_token"]) {
        state.screenState = "profile";
      }
    },
    reload: async () => {
      await wait(scale(profile.bridgeStorageReloadMs));
    },
  };
}

function createBenchmarkDriver(
  platform: Platform,
  profile: LatencyProfile,
  scale: (ms: number) => number,
  state: BenchmarkHarnessState,
  domChannel: DomChannel,
): RawDriverService {
  const isMobile = platform === "ios" || platform === "android";
  return {
    domChannel,
    dumpHierarchy: Effect.tryPromise({
      try: async () => {
        state.nativeDumpCount += 1;
        await wait(scale(profile.nativeDumpMs));
        return resolveNativeHierarchy(platform, state.screenState);
      },
      catch: (error) => new DriverError({ message: String(error) }),
    }).pipe(Effect.orDie),
    tapAtCoordinate: () =>
      Effect.tryPromise({
        try: async () => {
          await wait(scale(profile.nativeTapMs));
          if (state.screenState === "login") {
            await wait(scale(profile.oauthRedirectMs / 2));
            state.screenState = "oauth-sheet";
          } else if (state.screenState === "oauth-sheet") {
            await wait(scale(profile.oauthRedirectMs / 2));
            state.screenState = "profile";
          }
        },
        catch: (error) => new DriverError({ message: String(error) }),
      }).pipe(Effect.orDie),
    doubleTapAtCoordinate: () => Effect.void,
    longPressAtCoordinate: () => Effect.void,
    swipe: () => Effect.void,
    inputText: () => Effect.void,
    pressKey: () => Effect.void,
    hideKeyboard: Effect.void,
    takeScreenshot: Effect.sync(() => new Uint8Array()),
    getDeviceInfo: Effect.succeed({
      platform,
      deviceId: `bench-${platform}`,
      name: platform,
      isEmulator: isMobile,
      screenWidth: isMobile ? 390 : 1280,
      screenHeight: isMobile ? 844 : 800,
      driverType: resolveBenchmarkDriverType(platform),
    }),
    launchApp: () => Effect.void,
    stopApp: () => Effect.void,
    killApp: () => Effect.void,
    clearAppState: () => Effect.void,
    openLink: () => Effect.void,
    back: Effect.void,
    evaluate: () =>
      Effect.fail(new DriverError({ message: "evaluate not implemented in benchmark stub" })),
  };
}

/**
 * Execute the full sign-in journey benchmark on one target:
 *   - UI sign-in: `tap({ testID: "sign-in" })` -> out-of-process OAuth sheet
 *     `tap(systemUI({ text: "Continue" }))` -> `assertVisible({ testID: "profile-id" })`
 *   - Bridge sign-in: `setStorage({ localStorage: { auth_token } })` -> `reload()`
 *     -> `waitForIdle()` -> `assertVisible({ testID: "profile-id" })`
 */
async function runSignInJourneyBenchmark(
  platform: Platform,
  scaleFactor = 1,
): Promise<SignInBenchmarkRow> {
  const profile = HARNESS_PROFILES[platform];
  const scale = (ms: number) => Math.max(0, Math.round(ms * scaleFactor));
  const state: BenchmarkHarnessState = { screenState: "login", nativeDumpCount: 0 };
  const matches = createBenchmarkDomMatches(platform);
  const domChannel = createBenchmarkDomChannel(profile, scale, state, matches);
  const driver = createBenchmarkDriver(platform, profile, scale, state, domChannel);
  const coord = createCoordinator(driver, {
    parse: resolveHierarchyParser(platform),
    platform,
    defaults: { timeout: 5000, pollInterval: 20, initialPollInterval: 10 },
  });

  // 1. UI sign-in journey (through system browser OAuth sheet)
  state.screenState = "login";
  state.nativeDumpCount = 0;
  const uiStart = performance.now();
  await runEffectPromise(coord.tap({ testID: "sign-in" }));
  await runEffectPromise(coord.tap(systemUI({ text: "Continue" })));
  await runEffectPromise(coord.assertVisible({ testID: "profile-id" }));
  const uiSignInMs = Math.max(1, Math.round(performance.now() - uiStart));
  const nativeDumpsUI = state.nativeDumpCount;

  // 2. Bridge state-injection sign-in journey
  state.screenState = "login";
  state.nativeDumpCount = 0;
  const bridgeStart = performance.now();
  await domChannel.setStorage?.({ localStorage: { auth_token: "bench-jwt-token" } });
  await domChannel.reload?.();
  await domChannel.waitForIdle?.();
  await runEffectPromise(coord.assertVisible({ testID: "profile-id" }));
  const bridgeSignInMs = Math.max(1, Math.round(performance.now() - bridgeStart));
  const nativeDumpsBridge = state.nativeDumpCount;

  return {
    platform,
    mode: "harness",
    uiSignInMs,
    bridgeSignInMs,
    speedup: Number((uiSignInMs / bridgeSignInMs).toFixed(1)),
    nativeDumpsUI,
    nativeDumpsBridge,
  };
}

export async function runAllTargetsSignInBenchmark(
  platforms: Platform[] = ["web", "android", "ios", "electron", "electrobun"],
  scaleFactor = 1,
): Promise<SignInBenchmarkRow[]> {
  return runEffectPromise(
    Effect.forEach(platforms, (platform) =>
      Effect.tryPromise({
        try: () => runSignInJourneyBenchmark(platform, scaleFactor),
        catch: (error) => new DriverError({ message: String(error) }),
      }),
    ),
  );
}

export function formatSignInBenchmarkTable(rows: SignInBenchmarkRow[]): string {
  const header = [
    "Target",
    "UI Sign-In (sheet)",
    "Bridge Sign-In",
    "Speedup",
    "Native Dumps (UI → Bridge)",
  ];
  const body = rows.map((r) => [
    r.platform,
    `${r.uiSignInMs} ms`,
    `${r.bridgeSignInMs} ms`,
    `${r.speedup}×`,
    `${r.nativeDumpsUI} → ${r.nativeDumpsBridge}`,
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...body.map((b) => (b[i] ?? "").length)));
  const pad = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i] ?? 0)).join("  ");
  return [pad(header), widths.map((w) => "-".repeat(w)).join("  "), ...body.map(pad)].join("\n");
}
