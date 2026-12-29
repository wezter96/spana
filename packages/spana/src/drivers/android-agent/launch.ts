import { setTimeout as delay } from "node:timers/promises";
import {
  adbClearApp,
  adbForceStop,
  adbForegroundPackage,
  adbLaunchApp,
  adbOpenLink,
  adbRestartActivity,
  type AdbCommandDeps,
} from "../../device/android.js";
import type { Element } from "../../schemas/element.js";
import { centerOf, flattenElements } from "../../smart/element-matcher.js";
import type { LaunchOptions } from "../raw-driver.js";

export interface LaunchUI {
  hierarchy: () => Promise<Element>;
  tap: (x: number, y: number) => Promise<void>;
}

interface Launch extends LaunchUI {
  start: (retry: boolean) => Promise<void>;
  foreground: (confirm: boolean) => Promise<string>;
}

const LAUNCHER = /(?:^|\.)(?:nexuslauncher|launcher\d*|sdksetup)$/;
const PERMISSION_CONTROLLER = /^com\.(?:android|google\.android)\.permissioncontroller$/;

// Only use framework-owned controls. In particular, never accept a permission prompt
// or close System UI when an ANR offers Wait.
async function dismissLaunchBlocker(ui: LaunchUI): Promise<void> {
  const elements = flattenElements(await ui.hierarchy());
  const buttons = elements.filter(
    (el) =>
      el.attributes?.["package"] === "android" && el.visible !== false && el.enabled !== false,
  );
  const ids = ["android:id/aerr_wait", "android:id/aerr_close"];
  // The target-SDK warning has a generic OK button. Require the system warning
  // itself before using that ID, which also appears in destructive dialogs.
  if (buttons.some((el) => el.text?.includes("built for an older version of Android"))) {
    ids.push("android:id/button1");
  }
  for (const id of ids) {
    const button = buttons.find((el) => el.attributes?.["resource-id"] === id);
    if (!button || !button.clickable) continue;
    const { x, y } = centerOf(button);
    await ui.tap(x, y);
    return;
  }
}

async function waitForForeground(pkg: string, launch: Launch, cold: boolean): Promise<string> {
  const deadline = Date.now() + 10_000;
  let previous: string | undefined;
  do {
    const owner = await launch.foreground(previous === pkg);
    if (owner === pkg && (!cold || previous === pkg)) return pkg;
    // Leave runtime permission prompts available to acceptSystemAlert/dismissSystemAlert.
    if (PERMISSION_CONTROLLER.test(owner)) return pkg;
    if (LAUNCHER.test(owner) && owner === previous) return owner;
    if (owner === "android" && previous !== owner) await dismissLaunchBlocker(launch);
    previous = owner;
    await delay(LAUNCHER.test(owner) ? 500 : 150);
  } while (Date.now() < deadline);
  return previous === pkg ? "unstable" : previous || "unknown";
}

export async function launchInForeground(
  pkg: string,
  cold: boolean,
  launch: Launch,
): Promise<void> {
  await launch.start(false);
  if ((await waitForForeground(pkg, launch, cold)) === pkg) return;
  await launch.start(true);
  const owner = await waitForForeground(pkg, launch, cold);
  if (owner !== pkg)
    throw new Error(`Android did not foreground ${pkg} after two launches (focused: ${owner})`);
}

/** Both direct transports use the same intent and verify window focus independently of agent health. */
export async function launchWithAdb(
  serial: string,
  pkg: string,
  opts: LaunchOptions | undefined,
  ui: LaunchUI,
  deps?: AdbCommandDeps,
  launchState?: { coldRestart?: boolean },
): Promise<void> {
  if (opts?.clearState) adbClearApp(serial, pkg, deps);
  await launchInForeground(pkg, !!opts?.clearState, {
    ...ui,
    foreground: async () => adbForegroundPackage(serial, deps),
    start: async (retry) => {
      if (!retry && !opts?.deepLink && !opts?.clearState && launchState?.coldRestart === false) {
        adbRestartActivity(
          serial,
          pkg,
          {
            coldRestart: false,
            ...(opts?.launchArguments ? { launchArguments: opts.launchArguments } : {}),
          },
          deps,
        );
        return;
      }
      if ((!opts?.deepLink && !opts?.clearState) || (retry && opts?.clearState)) {
        adbForceStop(serial, pkg, deps);
      }
      if (opts?.deepLink) adbOpenLink(serial, opts.deepLink, pkg, deps);
      else adbLaunchApp(serial, pkg, opts?.launchArguments, deps);
    },
  });
}
