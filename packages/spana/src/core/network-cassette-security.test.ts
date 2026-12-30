import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uncheckedCast } from "./unchecked-generic.js";
import type {
  BrowserMockResponse,
  BrowserRoute,
  BrowserRouteHandler,
} from "../drivers/raw-driver.js";
import { attachNetworkCassette } from "./network-cassette.js";

function cassetteHarness() {
  let handler: BrowserRouteHandler | undefined;
  return {
    app: {
      route: async (_matcher: unknown, next: BrowserRouteHandler) => {
        handler = next;
      },
      unroute: async () => {},
    },
    handler: () => {
      if (!handler) throw new Error("route handler was not registered");
      return handler;
    },
  };
}

function fakeRoute(url: string, fetchedBody = "live") {
  const fulfilled: BrowserMockResponse[] = [];
  const aborted: Array<string | undefined> = [];
  const route = uncheckedCast<BrowserRoute>({
    request: () => ({
      url,
      method: "GET",
      headers: {},
      resourceType: "fetch",
      postData: () => null,
      postDataJSON: () => null,
    }),
    continue: async () => {},
    fallback: async () => {},
    abort: async (errorCode?: string) => {
      aborted.push(errorCode);
    },
    fulfill: async (response: BrowserMockResponse) => {
      fulfilled.push(response);
    },
    fetch: async () => ({
      url,
      status: 200,
      statusText: "OK",
      headers: { "content-type": "text/plain" },
      body: async () => fetchedBody,
    }),
  });
  return { route, fulfilled, aborted };
}

