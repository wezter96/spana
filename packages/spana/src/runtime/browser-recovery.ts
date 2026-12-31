import { Effect } from "effect";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { DriverError, formatError } from "../errors.js";

export interface RecoverableBrowser {
  driver: RawDriverService;
  /** Close what `relaunch` started (the old browser is gone; this frees its process and profile). */
  close?: () => Promise<void>;
}

function connectionLost(driver: RawDriverService): boolean {
  const channel: unknown = driver.domChannel;
  if (
    typeof channel === "object" &&
    channel !== null &&
    "isConnectionLost" in channel &&
    typeof channel.isConnectionLost === "function"
  ) {
    return Boolean(channel.isConnectionLost());
  }
  return false;
}

/**
 * A driver that starts a new browser for the next flow once the current one's CDP connection
 * is lost (the browser exited, crashed, was killed, or froze). The flow that saw the loss
 * fails fast with "Browser connection lost"; without this every later flow on the worker
 * failed the same way. The swap happens in `beginFlow`, between flows.
 */
export function withBrowserRecovery(
  initial: RawDriverService,
  relaunch: () => Promise<RecoverableBrowser>,
): { driver: RawDriverService; close: () => Promise<void>; relaunches: () => number } {
  let current: RecoverableBrowser = { driver: initial };
  let count = 0;
  let relaunching: Promise<void> | undefined;

  const startRelaunch = async (): Promise<void> => {
    const previous = current;
    console.warn(
      "spana: the browser connection was lost; starting a new browser for the next flow.",
    );
    current = await relaunch();
    count++;
    await previous.close?.().catch(() => {});
  };

  const ensureLive = async (): Promise<void> => {
    if (!connectionLost(current.driver)) return;
    relaunching ??= startRelaunch().finally(() => {
      relaunching = undefined;
    });
    await relaunching;
  };

  const beginFlow = (flowName: string) =>
    Effect.tryPromise({
      try: ensureLive,
      catch: (e) =>
        new DriverError({
          message: `Browser connection lost and a new browser could not be started: ${formatError(e)}`,
        }),
    }).pipe(
      Effect.flatMap(() =>
        current.driver.beginFlow ? current.driver.beginFlow(flowName) : Effect.void,
      ),
    );

  const driver = new Proxy(initial, {
    get(_target, prop) {
      if (prop === "beginFlow") return beginFlow;
      return Reflect.get(current.driver, prop);
    },
    has(_target, prop) {
      return prop === "beginFlow" || prop in current.driver;
    },
    ownKeys() {
      const keys = Reflect.ownKeys(current.driver);
      return keys.includes("beginFlow") ? keys : [...keys, "beginFlow"];
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (prop === "beginFlow") {
        return { configurable: true, enumerable: true, writable: false, value: beginFlow };
      }
      const desc = Reflect.getOwnPropertyDescriptor(current.driver, prop);
      return desc ? { ...desc, configurable: true } : undefined;
    },
  });

  return {
    driver,
    close: async () => {
      await relaunching?.catch(() => {});
      await current.close?.().catch(() => {});
    },
    relaunches: () => count,
  };
}
