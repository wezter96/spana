import { expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  decodeWebInspectorRawFrames,
  encodeWebInspectorPacket,
  parseWebInspectorFrame,
} from "./apple-webinspector.js";

const xmlTextChar = fc.constantFrom("a", "Z", "0", " ", "\n", "&", "<", ">", '"', "'", "é", "🚀");
const xmlText = fc.array(xmlTextChar, { maxLength: 60 }).map((chars) => chars.join(""));

test("XML plist listing values round-trip XML-sensitive characters", () => {
  fc.assert(
    fc.property(
      fc.array(xmlTextChar, { minLength: 1, maxLength: 40 }).map((chars) => chars.join("")),
      xmlText,
      xmlText,
      (appId, url, title) => {
        const packet = encodeWebInspectorPacket("_rpc_applicationSentListing:", {
          WIRApplicationIdentifierKey: appId,
          WIRListingKey: {
            "1": {
              WIRPageIdentifierKey: 1,
              WIRURLKey: url,
              WIRTitleKey: title,
            },
          },
        });
        const frame = decodeWebInspectorRawFrames(packet).frames[0];
        if (!frame) throw new Error("expected encoded frame");
        const parsed = parseWebInspectorFrame(frame);
        const page = parsed.pages?.[0];
        if (!page) throw new Error("expected listing page");
        expect(page.appId).toBe(appId);
        expect(page.url).toBe(url);
        expect(page.title).toBe(title);
      },
    ),
  );
});
