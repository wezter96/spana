import { describe, expect, test } from "bun:test";
import {
  parseAndroidWebViewSockets,
  resolveAndroidPackagePids,
  selectAndroidWebViewSocket,
} from "./android-cdp.js";

const line = (name: string) => `00000000: 0000 0000 0000 0000 0000 00 @${name}`;

describe("parseAndroidWebViewSockets boundary shapes", () => {
  test("pid boundary values at the kernel limit", () => {
    const out = parseAndroidWebViewSockets(
      [
        line("webview_devtools_remote_1"),
        line("webview_devtools_remote_4194304"),
        line("webview_devtools_remote_4194305"),
        line("webview_devtools_remote_0"),
      ].join("\n"),
    );
    const names = out.map((s) => s.socketName);
    expect(names).toEqual(["webview_devtools_remote_1", "webview_devtools_remote_4194304"]);
    expect(out[0]?.pid).toBe(1);
    expect(out[1]?.pid).toBe(4194304);
  });

  test("pid-less sockets carry no pid key at all", () => {
    const out = parseAndroidWebViewSockets(line("webview_devtools_remote"));
    expect(out.length).toBe(1);
    expect("pid" in (out[0] ?? {})).toBe(false);
    const chrome = parseAndroidWebViewSockets(line("chrome_devtools_remote"));
    expect("pid" in (chrome[0] ?? {})).toBe(false);
  });

  test("names embedded in unrelated noise still parse, nondevtools names do not", () => {
    const out = parseAndroidWebViewSockets(
      [
        "garbage line without sockets",
        line("webview_devtools_remote_42"),
        line("some_other_socket_42"),
        line("webview_devtools_remote_extra_9"),
      ].join("\n"),
    );
    // webview_devtools_remote_extra_9 matches with pid undefined: the trailing _extra_9 is not
    // a numeric suffix, so the regex's word boundary stops at webview_devtools_remote.
    expect(out.map((s) => s.socketName)).toEqual(["webview_devtools_remote_42"]);
  });

  test("duplicate socket names keep the first occurrence", () => {
    const out = parseAndroidWebViewSockets(
      [line("webview_devtools_remote_7"), line("webview_devtools_remote_7")].join("\n"),
    );
    expect(out.length).toBe(1);
  });

  test("non-numeric suffixes and empty input yield no sockets", () => {
    expect(parseAndroidWebViewSockets("")).toEqual([]);
    expect(parseAndroidWebViewSockets(line("webview_devtools_remote_abc"))).toEqual([]);
  });
});

describe("selectAndroidWebViewSocket lattice", () => {
  const sock = (socketName: string, pid?: number) => ({
    socketName,
    ...(pid === undefined ? {} : { pid }),
  });

  test("exact pid match wins even when a webview socket comes first", () => {
    const sockets = [sock("webview_devtools_remote_1", 1), sock("chrome_devtools_remote")];
    expect(selectAndroidWebViewSocket(sockets, [2], false)?.socketName).toBe(
      "webview_devtools_remote_1",
    );
    const withChrome = [sock("chrome_devtools_remote"), sock("webview_devtools_remote_5", 5)];
    expect(selectAndroidWebViewSocket(withChrome, [5], true)?.socketName).toBe(
      "webview_devtools_remote_5",
    );
  });

  test("strict package matching refuses to fall back to chrome", () => {
    const sockets = [sock("chrome_devtools_remote")];
    expect(selectAndroidWebViewSocket(sockets, [999], true)).toBeUndefined();
    expect(selectAndroidWebViewSocket(sockets, [999], false)?.socketName).toBe(
      "chrome_devtools_remote",
    );
  });

  test("strict matching with no pid information on the socket cannot match", () => {
    const sockets = [sock("webview_devtools_remote")];
    expect(selectAndroidWebViewSocket(sockets, [999], true)).toBeUndefined();
  });

  test("empty input yields undefined, single socket without pids is the fallback", () => {
    expect(selectAndroidWebViewSocket([], [], false)).toBeUndefined();
    expect(
      selectAndroidWebViewSocket([sock("webview_devtools_remote")], [], false)?.socketName,
    ).toBe("webview_devtools_remote");
  });

  test("webview sockets beat chrome in the non-strict fallback", () => {
    const sockets = [sock("chrome_devtools_remote"), sock("webview_devtools_remote")];
    expect(selectAndroidWebViewSocket(sockets, [], false)?.socketName).toBe(
      "webview_devtools_remote",
    );
  });
});

describe("resolveAndroidPackagePids boundaries", () => {
  test("empty package name never invokes adb", () => {
    let calls = 0;
    const pids = resolveAndroidPackagePids("ser", "", () => {
      calls++;
      return "123";
    });
    expect(pids).toEqual([]);
    expect(calls).toBe(0);
  });

  test("mixed noise tokens are dropped, decimals survive in order", () => {
    const pids = resolveAndroidPackagePids("ser", "com.app", () => "123 abc 4.5  001\n-9 42x 7");
    expect(pids).toEqual([123, 1, 7]);
  });

  test("whitespace-only and empty output yield no pids", () => {
    expect(resolveAndroidPackagePids("ser", "com.app", () => "   \n ")).toEqual([]);
    expect(resolveAndroidPackagePids("ser", "com.app", () => "")).toEqual([]);
  });

  test("single quotes in the package name are shell-escaped", () => {
    let argsSeen = "";
    resolveAndroidPackagePids("ser", "com.ap'p", (args) => {
      argsSeen = args;
      return "";
    });
    expect(argsSeen).toContain("'com.ap'\\''p'");
  });
});
