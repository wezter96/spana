import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BrowserMockResponse,
  BrowserRequestInfo,
  BrowserRoute,
  BrowserRouteHandler,
} from "../drivers/raw-driver.js";
import { uncheckedCast } from "./unchecked-generic.js";
import { attachNetworkCassette } from "./network-cassette.js";

type RouteAction =
  | { type: "continue" }
  | { type: "fallback" }
  | { type: "abort"; errorCode: string | undefined }
  | { type: "fulfill"; response: BrowserMockResponse }
  | { type: "fetch" };

interface FakeRouteOptions {
  readonly method?: string;
  readonly url?: string;
  readonly postData?: string | null;
  readonly resourceType?: string;
  readonly response: {
    readonly status: number;
    readonly headers: Record<string, string>;
    readonly body?: string;
    readonly bytes?: Uint8Array;
  };
}

function fakeRoute(options: FakeRouteOptions): { route: BrowserRoute; actions: RouteAction[] } {
  const actions: RouteAction[] = [];
  const method = options.method ?? "GET";
  const url = options.url ?? "https://api.test/items";
  const postData = options.postData ?? null;
  const route: BrowserRoute = {
    request: () => ({
      url,
      method,
      headers: {},
      ...uncheckedCast<Partial<ReturnType<BrowserRoute["request"]>>>(
        options.resourceType === undefined ? {} : { resourceType: options.resourceType },
      ),
      postData: () => postData,
      postDataJSON: uncheckedCast<BrowserRequestInfo["postDataJSON"]>(() => {
        if (postData === null) return null;
        try {
          return uncheckedCast<unknown>(JSON.parse(postData));
        } catch {
          return null;
        }
      }),
    }),
    continue: async () => {
      actions.push({ type: "continue" });
    },
    fallback: async () => {
      actions.push({ type: "fallback" });
    },
    abort: async (errorCode) => {
      actions.push({ type: "abort", errorCode });
    },
    fulfill: async (response) => {
      actions.push({ type: "fulfill", response });
    },
    fetch: async () => {
      actions.push({ type: "fetch" });
      return {
        url,
        status: options.response.status,
        statusText: "OK",
        headers: options.response.headers,
        method,
        ...uncheckedCast<Partial<Awaited<ReturnType<BrowserRoute["fetch"]>>>>(
          options.response.body === undefined
            ? {}
            : { body: async () => options.response.body ?? "" },
        ),
        ...uncheckedCast<Partial<Awaited<ReturnType<BrowserRoute["fetch"]>>>>(
          options.response.bytes === undefined
            ? {}
            : { bodyBytes: async () => options.response.bytes ?? new Uint8Array() },
        ),
      };
    },
  };
  return { route, actions };
}

function fakeApp(): {
  route: (matcher: string | RegExp, handler: BrowserRouteHandler) => Promise<void>;
  unroute: (matcher: string | RegExp, handler?: BrowserRouteHandler) => Promise<void>;
  handlers: BrowserRouteHandler[];
  unrouted: BrowserRouteHandler[];
} {
  const handlers: BrowserRouteHandler[] = [];
  const unrouted: BrowserRouteHandler[] = [];
  return {
    handlers,
    unrouted,
    route: async (_matcher, handler) => {
      handlers.push(handler);
    },
    unroute: async (_matcher, handler) => {
      if (handler) unrouted.push(handler);
    },
  };
}

function cassetteFiles(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.endsWith(".json"));
}

function cassetteJson(dir: string): {
  version: number;
  entries: Array<Record<string, unknown>>;
} {
  const files = cassetteFiles(dir);
  expect(files).toHaveLength(1);
  return uncheckedCast<{ version: number; entries: Array<Record<string, unknown>> }>(
    JSON.parse(readFileSync(join(dir, files[0] ?? ""), "utf8")),
  );
}

async function attach(mode: "record" | "replay" | "auto", dir: string) {
  const app = fakeApp();
  const cassette = await attachNetworkCassette(
    app,
    { mode, match: "**/api/**", dir },
    "flow/with unsafe:chars",
    dir,
  );
  const handler = app.handlers[0];
  if (!handler) throw new Error("route handler was not registered");
  return { app, cassette, handler };
}

