import { beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { isBinaryPlist, parseBinaryPlist } from "./bplist.js";
import { isRecord } from "../core/type-guards.js";

const hasPlutil = (() => {
  if (process.platform !== "darwin") return false;
  try {
    execFileSync("which", ["plutil"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe("bplist00 zero-dependency decoder", () => {
  let sampleBinaryPlist: Buffer | null = null;

  beforeAll(() => {
    if (!hasPlutil) return;
    const payload = Buffer.from(JSON.stringify({ id: 1, result: { value: "ok" } })).toString(
      "base64",
    );
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>__selector</key>
  <string>_rpc_applicationSentData:</string>
  <key>__argument</key>
  <dict>
    <key>WIRApplicationIdentifierKey</key>
    <string>PID:4219</string>
    <key>WIRMessageDataKey</key>
    <data>${payload}</data>
    <key>Count</key>
    <integer>42</integer>
    <key>Negative</key>
    <integer>-17</integer>
    <key>Ratio</key>
    <real>3.5</real>
    <key>Active</key>
    <true/>
    <key>Proxy</key>
    <false/>
    <key>Unicode</key>
    <string>Hej världen 🚀</string>
    <key>Items</key>
    <array>
      <string>a</string>
      <integer>2</integer>
    </array>
  </dict>
</dict>
</plist>`;
    sampleBinaryPlist = execFileSync("plutil", ["-convert", "binary1", "-o", "-", "--", "-"], {
      input: xml,
    });
  });

  test("rejects non-binary plist buffers", () => {
    expect(isBinaryPlist(Buffer.from('<?xml version="1.0"?>'))).toBe(false);
    expect(isBinaryPlist(Buffer.from("bplist00"))).toBe(false);
    expect(() => parseBinaryPlist(Buffer.from("not a plist"))).toThrow(/invalid header/i);
  });

  test.if(hasPlutil)(
    "decodes real plutil-generated binary plists with dicts, arrays, data, numbers, booleans, and UTF-16 strings",
    () => {
      expect(sampleBinaryPlist).not.toBeNull();
      if (!sampleBinaryPlist) throw new Error("expected sampleBinaryPlist");
      const bin = sampleBinaryPlist;
      expect(isBinaryPlist(bin)).toBe(true);

      const decoded = parseBinaryPlist(bin);
      if (!isRecord(decoded)) throw new Error("Expected plist dict");
      expect(decoded["__selector"]).toBe("_rpc_applicationSentData:");
      const arg = decoded["__argument"];
      if (!isRecord(arg)) throw new Error("Expected __argument dict");
      expect(arg["WIRApplicationIdentifierKey"]).toBe("PID:4219");
      const msgData = arg["WIRMessageDataKey"];
      expect(Buffer.isBuffer(msgData)).toBe(true);
      if (!Buffer.isBuffer(msgData)) throw new Error("Expected Buffer");
      expect(JSON.parse(msgData.toString("utf-8"))).toEqual({
        id: 1,
        result: { value: "ok" },
      });
      expect(arg["Count"]).toBe(42);
      expect(arg["Negative"]).toBe(-17);
      expect(typeof arg["Ratio"] === "number" ? arg["Ratio"] : Number.NaN).toBeCloseTo(3.5);
      expect(arg["Active"]).toBe(true);
      expect(arg["Proxy"]).toBe(false);
      expect(arg["Unicode"]).toBe("Hej världen 🚀");
      expect(arg["Items"]).toEqual(["a", 2]);
    },
  );
});
