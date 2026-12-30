import { describe, expect, test } from "bun:test";
import type { ProvConfig, WebExecutionConfig } from "../schemas/config.js";
import {
  buildCdpLaunchOptions,
  resolveCdpWarmBrowser,
  resolvePlaywrightWarmBrowser,
  resolveSingleWarmScope,
  resolveWebEngine,
  willPrelaunchLocalWeb,
} from "./web-prelaunch.js";

function configWithWeb(web: WebExecutionConfig, config: ProvConfig = {}): ProvConfig {
  return {
    ...config,
    execution: {
      ...config.execution,
      web,
    },
  };
}

function withEnv<T>(
  values: Record<"CI" | "NODE_ENV" | "SPANA_WORKER_PROCESS", string | undefined>,
  fn: () => T,
): T {
  const keys = ["CI", "NODE_ENV", "SPANA_WORKER_PROCESS"] as const;
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) {
    const value = values[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const key of keys) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function localWarmEnv<T>(fn: () => T): T {
  return withEnv({ CI: undefined, NODE_ENV: "development", SPANA_WORKER_PROCESS: undefined }, fn);
}

describe("web prelaunch engine resolution", () => {
  test("auto resolves Chromium, Safari, and Playwright-only features exactly", () => {
    expect(resolveWebEngine(configWithWeb({}))).toBe("cdp");
    expect(resolveWebEngine(configWithWeb({ browser: "chromium" }))).toBe("cdp");
    expect(resolveWebEngine(configWithWeb({ browser: "safari" }))).toBe("safaridriver");
    expect(resolveWebEngine(configWithWeb({ wsEndpoint: "wss://example.test/ws" }))).toBe(
      "playwright",
    );
    expect(resolveWebEngine(configWithWeb({ channel: "chrome" }))).toBe("playwright");
  });

  test("explicit engines are respected, including Direct-CDP light engines", () => {
    for (const engine of ["cdp", "lightpanda", "playwright", "bidi", "safaridriver"] as const) {
      expect(resolveWebEngine(configWithWeb({ engine }))).toBe(engine);
    }
    expect(resolveWebEngine(configWithWeb({ engine: "obscura" }))).toBe("cdp");
    expect(resolveWebEngine(configWithWeb({ engine: "blood-browser" }))).toBe("cdp");
  });

  test("cdpPipe accepts only Direct CDP Chromium and rejects conflicting settings", () => {
    expect(resolveWebEngine(configWithWeb({ engine: "cdp", cdpPipe: true }))).toBe("cdp");
    for (const web of [
      { cdpPipe: true, browser: "firefox" },
      { cdpPipe: true, wsEndpoint: "wss://example.test/ws" },
      { cdpPipe: true, channel: "chrome" },
      { cdpPipe: true, engine: "playwright" },
    ] as const) {
      expect(() => resolveWebEngine(configWithWeb(web))).toThrow(
        "cdpPipe requires Direct CDP with Chromium",
      );
    }
  });

  test("buildCdpLaunchOptions carries exact launch settings and pipe disables warm reuse", () => {
    const options = buildCdpLaunchOptions(
      configWithWeb(
        {
          executablePath: "/opt/chromium/chrome",
          chromiumBinary: "chrome",
          headless: false,
          chromiumSandbox: true,
          gpu: "hardware",
          webgpu: true,
          extensions: ["/tmp/extension"],
          args: ["--disable-features=Example"],
          launchTimeout: 1234,
          cdpPipe: true,
        },
        { execution: { warmDaemons: { stateFile: "/tmp/daemon.json" } } },
      ),
      { warmBrowser: true, warmBrowserScope: "scope", includeDaemonStateFile: true },
    );
    expect(options).toMatchObject({
      executablePath: "/opt/chromium/chrome",
      chromiumBinary: "chrome",
      headless: false,
      chromiumSandbox: true,
      gpu: "hardware",
      webgpu: true,
      extensions: ["/tmp/extension"],
      args: ["--disable-features=Example"],
      launchTimeout: 1234,
      pipe: true,
      warmBrowser: false,
      warmBrowserScope: "scope",
      daemonStateFile: "/tmp/daemon.json",
    });
  });
});

describe("web prelaunch warm-browser policy", () => {
  test("direct CDP warm reuse defaults on only for local headless non-test runs", () => {
    localWarmEnv(() => {
      expect(resolveCdpWarmBrowser(configWithWeb({}))).toBe(true);
    });
    withEnv({ CI: "1", NODE_ENV: "development", SPANA_WORKER_PROCESS: undefined }, () => {
      expect(resolveCdpWarmBrowser(configWithWeb({}))).toBe(false);
    });
    withEnv({ CI: undefined, NODE_ENV: "test", SPANA_WORKER_PROCESS: undefined }, () => {
      expect(resolveCdpWarmBrowser(configWithWeb({}))).toBe(false);
    });
    localWarmEnv(() => {
      expect(resolveCdpWarmBrowser(configWithWeb({ headless: false }))).toBe(false);
    });
  });

  test("explicit warm settings win except for pipe and self-managed light engines", () => {
    localWarmEnv(() => {
      expect(resolveCdpWarmBrowser(configWithWeb({ headless: false, warmBrowser: true }))).toBe(
        true,
      );
      expect(resolveCdpWarmBrowser(configWithWeb({ warmBrowser: false }))).toBe(false);
      expect(
        resolveCdpWarmBrowser(configWithWeb({}, { execution: { warmDaemons: { enabled: true } } })),
      ).toBe(true);
      expect(resolveCdpWarmBrowser(configWithWeb({ cdpPipe: true, warmBrowser: true }))).toBe(
        false,
      );
      expect(resolveCdpWarmBrowser(configWithWeb({ engine: "obscura", warmBrowser: true }))).toBe(
        false,
      );
      expect(
        resolveCdpWarmBrowser(configWithWeb({ engine: "blood-browser", warmBrowser: true })),
      ).toBe(false);
    });
  });

  test("worker processes stay cold unless the config names a warm scope", () => {
    withEnv({ CI: undefined, NODE_ENV: "development", SPANA_WORKER_PROCESS: "1" }, () => {
      expect(resolveCdpWarmBrowser(configWithWeb({}))).toBe(false);
      expect(resolveCdpWarmBrowser(configWithWeb({ warmBrowserScope: "repo" }))).toBe(true);
    });
  });

  test("Playwright warm reuse is opt-in and Chromium-only", () => {
    expect(resolvePlaywrightWarmBrowser(configWithWeb({}))).toBe(false);
    expect(resolvePlaywrightWarmBrowser(configWithWeb({ warmBrowser: true }))).toBe(true);
    expect(
      resolvePlaywrightWarmBrowser(configWithWeb({ warmBrowser: true, browser: "firefox" })),
    ).toBe(false);
    expect(
      resolvePlaywrightWarmBrowser(
        configWithWeb({}, { execution: { warmDaemons: { enabled: true } } }),
      ),
    ).toBe(true);
    expect(resolveSingleWarmScope({ warmBrowserScope: "repo" })).toBe("repo-w0");
    expect(resolveSingleWarmScope({})).toBeUndefined();
    expect(resolveSingleWarmScope()).toBeUndefined();
  });
});

describe("web prelaunch selection", () => {
  test("only local web runs without result-cache short-circuiting prelaunch", () => {
    expect(willPrelaunchLocalWeb({}, "local", ["web"])).toBe(true);
    expect(willPrelaunchLocalWeb({}, "local", ["android"])).toBe(false);
    expect(willPrelaunchLocalWeb({}, "appium", ["web"])).toBe(false);
    expect(
      willPrelaunchLocalWeb({ execution: { resultCache: { enabled: true } } }, "local", ["web"]),
    ).toBe(false);
  });
});
