import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CdpJsonObject } from "./cdp-client.js";
import {
  CdpHarRecorder,
  createCdpHarRecorder,
  type CdpHarOptions,
  type HarFile,
} from "./cdp-har.js";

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
    expect(e.request.cookies).toEqual([{ name: "a", value: "1" }]);
    expect(e.response.cookies).toEqual([{ name: "b", value: "2" }]);
    expect(e.timings).toMatchObject({ blocked: 1, dns: 2, connect: 5, ssl: 4, send: 1, wait: 11 });
    expect(e.timings.receive).toBeCloseTo(10, 5);
    // ssl lies inside connect, so it is not added again.
    expect(e.time).toBeCloseTo(1 + 2 + 5 + 1 + 11 + 10, 5);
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
    expect(e._failureText).toBe("net::ERR_CONNECTION_REFUSED");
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

  test("a reused connection is blocked until send starts", () => {
    const har = new CdpHarRecorder();
    har.onRequestWillBeSent("s:1", "tab-1", { request: { url: "http://x.test/", method: "GET" } });
    har.onResponseReceived("s:1", {
      response: {
        status: 200,
        headers: {},
        timing: {
          requestTime: 1,
          dnsStart: -1,
          connectStart: -1,
          sendStart: 0.5,
          sendEnd: 1,
          receiveHeadersEnd: 4,
        },
      },
    });
    har.onLoadingFinished("s:1", { timestamp: 1.005 });
    const timings = har.toHAR().log.entries[0]?.timings;
    expect(timings).toMatchObject({ blocked: 0.5, dns: -1, connect: -1, send: 0.5, wait: 3 });
  });
  test("sanitizes malformed numeric event fields instead of corrupting the HAR", () => {
    const har = new CdpHarRecorder();
    har.onRequestWillBeSent("s:bad", "tab-1", {
      wallTime: 1e20,
      request: { url: "http://x.test/bad", method: "GET" },
    });
    har.onResponseReceived("s:bad", {
      response: { status: -1, statusText: "corrupt", headers: {}, encodedDataLength: -50 },
    });
    har.onLoadingFinished("s:bad", { encodedDataLength: -10 });
    const [e] = har.toHAR().log.entries;
    if (!e) throw new Error("expected HAR entry");
    expect(e.response.status).toBe(0);
    expect(e.response.bodySize).toBe(0);
    expect(e.response.content.size).toBe(0);
    expect(Number.isNaN(Date.parse(e.startedDateTime))).toBe(false);
  });

  test("malformed scalar request and response fields use explicit fallback strings", () => {
    const har = new CdpHarRecorder();
    har.onRequestWillBeSent("s:scalar", "tab-1", {
      request: {
        url: 42,
        method: false,
        headers: { "x-number": 42, "x-boolean": true, "x-object": { nested: true } },
      },
    });
    har.onResponseReceived("s:scalar", {
      response: {
        status: { corrupt: true },
        statusText: false,
        headers: { "x-number": 7, "x-object": { nested: true } },
        mimeType: true,
        remoteIPAddress: true,
      },
    });
    har.onLoadingFinished("s:scalar", {});
    const [entry] = har.toHAR().log.entries;
    expect(entry?.request.url).toBe("42");
    expect(entry?.request.method).toBe("false");
    expect(entry?.request.headers).toEqual([
      { name: "x-number", value: "42" },
      { name: "x-boolean", value: "true" },
      { name: "x-object", value: "" },
    ]);
    expect(entry?.response.status).toBe(0);
    expect(entry?.response.statusText).toBe("false");
    expect(entry?.response.headers).toEqual([
      { name: "x-number", value: "7" },
      { name: "x-object", value: "" },
    ]);
    expect(entry?.response.content.mimeType).toBe("true");
    expect(entry?.serverIPAddress).toBe("true");
  });

  test("cookie grammar preserves bare cookies, empty segments, and malformed expires", async () => {
    const { entry } = await recordOne(
      {},
      {
        headers: {
          "set-cookie":
            "bare; Expires=not-a-date; SameSite=None\na=b=c; Secure=true; Path=/x=y;; HttpOnly",
        },
      },
      undefined,
      "http://x.test/cookies",
    );
    expect(entry?.response.cookies).toEqual([
      { name: "", value: "bare", expires: "not-a-date", sameSite: "None" },
      { name: "a", value: "b=c", secure: true, path: "/x=y", httpOnly: true },
    ]);
  });

  test("timing and protocol boundaries stay explicit", () => {
    const entryFor = (responseTiming: CdpJsonObject, finish: CdpJsonObject, protocol?: string) => {
      const har = new CdpHarRecorder();
      har.onRequestWillBeSent("s:timing", "tab-1", {
        request: { url: "http://x.test/timing", method: "GET" },
      });
      har.onResponseReceived("s:timing", {
        response: {
          status: 200,
          headers: {},
          timing: responseTiming,
          ...(protocol ? { protocol } : {}),
        },
      });
      har.onLoadingFinished("s:timing", finish);
      return har.toHAR().log.entries[0];
    };

    const inverted = entryFor(
      { requestTime: 1, dnsStart: 4, dnsEnd: 2, connectStart: -1, sendStart: 5, sendEnd: 4 },
      {},
    );
    expect(inverted?.timings).toMatchObject({
      dns: -1,
      connect: -1,
      send: 0,
      wait: -1,
      receive: -1,
    });
    expect(inverted?.response.httpVersion).toBe("HTTP/1.1");

    for (const [protocol, version] of [
      ["h2", "HTTP/2.0"],
      ["h3", "HTTP/3.0"],
      ["h3-29", "HTTP/3.0"],
      ["spdy/3.1", "SPDY/3.1"],
    ] as const) {
      expect(entryFor({}, {}, protocol)?.response.httpVersion).toBe(version);
    }
  });

  test("prototype-shaped header names survive initial and extra-info merges", () => {
    const har = new CdpHarRecorder();
    const hostileRequestHeaders: CdpJsonObject = JSON.parse(
      '{"__proto__":"initial","constructor":"request"}',
    );
    const hostileExtraHeaders: CdpJsonObject = JSON.parse('{"__proto__":"extra"}');
    har.onRequestWillBeSent("s:proto", "tab-1", {
      request: { url: "http://x.test/proto", method: "GET", headers: hostileRequestHeaders },
    });
    har.onRequestExtraInfo("s:proto", { headers: hostileExtraHeaders });
    har.onResponseReceived("s:proto", { response: { status: 200, headers: {} } });
    har.onResponseExtraInfo("s:proto", { headers: hostileExtraHeaders });
    har.onLoadingFinished("s:proto", {});

    const [entry] = har.toHAR().log.entries;
    expect(entry?.request.headers).toContainEqual({ name: "__proto__", value: "extra" });
    expect(entry?.request.headers).toContainEqual({ name: "constructor", value: "request" });
    expect(entry?.response.headers).toContainEqual({ name: "__proto__", value: "extra" });
  });

  test("filtered and failed requests do not leak stale extra headers into reused keys", () => {
    const har = createCdpHarRecorder({ urlFilter: "/api/" });
    har.onResponseExtraInfo("s:reuse", { headers: { "x-stale": "yes" } });
    har.onRequestWillBeSent("s:reuse", "tab-1", {
      request: { url: "http://x.test/app.js", method: "GET" },
    });
    har.onRequestWillBeSent("s:reuse", "tab-1", {
      request: { url: "http://x.test/api/a", method: "GET" },
    });
    har.onResponseReceived("s:reuse", { response: { status: 200, headers: {} } });
    har.onLoadingFinished("s:reuse", {});
    const [entry] = har.toHAR().log.entries;
    expect(entry?.response.headers.some((h) => h.name === "x-stale")).toBe(false);

    har.reset();
    har.onResponseExtraInfo("s:failed", { headers: { "x-stale": "yes" } });
    har.onRequestWillBeSent("s:failed", "tab-1", {
      request: { url: "http://x.test/api/fail", method: "GET" },
    });
    har.onLoadingFailed("s:failed", {});
    har.onRequestWillBeSent("s:failed", "tab-1", {
      request: { url: "http://x.test/api/retry", method: "GET" },
    });
    har.onResponseReceived("s:failed", { response: { status: 200, headers: {} } });
    har.onLoadingFinished("s:failed", {});
    const retry = har.toHAR().log.entries.at(-1);
    expect(retry?.response.headers.some((h) => h.name === "x-stale")).toBe(false);
  });
});

