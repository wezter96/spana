import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { createCdpHarRecorder } from "./cdp-har.js";

const cookieComponent = fc
  .string({ maxLength: 24 })
  .filter((value) => /^[A-Za-z0-9._~-]*$/.test(value));
const queryComponent = fc
  .string({ maxLength: 24 })
  .filter((value) => /^[A-Za-z0-9 ._~-]*$/.test(value));

const recordGet = (url: string, headers: Record<string, string> = {}) => {
  const har = createCdpHarRecorder();
  har.onRequestWillBeSent("s:law", "tab-law", {
    request: { url, method: "GET", headers },
  });
  har.onResponseReceived("s:law", { response: { status: 200, headers: {} } });
  har.onLoadingFinished("s:law", {});
  return har.toHAR().log.entries[0];
};

describe("CdpHarRecorder laws", () => {
  test("query strings preserve order, duplicates, empty values, and encoding", () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(queryComponent, queryComponent), { maxLength: 8 }), (query) => {
        const params = new URLSearchParams();
        for (const [name, value] of query) params.append(name, value);
        const entry = recordGet(`http://x.test/law?${params.toString()}`);
        expect(entry?.request.queryString).toEqual(query.map(([name, value]) => ({ name, value })));
      }),
    );
  });

  test("request cookie parsing preserves order, duplicates, and empty values", () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(cookieComponent, cookieComponent), { maxLength: 8 }),
        (cookies) => {
          const header = cookies.map(([name, value]) => `${name}=${value}`).join("; ");
          const entry = recordGet("http://x.test/law", { cookie: header });
          expect(entry?.request.cookies).toEqual(cookies.map(([name, value]) => ({ name, value })));
        },
      ),
    );
  });
});
