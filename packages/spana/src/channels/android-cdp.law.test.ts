import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { parseAndroidWebViewSockets, resolveAndroidPackagePids } from "./android-cdp.js";

describe("android cdp parser laws", () => {
  test("valid generated webview socket pids round-trip exactly once", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 4_194_304 }), (pid) => {
        const line = `00000000: 00000002 00000000 00010000 0001 01 12345 @webview_devtools_remote_${pid}`;
        expect(parseAndroidWebViewSockets(`${line}\n${line}`)).toEqual([
          { socketName: `webview_devtools_remote_${pid}`, pid },
        ]);
      }),
    );
  });

  test("boundary webview socket pids are accepted exactly at the Linux pid range", () => {
    for (const pid of [1, 4_194_304]) {
      expect(parseAndroidWebViewSockets(`noise @webview_devtools_remote_${pid}`)).toEqual([
        { socketName: `webview_devtools_remote_${pid}`, pid },
      ]);
    }
  });

  test("impossible webview socket pids are ignored", () => {
    for (const pid of [0, 4_194_305, Number.MAX_SAFE_INTEGER]) {
      expect(parseAndroidWebViewSockets(`noise @webview_devtools_remote_${pid}`)).toEqual([]);
    }
  });

  test("pidof output round-trips generated positive pid sets", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 4_194_304 }), { minLength: 1, maxLength: 8 }),
        (pids) => {
          expect(
            resolveAndroidPackagePids("emulator-5554", "com.acme", () => `${pids.join(" ")}\n`),
          ).toEqual(pids);
        },
      ),
    );
  });
});