function tempCassetteDir() {
  const dir = mkdtempSync(join(tmpdir(), "spana-cassette-test-"));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("recorded cassette keys do not expose request URLs or credentials", async () => {
  const tmp = tempCassetteDir();
  try {
    const harness = cassetteHarness();
    const cassette = await attachNetworkCassette(
      harness.app,
      { mode: "record", match: "**/*", dir: tmp.dir },
      "flow",
    );
    const url = "https://user:password@example.test/api?token=secret";
    const exchange = fakeRoute(url);
    await harness.handler()(exchange.route);
    cassette.save();

    const files = readdirSync(tmp.dir);
    expect(files).toHaveLength(1);
    const raw = readFileSync(join(tmp.dir, files[0] ?? ""), "utf8");
    expect(raw).not.toContain("user:password");
    expect(raw).not.toContain("token=secret");
    expect(raw).not.toContain("example.test");
    const parsed: unknown = JSON.parse(raw);
    expect(JSON.stringify(parsed)).toMatch(/"key":"[0-9a-f]{64}"/);
  } finally {
    tmp.cleanup();
  }
});

function cassetteFilePath(dir: string, flowKey: string): string {
  const hash = createHash("sha256").update(flowKey).digest("hex").slice(0, 12);
  return join(dir, `flow-${hash}.json`);
}

test("hash-keyed cassettes written by record mode replay again", async () => {
  const tmp = tempCassetteDir();
  try {
    const url = "https://user:password@example.test/api?token=secret";
    const firstHarness = cassetteHarness();
    const recorder = await attachNetworkCassette(
      firstHarness.app,
      { mode: "record", match: "**/*", dir: tmp.dir },
      "flow",
    );
    await firstHarness.handler()(fakeRoute(url).route);
    recorder.save();

    const replayHarness = cassetteHarness();
    await attachNetworkCassette(
      replayHarness.app,
      { mode: "replay", match: "**/*", dir: tmp.dir },
      "flow",
    );
    const exchange = fakeRoute(url);
    await replayHarness.handler()(exchange.route);
    expect(exchange.fulfilled[0]?.body).toBe("live");
    expect(exchange.aborted).toHaveLength(0);
  } finally {
    tmp.cleanup();
  }
});

test("legacy raw-key cassettes still replay after keys are hashed", async () => {
  const tmp = tempCassetteDir();
  try {
    const url = "https://user:password@example.test/api?token=secret";
    writeFileSync(
      cassetteFilePath(tmp.dir, "flow"),
      JSON.stringify({
        version: 1,
        entries: [
          {
            key: `GET ${url} `,
            n: 0,
            status: 200,
            headers: { "content-type": "text/plain" },
            body: "saved",
          },
        ],
      }),
    );
    const harness = cassetteHarness();
    await attachNetworkCassette(
      harness.app,
      { mode: "replay", match: "**/*", dir: tmp.dir },
      "flow",
    );
    const exchange = fakeRoute(url);
    await harness.handler()(exchange.route);
    expect(exchange.fulfilled[0]?.body).toBe("saved");
    expect(exchange.aborted).toHaveLength(0);
  } finally {
    tmp.cleanup();
  }
});

test("corrupt cassette entries poison their request key", async () => {
  const tmp = tempCassetteDir();
  try {
    const url = "https://example.test/api";
    writeFileSync(
      cassetteFilePath(tmp.dir, "flow"),
      JSON.stringify({
        version: 1,
        entries: [
          { key: `GET ${url} `, n: 0, status: 99, headers: {}, body: "bad-status" },
          { key: `GET ${url} `, n: 1, status: 200, headers: {}, body: "later-valid" },
        ],
      }),
    );
    const harness = cassetteHarness();
    await attachNetworkCassette(
      harness.app,
      { mode: "replay", match: "**/*", dir: tmp.dir },
      "flow",
    );
    const exchange = fakeRoute(url);
    await harness.handler()(exchange.route);
    expect(exchange.fulfilled).toHaveLength(0);
    expect(exchange.aborted).toEqual(["failed"]);
  } finally {
    tmp.cleanup();
  }
});

test("auto mode replaces a poisoned request key instead of replaying a later response", async () => {
  const tmp = tempCassetteDir();
  try {
    const url = "https://example.test/api";
    writeFileSync(
      cassetteFilePath(tmp.dir, "flow"),
      JSON.stringify({
        version: 1,
        entries: [
          { key: `GET ${url} `, n: 0, status: 99, headers: {}, body: "bad-status" },
          { key: `GET ${url} `, n: 1, status: 200, headers: {}, body: "later-valid" },
        ],
      }),
    );
    const harness = cassetteHarness();
    const cassette = await attachNetworkCassette(
      harness.app,
      { mode: "auto", match: "**/*", dir: tmp.dir },
      "flow",
    );
    const exchange = fakeRoute(url, "replacement");
    await harness.handler()(exchange.route);
    expect(exchange.fulfilled[0]?.body).toBe("replacement");
    cassette.save();
    const raw = readFileSync(cassetteFilePath(tmp.dir, "flow"), "utf8");
    expect(raw).toContain("replacement");
    expect(raw).not.toContain("later-valid");
  } finally {
    tmp.cleanup();
  }
});

test("auto saves preserve valid responses for an unvisited corrupt key", async () => {
  const tmp = tempCassetteDir();
  try {
    const poisonedUrl = "https://example.test/poisoned";
    writeFileSync(
      cassetteFilePath(tmp.dir, "flow"),
      JSON.stringify({
        version: 1,
        entries: [
          { key: `GET ${poisonedUrl} `, n: 0, status: 99, headers: {}, body: "bad-status" },
          { key: `GET ${poisonedUrl} `, n: 1, status: 200, headers: {}, body: "still-valid" },
        ],
      }),
    );
    const harness = cassetteHarness();
    const cassette = await attachNetworkCassette(
      harness.app,
      { mode: "auto", match: "**/*", dir: tmp.dir },
      "flow",
    );
    await harness.handler()(fakeRoute("https://example.test/unrelated").route);
    cassette.save();
    const raw = readFileSync(cassetteFilePath(tmp.dir, "flow"), "utf8");
    expect(raw).toContain("still-valid");
  } finally {
    tmp.cleanup();
  }
});
