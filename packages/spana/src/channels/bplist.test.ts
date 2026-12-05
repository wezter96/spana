import { beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { isBinaryPlist, parseBinaryPlist } from "./bplist.js";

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
      const bin = sampleBinaryPlist!;
      expect(isBinaryPlist(bin)).toBe(true);

      const decoded = parseBinaryPlist(bin) as Record<string, any>;
      expect(decoded.__selector).toBe("_rpc_applicationSentData:");
      expect(decoded.__argument.WIRApplicationIdentifierKey).toBe("PID:4219");
      expect(Buffer.isBuffer(decoded.__argument.WIRMessageDataKey)).toBe(true);
      expect(JSON.parse(decoded.__argument.WIRMessageDataKey.toString("utf-8"))).toEqual({
        id: 1,
        result: { value: "ok" },
      });
      expect(decoded.__argument.Count).toBe(42);
      expect(decoded.__argument.Negative).toBe(-17);
      expect(decoded.__argument.Ratio).toBeCloseTo(3.5);
      expect(decoded.__argument.Active).toBe(true);
      expect(decoded.__argument.Proxy).toBe(false);
      expect(decoded.__argument.Unicode).toBe("Hej världen 🚀");
      expect(decoded.__argument.Items).toEqual(["a", 2]);
    },
  );
});
