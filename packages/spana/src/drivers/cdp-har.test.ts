import { describe, expect, test } from "bun:test";
import { CdpHarRecorder } from "./cdp-har.js";

const timing = {
  requestTime: 100,
  dnsStart: 1,
  dnsEnd: 3,
  connectStart: 3,
  connectEnd: 8,
  sslStart: 4,
  sslEnd: 8,
  sendStart: 8,
  sendEnd: 9,
  receiveHeadersEnd: 20,
};

describe("CdpHarRecorder", () => {
  test("builds an entry with headers, timings, sizes and extra-info headers", () => {
    const har = new CdpHarRecorder();
    har.onRequestExtraInfo("s:1", { headers: { cookie: "a=1" } }); // can arrive first
    har.onRequestWillBeSent("s:1", "tab-1", {
      type: "XHR",
      wallTime: 1_700_000_000,
      request: {
        url: "https://x.test/api?q=1",
        method: "POST",
        headers: { "Content-Type": "application/json" },
        postData: '{"a":1}',
      },
    });
    har.onResponseReceived("s:1", {
      response: {
        status: 201,
        statusText: "Created",
        headers: { "content-type": "application/json" },
        protocol: "h2",
        remoteIPAddress: "1.2.3.4",
        timing,
      },
    });
    har.onResponseExtraInfo("s:1", { headers: { "set-cookie": "b=2" } });
    har.onLoadingFinished("s:1", { timestamp: 100.03, encodedDataLength: 321 });

    const [e] = har.toHAR().log.entries;
    if (!e) throw new Error("expected HAR entry");
    expect(e.pageref).toBe("tab-1");
    expect(e.startedDateTime).toBe(new Date(1_700_000_000_000).toISOString());
    expect(e.request.method).toBe("POST");
    expect(e.request.queryString).toEqual([{ name: "q", value: "1" }]);
    expect(e.request.headers).toContainEqual({ name: "cookie", value: "a=1" });
    expect(e.request.postData).toEqual({ mimeType: "application/json", text: '{"a":1}' });
    expect(e.response.status).toBe(201);
    expect(e.response.httpVersion).toBe("HTTP/2.0");
    expect(e.response.headers).toContainEqual({ name: "set-cookie", value: "b=2" });
    expect(e.response.content).toEqual({ size: 321, mimeType: "application/json" });
    expect(e.serverIPAddress).toBe("1.2.3.4");
    expect(e.timings).toMatchObject({ dns: 2, connect: 5, ssl: 4, send: 1, wait: 11 });
    expect(e.timings.receive).toBeCloseTo(10, 5);
    expect(e.time).toBeCloseTo(2 + 5 + 1 + 11 + 10, 5);
  });

  test("a redirect closes the first hop with its 3xx and starts the next", () => {
    const har = new CdpHarRecorder();
    har.onRequestWillBeSent("s:1", "tab-1", {
      type: "Document",
      request: { url: "http://x.test/old", method: "GET" },
    });
    har.onRequestWillBeSent("s:1", "tab-1", {
      type: "Document",
      request: { url: "http://x.test/new", method: "GET" },
      redirectResponse: { status: 302, statusText: "Found", headers: { Location: "/new" } },
    });
    har.onResponseReceived("s:1", { response: { status: 200, headers: {} } });
    har.onLoadingFinished("s:1", {});
    const { entries, pages } = har.toHAR().log;
    expect(entries.map((e) => [e.request.url, e.response.status, e.response.redirectURL])).toEqual([
      ["http://x.test/old", 302, "/new"],
      ["http://x.test/new", 200, ""],
    ]);
    expect(pages).toHaveLength(1);
    expect(pages[0]?.title).toBe("http://x.test/new");
  });

  test("a failed request has status 0 and the error text; reset empties the log", () => {
    const har = new CdpHarRecorder();
    har.onRequestWillBeSent("s:2", "tab-1", {
      request: { url: "http://x.test/gone", method: "GET" },
    });
    har.onLoadingFailed("s:2", { errorText: "net::ERR_CONNECTION_REFUSED" });
    har.onLoadingFinished("s:9", {}); // unknown id: ignored
    const [e] = har.toHAR().log.entries;
    if (!e) throw new Error("expected HAR entry");
    expect(e.response.status).toBe(0);
    expect(e.response.statusText).toBe("net::ERR_CONNECTION_REFUSED");
    har.reset();
    expect(har.toHAR().log.entries).toHaveLength(0);
  });

  test("a request whose body is still loading is in the HAR, and only once", () => {
    const har = new CdpHarRecorder();
    har.onRequestWillBeSent("s:3", "tab-1", {
      request: { url: "http://x.test/stream", method: "GET" },
    });
    har.onResponseReceived("s:3", {
      response: { status: 200, headers: {}, encodedDataLength: 50 },
    });
    expect(har.toHAR().log.entries.map((e) => e.response.status)).toEqual([200]);
    har.onLoadingFinished("s:3", { encodedDataLength: 900 });
    expect(har.toHAR().log.entries.map((e) => e.response.bodySize)).toEqual([900]);
  });
});