describe("network cassette contracts", () => {
  test("saves responses without credentials while preserving them for the page", async () => {
    const root = mkdtempSync(join(tmpdir(), "spana-cassette-test-"));
    try {
      const dir = join(root, "cassettes");
      const { cassette, handler } = await attach("record", dir);
      const { route, actions } = fakeRoute({
        method: "post",
        url: "https://api.test/items?x=1",
        postData: '{"q":1}',
        response: {
          status: 201,
          headers: {
            "content-type": "application/json",
            "set-cookie": "session=secret",
            authorization: "Bearer secret",
            "x-api-key": "secret",
            "proxy-authorization": "proxy-secret",
            "www-authenticate": "auth-challenge",
            "proxy-authenticate": "proxy-challenge",
            "x-auth-token": "auth-secret",
            "x-csrf-token": "csrf-secret",
            "content-length": "12",
            "content-encoding": "gzip",
            "transfer-encoding": "chunked",
            connection: "keep-alive",
            "x-safe": "yes",
          },
          body: '{"ok":true}',
        },
      });

      await handler(route);
      expect(actions).toEqual([
        { type: "fetch" },
        {
          type: "fulfill",
          response: {
            status: 201,
            headers: {
              "content-type": "application/json",
              "set-cookie": "session=secret",
              authorization: "Bearer secret",
              "x-api-key": "secret",
              "proxy-authorization": "proxy-secret",
              "www-authenticate": "auth-challenge",
              "proxy-authenticate": "proxy-challenge",
              "x-auth-token": "auth-secret",
              "x-csrf-token": "csrf-secret",
              "x-safe": "yes",
            },
            body: '{"ok":true}',
          },
        },
      ]);
      expect(cassette.stats).toEqual({ replayed: 0, recorded: 1, missed: [] });

      cassette.save();
      const file = cassetteJson(dir);
      expect(file.version).toBe(1);
      expect(file.entries).toHaveLength(1);
      const entry = file.entries[0] ?? {};
      expect(entry["n"]).toBe(0);
      expect(entry["status"]).toBe(201);
      expect(entry["body"]).toBe('{"ok":true}');
      expect(entry["headers"]).toEqual({ "content-type": "application/json", "x-safe": "yes" });
      expect(String(entry["key"])).toMatch(/^[a-f0-9]{64}$/);
      expect(JSON.stringify(file)).not.toContain("api.test");
      expect(JSON.stringify(file)).not.toContain("secret");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("records binary bodies as base64 and continues direct-CDP routes unchanged", async () => {
    const root = mkdtempSync(join(tmpdir(), "spana-cassette-test-"));
    try {
      const dir = join(root, "cassettes");
      const { cassette, handler } = await attach("record", dir);
      const bytes = new Uint8Array([0, 1, 2, 250, 255]);
      const { route, actions } = fakeRoute({
        response: {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
          bytes,
        },
      });

      await handler(route);
      expect(actions).toEqual([{ type: "fetch" }, { type: "continue" }]);
      cassette.save();
      const [entry] = cassetteJson(dir).entries;
      expect(entry?.["base64"]).toBe(true);
      expect(entry?.["body"]).toBe(Buffer.from(bytes).toString("base64"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("replays binary cassette bodies as base64 without decoding them as text", async () => {
    const root = mkdtempSync(join(tmpdir(), "spana-cassette-test-"));
    try {
      const dir = join(root, "cassettes");
      const bytes = new Uint8Array([0, 1, 250, 255]);
      const recording = await attach("record", dir);
      const { route } = fakeRoute({
        response: {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
          bytes,
        },
      });
      await recording.handler(route);
      recording.cassette.save();

      const replay = await attach("replay", dir);
      const hit = fakeRoute({
        response: { status: 500, headers: {}, body: "unused" },
      });
      await replay.handler(hit.route);
      expect(hit.actions).toEqual([
        {
          type: "fulfill",
          response: {
            status: 200,
            headers: { "content-type": "application/octet-stream" },
            bodyBase64: Buffer.from(bytes).toString("base64"),
          },
        },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("keeps text responses textual when direct CDP also exposes bytes", async () => {
    const root = mkdtempSync(join(tmpdir(), "spana-cassette-test-"));
    try {
      const dir = join(root, "cassettes");
      const recording = await attach("record", dir);
      const { route } = fakeRoute({
        response: {
          status: 200,
          headers: { "content-type": "application/json" },
          body: '{"ok":true}',
          bytes: new Uint8Array([123, 125]),
        },
      });
      await recording.handler(route);
      recording.cassette.save();
      const [entry] = cassetteJson(dir).entries;
      expect(entry?.["body"]).toBe('{"ok":true}');
      expect(entry?.["base64"]).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("replays boundary statuses 100 and 999 but not statuses outside them", async () => {
    const root = mkdtempSync(join(tmpdir(), "spana-cassette-test-"));
    try {
      const dir = join(root, "cassettes");
      const recording = await attach("record", dir);
      for (const status of [100, 999]) {
        const { route } = fakeRoute({
          response: { status, headers: { "content-type": "text/plain" }, body: `status-${status}` },
        });
        await recording.handler(route);
      }
      recording.cassette.save();

      const replay = await attach("replay", dir);
      const statuses: number[] = [];
      for (let index = 0; index < 2; index += 1) {
        const { route, actions } = fakeRoute({
          response: { status: 500, headers: {}, body: "unused" },
        });
        await replay.handler(route);
        const fulfill = actions.find((action) => action.type === "fulfill");
        statuses.push(fulfill?.type === "fulfill" ? (fulfill.response.status ?? 0) : 0);
      }
      expect(statuses).toEqual([100, 999]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("replays repeated request keys by occurrence and then reuses the last hit", async () => {
    const root = mkdtempSync(join(tmpdir(), "spana-cassette-test-"));
    try {
      const dir = join(root, "cassettes");
      const recording = await attach("record", dir);
      for (const body of ["first", "second"]) {
        const { route } = fakeRoute({
          response: {
            status: 200,
            headers: { "content-type": "text/plain" },
            body,
          },
        });
        await recording.handler(route);
      }
      recording.cassette.save();

      const replay = await attach("replay", dir);
      const bodies: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const { route, actions } = fakeRoute({
          response: { status: 500, headers: {}, body: "unused" },
        });
        await replay.handler(route);
        const fulfill = actions.find((action) => action.type === "fulfill");
        if (fulfill?.type === "fulfill") bodies.push(fulfill.response.body ?? "");
      }
      expect(bodies).toEqual(["first", "second", "second"]);
      expect(replay.cassette.stats).toEqual({ replayed: 3, recorded: 0, missed: [] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("replays out-of-order persisted occurrence entries by their occurrence number", async () => {
    const root = mkdtempSync(join(tmpdir(), "spana-cassette-test-"));
    try {
      const dir = join(root, "cassettes");
      const recording = await attach("record", dir);
      for (const body of ["first", "second"]) {
        const { route } = fakeRoute({
          response: { status: 200, headers: { "content-type": "text/plain" }, body },
        });
        await recording.handler(route);
      }
      recording.cassette.save();
      const fileName = cassetteFiles(dir)[0] ?? "";
      const parsed = cassetteJson(dir);
      parsed.entries.reverse();
      writeFileSync(join(dir, fileName), JSON.stringify(parsed), "utf8");

      const replay = await attach("replay", dir);
      const hit = fakeRoute({
        response: { status: 500, headers: {}, body: "unused" },
      });
      await replay.handler(hit.route);
      const fulfill = hit.actions.find((action) => action.type === "fulfill");
      expect(fulfill?.type === "fulfill" ? fulfill.response.body : undefined).toBe("first");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("auto mode merges existing replay entries with newly recorded keys", async () => {
    const root = mkdtempSync(join(tmpdir(), "spana-cassette-test-"));
    try {
      const dir = join(root, "cassettes");
      const recording = await attach("record", dir);
      const first = fakeRoute({
        response: { status: 200, headers: { "content-type": "text/plain" }, body: "existing" },
      });
      await recording.handler(first.route);
      recording.cassette.save();

      const auto = await attach("auto", dir);
      const replayed = fakeRoute({
        response: { status: 500, headers: {}, body: "unused" },
      });
      await auto.handler(replayed.route);
      const fresh = fakeRoute({
        url: "https://api.test/new",
        response: { status: 201, headers: { "content-type": "text/plain" }, body: "fresh" },
      });
      await auto.handler(fresh.route);
      auto.cassette.save();

      expect(auto.cassette.stats).toEqual({ replayed: 1, recorded: 1, missed: [] });
      expect(cassetteJson(dir).entries).toHaveLength(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("law: occurrence replay returns each recorded body in order and then repeats the last", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.stringMatching(/^[a-z0-9]{1,12}$/), { minLength: 1, maxLength: 4 }),
        fc.integer({ min: 0, max: 2 }),
        async (bodies, extraPolls) => {
          const root = mkdtempSync(join(tmpdir(), "spana-cassette-law-"));
          try {
            const dir = join(root, "cassettes");
            const recording = await attach("record", dir);
            for (const body of bodies) {
              const { route } = fakeRoute({
                response: { status: 200, headers: { "content-type": "text/plain" }, body },
              });
              await recording.handler(route);
            }
            recording.cassette.save();

            const replay = await attach("replay", dir);
            const replayed: string[] = [];
            for (let index = 0; index < bodies.length + extraPolls; index += 1) {
              const { route, actions } = fakeRoute({
                response: { status: 500, headers: {}, body: "unused" },
              });
              await replay.handler(route);
              const fulfill = actions.find((action) => action.type === "fulfill");
              replayed.push(fulfill?.type === "fulfill" ? (fulfill.response.body ?? "") : "");
            }
            const tail = Array.from({ length: extraPolls }, () => bodies[bodies.length - 1] ?? "");
            expect(replayed).toEqual([...bodies, ...tail]);
          } finally {
            rmSync(root, { recursive: true, force: true });
          }
        },
      ),
    );
  });

  test("aborts strict replay misses, ignores documents, and detaches exactly", async () => {
    const root = mkdtempSync(join(tmpdir(), "spana-cassette-test-"));
    try {
      const dir = join(root, "cassettes");
      const { app, cassette, handler } = await attach("replay", dir);
      const miss = fakeRoute({
        url: "https://api.test/missing",
        response: { status: 200, headers: {}, body: "unused" },
      });
      await handler(miss.route);
      expect(miss.actions).toEqual([{ type: "abort", errorCode: "failed" }]);
      expect(cassette.stats.missed).toEqual(["GET https://api.test/missing "]);

      const document = fakeRoute({
        resourceType: "document",
        response: { status: 200, headers: {}, body: "unused" },
      });
      await handler(document.route);
      expect(document.actions).toEqual([{ type: "fallback" }]);

      const xhr = fakeRoute({
        resourceType: "XHR",
        url: "https://api.test/xhr-miss",
        response: { status: 200, headers: {}, body: "unused" },
      });
      await handler(xhr.route);
      expect(xhr.actions).toEqual([{ type: "abort", errorCode: "failed" }]);

      await cassette.detach();
      expect(app.unrouted).toHaveLength(1);
      cassette.save();
      expect(existsSync(dir)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("malformed or future-version cassette files are ignored and recorded again", async () => {
    const root = mkdtempSync(join(tmpdir(), "spana-cassette-test-"));
    try {
      const dir = join(root, "cassettes");
      const seed = await attach("record", dir);
      const seedRoute = fakeRoute({
        response: { status: 200, headers: { "content-type": "text/plain" }, body: "seed" },
      });
      await seed.handler(seedRoute.route);
      seed.cassette.save();
      const fileName = cassetteFiles(dir)[0] ?? "";

      writeFileSync(join(dir, fileName), "not json", "utf8");
      const malformed = await attach("auto", dir);
      const malformedLive = fakeRoute({
        response: { status: 200, headers: { "content-type": "text/plain" }, body: "live" },
      });
      await malformed.handler(malformedLive.route);
      expect(malformedLive.actions.map((action) => action.type)).toEqual(["fetch", "fulfill"]);
      expect(malformed.cassette.stats).toEqual({ replayed: 0, recorded: 1, missed: [] });

      const newer = JSON.stringify({ version: 2, entries: [] });
      writeFileSync(join(dir, fileName), newer, "utf8");
      const auto = await attach("auto", dir);
      const live = fakeRoute({
        response: { status: 200, headers: { "content-type": "text/plain" }, body: "live" },
      });
      await auto.handler(live.route);
      auto.cassette.save();
      expect(readFileSync(join(dir, fileName), "utf8")).toBe(newer);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("corrupt cassette entries are ignored while valid entries remain replayable", async () => {
    const root = mkdtempSync(join(tmpdir(), "spana-cassette-test-"));
    try {
      const dir = join(root, "cassettes");
      const recording = await attach("record", dir);
      const { route } = fakeRoute({
        response: { status: 200, headers: { "content-type": "text/plain" }, body: "valid" },
      });
      await recording.handler(route);
      recording.cassette.save();

      const fileName = cassetteFiles(dir)[0] ?? "";
      const parsed = cassetteJson(dir);
      parsed.entries.unshift({ key: "bad", n: "not-a-number" });
      writeFileSync(join(dir, fileName), JSON.stringify(parsed), "utf8");

      const replay = await attach("replay", dir);
      const hit = fakeRoute({
        response: { status: 500, headers: {}, body: "unused" },
      });
      await replay.handler(hit.route);
      expect(hit.actions).toEqual([
        {
          type: "fulfill",
          response: {
            status: 200,
            headers: { "content-type": "text/plain" },
            body: "valid",
          },
        },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