/** One GET with the given response; `body` is what `Network.getResponseBody` returns. */
async function recordOne(
  options: CdpHarOptions,
  response: CdpJsonObject,
  body?: CdpJsonObject,
  url = "http://x.test/data",
) {
  const har = createCdpHarRecorder(options);
  har.onRequestWillBeSent("s:1", "tab-1", {
    request: {
      url,
      method: "GET",
      headers: { Authorization: "Bearer t", Cookie: "sid=s3cr3t; theme=dark" },
    },
  });
  har.onResponseReceived("s:1", { response: { status: 200, headers: {}, ...response } });
  let fetched = 0;
  har.onLoadingFinished("s:1", { encodedDataLength: 10 }, () => {
    fetched++;
    return body
      ? Promise.resolve(body)
      : Promise.reject(new Error("No resource with given identifier"));
  });
  await har.flush();
  return { har: har.toHAR(), entry: har.toHAR().log.entries[0], fetched };
}

describe("CdpHarRecorder options", () => {
  test("embeds a text body by default and a binary body as base64", async () => {
    const json = await recordOne(
      {},
      { mimeType: "application/json" },
      { body: '{"ok":true}', base64Encoded: false },
    );
    expect(json.entry?.response.content).toEqual({
      size: 11,
      mimeType: "application/json",
      text: '{"ok":true}',
    });

    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255]).toString("base64");
    const bin = await recordOne({}, { mimeType: "image/png" }, { body: png, base64Encoded: true });
    expect(bin.entry?.response.content).toEqual({
      size: 6,
      mimeType: "image/png",
      text: png,
      encoding: "base64",
    });
  });

  test("maxBodyBytes cuts the decoded bytes, also for base64", async () => {
    const text = await recordOne(
      { maxBodyBytes: 4 },
      {},
      { body: "abcdefgh", base64Encoded: false },
    );
    expect(text.entry?.response.content).toMatchObject({
      size: 8,
      text: "abcd",
      comment: "truncated to 4 of 8 bytes",
    });

    const b64 = Buffer.from([1, 2, 3, 4, 5, 6]).toString("base64");
    const bin = await recordOne({ maxBodyBytes: 3 }, {}, { body: b64, base64Encoded: true });
    expect(Buffer.from(bin.entry?.response.content.text ?? "", "base64")).toEqual(
      Buffer.from([1, 2, 3]),
    );
    expect(bin.entry?.response.content.encoding).toBe("base64");
  });

  test('content: "omit" never fetches the body; a failed fetch leaves the entry without one', async () => {
    const omitted = await recordOne({ content: "omit" }, {}, { body: "x" });
    expect(omitted.fetched).toBe(0);
    expect(omitted.entry?.response.content.text).toBeUndefined();

    const evicted = await recordOne({}, {});
    expect(evicted.fetched).toBe(1);
    expect(evicted.entry?.response.content).toEqual({
      size: 10,
      mimeType: "application/octet-stream",
    });
  });

  test("urlFilter keeps matching requests only (substring, glob, RegExp)", async () => {
    for (const urlFilter of ["/api/", "**/api/*", /\/api\//]) {
      expect(
        (await recordOne({ urlFilter }, {}, undefined, "http://x.test/api/a")).entry,
      ).toBeDefined();
      expect(
        (await recordOne({ urlFilter }, {}, undefined, "http://x.test/app.js")).entry,
      ).toBeUndefined();
    }
  });

  test("redactHeaders hides header values and the cookie lists built from them", async () => {
    const { entry } = await recordOne(
      { redactHeaders: ["authorization", "COOKIE", "set-cookie"] },
      { headers: { "Set-Cookie": "sid=new; Path=/; HttpOnly\ntheme=light" } },
    );
    expect(entry?.request.headers).toContainEqual({ name: "Authorization", value: "[REDACTED]" });
    expect(entry?.request.headers).toContainEqual({ name: "Cookie", value: "[REDACTED]" });
    expect(entry?.request.cookies?.map((c) => [c.name, c.value])).toEqual([
      ["sid", "[REDACTED]"],
      ["theme", "[REDACTED]"],
    ]);
    expect(entry?.response.cookies).toEqual([
      { name: "sid", value: "[REDACTED]", path: "/", httpOnly: true },
      { name: "theme", value: "[REDACTED]" },
    ]);
  });

  test("parses Set-Cookie attributes and lines, and ignores unknown ones", async () => {
    const { entry } = await recordOne(
      {},
      {
        headers: {
          "set-cookie":
            "a=1; Domain=x.test; Path=/p; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Secure; SameSite=Lax; __proto__=x\nb=2=3",
        },
      },
    );
    expect(entry?.response.cookies).toEqual([
      {
        name: "a",
        value: "1",
        domain: "x.test",
        path: "/p",
        expires: "2026-10-21T07:28:00.000Z",
        secure: true,
        sameSite: "Lax",
      },
      { name: "b", value: "2=3" },
    ]);
    expect(entry?.request.cookies).toEqual([
      { name: "sid", value: "s3cr3t" },
      { name: "theme", value: "dark" },
    ]);
  });

  test("invalid maxBodyBytes values fall back to the default instead of corrupting text", async () => {
    for (const maxBodyBytes of [-1, Number.NaN]) {
      const result = await recordOne(
        { maxBodyBytes },
        {},
        { body: "abcdefgh", base64Encoded: false },
      );
      expect(result.entry?.response.content.text).toBe("abcdefgh");
      expect(result.entry?.response.content.comment).toBeUndefined();
    }
  });

  test("writeHar waits for bodies and writes HAR 1.2 JSON, creating the folder", async () => {
    const dir = await mkdtemp(join(tmpdir(), "spana-har-"));
    try {
      const har = createCdpHarRecorder();
      har.onRequestWillBeSent("s:1", "tab-1", {
        request: { url: "http://x.test/", method: "GET" },
      });
      har.onResponseReceived("s:1", { response: { status: 200, headers: {} } });
      har.onLoadingFinished("s:1", {}, () => Bun.sleep(20).then(() => ({ body: "late" })));
      const file = join(dir, "nested", "network.har");
      await har.writeHar(file);
      const written: HarFile = JSON.parse(await readFile(file, "utf8"));
      expect(written.log.version).toBe("1.2");
      expect(written.log.entries[0]?.response.content.text).toBe("late");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
