import { describe, expect, test } from "bun:test";
import { runEffectPromise } from "../effect/runtime.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { rejectionOf } from "../testing/rejection-of.js";
import {
  makeElectronDriver,
  type ElectronContextLike,
  type ElectronDriverOptions,
  type ElectronPageLike,
} from "./electron.js";

interface FulfillOptions {
  status?: number;
  headers?: Record<string, string>;
  contentType?: string;
  json?: unknown;
  body?: string | Buffer;
}

interface RouteRecord {
  matcher: string | RegExp;
  handler: (route: {
    fulfill: (opts: FulfillOptions) => Promise<void>;
    abort: () => Promise<void>;
  }) => Promise<void>;
}

function required<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new Error(`Missing ${name}`);
  return value;
}

function createPageHarness() {
  const evaluateCalls: unknown[][] = [];
  const gotoCalls: string[] = [];
  const routes: RouteRecord[] = [];
  const unrouted: Array<string | RegExp> = [];
  let clearCookies = 0;
  const page = uncheckedCast<ElectronPageLike>({
    on: () => page,
    viewportSize: () => ({ width: 1024, height: 768 }),
    evaluate: async (...args: unknown[]) => {
      evaluateCalls.push(args);
      return undefined;
    },
    mouse: {
      click: async () => {},
      dblclick: async () => {},
      move: async () => {},
      down: async () => {},
      up: async () => {},
      wheel: async () => {},
    },
    keyboard: {
      insertText: async () => {},
      press: async () => {},
    },
    screenshot: async () => Buffer.from("png"),
    goto: async (url: string) => {
      gotoCalls.push(url);
    },
    reload: async () => {},
    goBack: async () => {},
  });
  const context = uncheckedCast<ElectronContextLike>({
    pages: () => [page],
    clearCookies: async () => {
      clearCookies += 1;
    },
    route: async (matcher: string | RegExp, handler: RouteRecord["handler"]) => {
      routes.push({ matcher, handler });
    },
    unroute: async (matcher: string | RegExp) => {
      unrouted.push(matcher);
    },
  });
  return {
    page,
    context,
    evaluateCalls,
    gotoCalls,
    routes,
    unrouted,
    clearCookies: () => clearCookies,
  };
}

async function launchDriver(options: Omit<ElectronDriverOptions, "launchElectron">) {
  const harness = createPageHarness();
  let launchOptions: unknown;
  let closed = 0;
  const launchElectron: NonNullable<ElectronDriverOptions["launchElectron"]> = async (opts) => {
    launchOptions = opts;
    return {
      firstWindow: async () => harness.page,
      context: () => harness.context,
      close: async () => {
        closed += 1;
      },
    };
  };
  const driver = await runEffectPromise(makeElectronDriver({ ...options, launchElectron }));
  return { ...harness, driver, launchOptions: () => launchOptions, closed: () => closed };
}

describe("makeElectronDriver", () => {
  test("rejects targets with neither an app nor an attach endpoint", async () => {
    expect(await rejectionOf(runEffectPromise(makeElectronDriver({})))).toContain(
      "apps.electron.entry",
    );
  });

  test("passes entry, debugging port, arguments, cwd, and env to the launcher", async () => {
    const { driver, launchOptions, gotoCalls } = await launchDriver({
      entry: "app/main.js",
      executablePath: "/opt/electron",
      cdpPort: 9333,
      args: ["--disable-gpu"],
      cwd: "/workspace/app",
      env: { SPANA_TEST_ENV: "present" },
      url: "https://electron.example/",
    });

    const opts = uncheckedCast<{
      executablePath?: string;
      args?: string[];
      cwd?: string;
      env?: Record<string, string>;
    }>(launchOptions());
    expect(opts.executablePath).toBe("/opt/electron");
    expect(opts.args).toEqual(["app/main.js", "--remote-debugging-port=9333", "--disable-gpu"]);
    expect(opts.cwd).toBe("/workspace/app");
    expect(opts.env?.["SPANA_TEST_ENV"]).toBe("present");

    await runEffectPromise(driver.launchApp("com.example.electron"));
    expect(gotoCalls).toEqual(["https://electron.example/"]);
  });

  test("uses deep links before configured URLs and clears state before navigation", async () => {
    const { driver, gotoCalls, clearCookies } = await launchDriver({
      entry: "app/main.js",
      url: "https://configured.example/",
    });

    await runEffectPromise(
      driver.launchApp("https://appref.example/", {
        clearState: true,
        deepLink: "https://deep.example/",
      }),
    );

    expect(gotoCalls).toEqual(["https://deep.example/"]);
    expect(clearCookies()).toBe(1);
  });

  test("fulfills binary network mocks from base64 bodies", async () => {
    const { driver, routes } = await launchDriver({ entry: "app/main.js" });
    await runEffectPromise(
      required(driver.mockNetwork, "mockNetwork")("**/binary", {
        status: 201,
        bodyBase64: Buffer.from([0, 1, 2, 255]).toString("base64"),
        contentType: "application/octet-stream",
      }),
    );

    const fulfilled: FulfillOptions[] = [];
    await required(routes[0], "registered route").handler({
      fulfill: async (opts) => {
        fulfilled.push(opts);
      },
      abort: async () => {},
    });

    expect(fulfilled).toEqual([
      {
        status: 201,
        contentType: "application/octet-stream",
        body: Buffer.from([0, 1, 2, 255]),
      },
    ]);
  });

  test("attaches over CDP to the existing window and closes the browser", async () => {
    const harness = createPageHarness();
    let connectedUrl = "";
    let closed = 0;
    const connectOverCDP: NonNullable<ElectronDriverOptions["connectOverCDP"]> = async (url) => {
      connectedUrl = url;
      return {
        contexts: () => [harness.context],
        close: async () => {
          closed += 1;
        },
      };
    };
    const driver = await runEffectPromise(
      makeElectronDriver({ cdpUrl: "http://127.0.0.1:9222", connectOverCDP }),
    );

    expect(connectedUrl).toBe("http://127.0.0.1:9222");
    const info = await runEffectPromise(driver.getDeviceInfo);
    expect(info.deviceId).toBe("http://127.0.0.1:9222");
    expect(info.screenWidth).toBe(1024);
    await runEffectPromise(driver.killApp("electron"));
    expect(closed).toBe(1);
  });
});
