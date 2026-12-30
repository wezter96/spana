import { describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { runEffectPromise } from "../effect/runtime.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { makeElectrobunDriver, resolveElectrobunLaunchPlan } from "./electrobun.js";

describe("resolveElectrobunLaunchPlan", () => {
  test("configures bundled CEF with a matching CDP flag, env, and endpoint", () => {
    const plan = resolveElectrobunLaunchPlan({ renderer: "cef", cdpPort: 9333 }, "linux");

    expect(plan.engine).toBe("cef");
    expect(plan.preferredChannels).toEqual(["bridge", "cdp"]);
    expect(plan.args).toEqual(["--remote-debugging-port=9333"]);
    expect(plan.env["ELECTROBUN_CDP_PORT"]).toBe("9333");
    expect(plan.cdpUrl).toBe("http://127.0.0.1:9333");
  });

  test("configures Windows native WebView2 without discarding existing browser args", () => {
    const plan = resolveElectrobunLaunchPlan(
      {
        renderer: "native",
        cdpPort: 9444,
        env: { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--disable-gpu" },
      },
      "win32",
    );

    expect(plan.engine).toBe("webview2");
    expect(plan.env["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"]).toBe(
      "--disable-gpu --remote-debugging-port=9444",
    );
    expect(plan.cdpUrl).toBe("http://127.0.0.1:9444");
  });

  test("configures Linux native WebKitGTK inspector fallback", () => {
    const plan = resolveElectrobunLaunchPlan(
      { renderer: "native", webkitInspectorPort: 9555 },
      "linux",
    );

    expect(plan.engine).toBe("webkitgtk");
    expect(plan.preferredChannels).toEqual(["bridge", "webkit-inspector"]);
    expect(plan.env["WEBKIT_INSPECTOR_SERVER"]).toBe("127.0.0.1:9555");
    expect(plan.webkitInspectorUrl).toBe("http://127.0.0.1:9555");
    expect(plan.cdpUrl).toBeUndefined();
  });

  test("honors an explicit CDP URL over generated endpoints", () => {
    const plan = resolveElectrobunLaunchPlan(
      { renderer: "cef", cdpPort: 9333, cdpUrl: "http://example.test:9000" },
      "linux",
    );

    expect(plan.cdpUrl).toBe("http://example.test:9000");
  });

  test("uses the port from an existing CEF debugging flag", () => {
    const plan = resolveElectrobunLaunchPlan(
      {
        renderer: "cef",
        cdpPort: 9333,
        args: ["--remote-debugging-port=9666"],
      },
      "linux",
    );

    expect(plan.args).toEqual(["--remote-debugging-port=9666"]);
    expect(plan.cdpUrl).toBe("http://127.0.0.1:9666");
  });

  test("uses the port from existing WebView2 debugging arguments", () => {
    const plan = resolveElectrobunLaunchPlan(
      {
        renderer: "native",
        cdpPort: 9444,
        env: {
          WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--disable-gpu --remote-debugging-port=9777",
        },
      },
      "win32",
    );

    expect(plan.env["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"]).toBe(
      "--disable-gpu --remote-debugging-port=9777",
    );
    expect(plan.cdpUrl).toBe("http://127.0.0.1:9777");
  });

  test("does not treat similarly named WebView2 flags as debugging-port configuration", () => {
    const plan = resolveElectrobunLaunchPlan(
      {
        renderer: "native",
        cdpPort: 9444,
        env: { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-portal=1" },
      },
      "win32",
    );

    expect(plan.env["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"]).toBe(
      "--remote-debugging-portal=1 --remote-debugging-port=9444",
    );
    expect(plan.cdpUrl).toBe("http://127.0.0.1:9444");
  });

  test("uses the last repeated WebView2 debugging port", () => {
    const plan = resolveElectrobunLaunchPlan(
      {
        renderer: "native",
        cdpPort: 9444,
        env: {
          WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
            "--remote-debugging-port=9777 --remote-debugging-port=9888",
        },
      },
      "win32",
    );

    expect(plan.cdpUrl).toBe("http://127.0.0.1:9888");
  });

  test("ignores debugging-flag text inside another quoted WebView2 value", () => {
    const plan = resolveElectrobunLaunchPlan(
      {
        renderer: "native",
        cdpPort: 9444,
        env: {
          WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--custom-flag="x --remote-debugging-port=9111 y"',
        },
      },
      "win32",
    );

    expect(plan.env["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"]).toBe(
      '--custom-flag="x --remote-debugging-port=9111 y" --remote-debugging-port=9444',
    );
    expect(plan.cdpUrl).toBe("http://127.0.0.1:9444");
  });

  test("recognizes a quoted WebView2 debugging flag", () => {
    const plan = resolveElectrobunLaunchPlan(
      {
        renderer: "native",
        cdpPort: 9444,
        env: { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '"--remote-debugging-port=9777"' },
      },
      "win32",
    );

    expect(plan.env["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"]).toBe(
      '"--remote-debugging-port=9777"',
    );
    expect(plan.cdpUrl).toBe("http://127.0.0.1:9777");
  });
});

describe("makeElectrobunDriver process lifecycle", () => {
  test("spawns the executable with the launch plan and kills it once", async () => {
    const spawned: Array<{
      command: string;
      args: string[];
      cwd?: string | undefined;
      env?: Record<string, string> | undefined;
    }> = [];
    let unrefed = 0;
    let killed = 0;
    const child = uncheckedCast<ChildProcess>({
      unref: () => {
        unrefed += 1;
        return child;
      },
      kill: () => {
        killed += 1;
        return true;
      },
    });
    const spawnProcess = uncheckedCast<typeof import("node:child_process").spawn>(
      (
        command: string,
        args: string[],
        options: { cwd?: string; env?: Record<string, string> },
      ) => {
        spawned.push({ command, args, cwd: options.cwd, env: options.env });
        return child;
      },
    );

    const driver = await runEffectPromise(
      makeElectrobunDriver({
        renderer: "cef",
        executablePath: "/opt/electrobun",
        appDir: "/workspace/electrobun",
        cdpPort: 9333,
        hostOs: "linux",
        spawnProcess,
      }),
    );

    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.command).toBe("/opt/electrobun");
    expect(spawned[0]?.args).toEqual(["--remote-debugging-port=9333"]);
    expect(spawned[0]?.cwd).toBe("/workspace/electrobun");
    expect(spawned[0]?.env?.["ELECTROBUN_CDP_PORT"]).toBe("9333");
    expect(unrefed).toBe(1);

    await runEffectPromise(driver.killApp("electrobun"));
    expect(killed).toBe(1);
  });

  test("does not spawn in attach-only mode", async () => {
    let spawnCount = 0;
    const spawnProcess = uncheckedCast<typeof import("node:child_process").spawn>(() => {
      spawnCount += 1;
      return uncheckedCast<ChildProcess>({ unref: () => {}, kill: () => true });
    });

    await runEffectPromise(
      makeElectrobunDriver({
        renderer: "cef",
        executablePath: "/opt/electrobun",
        attachOnly: true,
        hostOs: "linux",
        spawnProcess,
      }),
    );

    expect(spawnCount).toBe(0);
  });
});
