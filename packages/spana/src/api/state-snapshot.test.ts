import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import {
  acquireSnapshot,
  buildRestoreStateScript,
  CAPTURE_STATE_SCRIPT,
  STATE_SNAPSHOT_CODEC,
  stateSnapshots,
  type StateSnapshot,
} from "./state-snapshot.js";
import { isRecord } from "../core/type-guards.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { startSharedFlowQueueServer } from "../core/worker-pool.js";

const snapshot: StateSnapshot = {
  origin: "https://example.test",
  href: "https://example.test/entry",
  cookies: [],
  credentials: [],
  localStorage: {},
  sessionStorage: {},
  indexedDB: [],
};

interface SnapshotCodec {
  enc(value: unknown): unknown;
  dec(value: unknown): unknown;
}

function loadCodec(): SnapshotCodec {
  const codec: unknown = runInNewContext(`${STATE_SNAPSHOT_CODEC}; ({ enc, dec });`);
  if (
    !isRecord(codec) ||
    typeof codec["enc"] !== "function" ||
    typeof codec["dec"] !== "function"
  ) {
    throw new Error("snapshot codec did not initialize");
  }
  return uncheckedCast<SnapshotCodec>(codec);
}

function expectRecord(value: unknown, label = "value"): Record<string, unknown> {
  expect(isRecord(value)).toBe(true);
  if (!isRecord(value)) throw new Error(`Expected ${label} to be an object`);
  return value;
}

test("snapshot codec preserves own __proto__ keys through the wire encoding", () => {
  const codec = loadCodec();
  const source: Record<string, unknown> = { visible: true };
  Object.defineProperty(source, "__proto__", {
    value: { nested: "yes" },
    enumerable: true,
    writable: true,
    configurable: true,
  });

  const wire: unknown = JSON.parse(JSON.stringify(codec.enc(source)));
  const restored = expectRecord(codec.dec(wire), "restored snapshot value");
  expect(Object.hasOwn(restored, "__proto__")).toBe(true);
  expect(expectRecord(restored["__proto__"], "__proto__ value")["nested"]).toBe("yes");
  expect(restored["visible"]).toBe(true);
});

test("snapshot codec rejects cyclic values with a clear error", () => {
  const codec = loadCodec();
  const cyclic: Record<string, unknown> = {};
  cyclic["self"] = cyclic;
  expect(() => codec.enc(cyclic)).toThrow("cyclic");
});

function memoryStorage(entries: ReadonlyMap<string, string>) {
  return {
    get length() {
      return entries.size;
    },
    key: (index: number) => [...entries.keys()][index] ?? null,
    getItem: (key: string) => entries.get(key) ?? null,
  };
}

test("snapshot codec round-trips bigint values through the wire encoding", () => {
  const codec = loadCodec();
  const wire: unknown = JSON.parse(JSON.stringify(codec.enc({ count: 9007199254740993n })));
  const restored = expectRecord(codec.dec(wire), "restored bigint value");
  expect(restored["count"]).toBe(9007199254740993n);
});

test("snapshot codec round-trips regular expressions", () => {
  const result: unknown = runInNewContext(`${STATE_SNAPSHOT_CODEC}; (() => {
    const wire = JSON.parse(JSON.stringify(enc(/a+b/gi)));
    const restored = dec(wire);
    return Object.prototype.toString.call(restored) + ":" + restored.source + ":" + restored.flags;
  })()`);
  expect(result).toBe("[object RegExp]:a+b:gi");
});

test("snapshot codec round-trips invalid dates", () => {
  const result: unknown = runInNewContext(`${STATE_SNAPSHOT_CODEC}; (() => {
    const wire = JSON.parse(JSON.stringify(enc(new Date(Number.NaN))));
    const restored = dec(wire);
    return Object.prototype.toString.call(restored) + ":" + restored.getTime();
  })()`);
  expect(result).toBe("[object Date]:NaN");
});

function mutableMemoryStorage() {
  const entries = new Map<string, string>();
  return {
    entries,
    storage: {
      get length() {
        return entries.size;
      },
      key: (index: number) => [...entries.keys()][index] ?? null,
      getItem: (key: string) => entries.get(key) ?? null,
      clear: () => entries.clear(),
      setItem: (key: string, value: string) => entries.set(key, value),
    },
  };
}

function encodeSnapshotKey(key: string): string {
  const encoded: unknown = runInNewContext(
    `${STATE_SNAPSHOT_CODEC}; keyEnc(${JSON.stringify(key)});`,
  );
  if (typeof encoded !== "string") throw new Error("snapshot key encoding did not initialize");
  return encoded;
}

test("restore preserves own __proto__ storage keys", async () => {
  const localStorage: Record<string, string> = {
    [encodeSnapshotKey("__proto__")]: "local-value",
  };
  const local = mutableMemoryStorage();
  const session = mutableMemoryStorage();
  const script = buildRestoreStateScript({
    ...snapshot,
    localStorage,
    sessionStorage: {},
    indexedDB: [],
  });
  await uncheckedCast<Promise<unknown>>(
    runInNewContext(script, {
      indexedDB: {},
      localStorage: local.storage,
      sessionStorage: session.storage,
      location: { href: "https://example.test/entry", origin: "https://example.test" },
    }),
  );
  expect(local.entries.get("__proto__")).toBe("local-value");
});

function stripProtoKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripProtoKeys);
  if (!isRecord(value)) return value;
  const stripped: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (key === "__proto__") continue;
    Object.defineProperty(stripped, key, {
      value: stripProtoKeys(value[key]),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return stripped;
}

test("captured storage keys survive transports that strip __proto__", async () => {
  const localEntries = new Map([
    ["__proto__", "local-value"],
    ["plain", "plain-value"],
    ["", "empty-key"],
    ["unicode-é-🚀", "unicode-value"],
  ]);
  const capturedPromise = uncheckedCast<Promise<unknown>>(
    runInNewContext(CAPTURE_STATE_SCRIPT, {
      indexedDB: { databases: async () => [] },
      localStorage: memoryStorage(localEntries),
      sessionStorage: memoryStorage(new Map()),
      location: { href: "https://example.test/entry", origin: "https://example.test" },
    }),
  );
  const transported = expectRecord(
    stripProtoKeys(await capturedPromise),
    "transported captured state",
  );
  const local = mutableMemoryStorage();
  const session = mutableMemoryStorage();
  const restored = buildRestoreStateScript({
    ...snapshot,
    localStorage: uncheckedCast<Record<string, string>>(transported["localStorage"]),
    sessionStorage: {},
    indexedDB: [],
  });
  await uncheckedCast<Promise<unknown>>(
    runInNewContext(restored, {
      indexedDB: {},
      localStorage: local.storage,
      sessionStorage: session.storage,
      location: { href: "https://example.test/entry", origin: "https://example.test" },
    }),
  );
  expect(local.entries.get("__proto__")).toBe("local-value");
  expect(local.entries.get("plain")).toBe("plain-value");
  expect(local.entries.get("")).toBe("empty-key");
  expect(local.entries.get("unicode-é-🚀")).toBe("unicode-value");
});

test("capture encodes own __proto__ storage keys for transport", async () => {
  const localEntries = new Map([["__proto__", "local-value"]]);
  const sessionEntries = new Map([["__proto__", "session-value"]]);
  const capturedPromise = uncheckedCast<Promise<unknown>>(
    runInNewContext(CAPTURE_STATE_SCRIPT, {
      indexedDB: { databases: async () => [] },
      localStorage: memoryStorage(localEntries),
      sessionStorage: memoryStorage(sessionEntries),
      location: { href: "https://example.test/entry", origin: "https://example.test" },
    }),
  );
  const captured = expectRecord(await capturedPromise, "captured state");
  const local = expectRecord(captured["localStorage"], "localStorage capture");
  const session = expectRecord(captured["sessionStorage"], "sessionStorage capture");
  expect(Object.hasOwn(local, "__proto__")).toBe(false);
  expect(local[encodeSnapshotKey("__proto__")]).toBe("local-value");
  expect(Object.hasOwn(session, "__proto__")).toBe(false);
  expect(session[encodeSnapshotKey("__proto__")]).toBe("session-value");
});

test("simultaneous cold starts and failure retries have one setup owner", async () => {
  const key = "cold-start";
  let attempts = 0;
  const capture = async () => {
    attempts++;
    if (attempts === 1) throw new Error("setup failed");
    return snapshot;
  };
  try {
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () => acquireSnapshot(key, capture)),
    );
    expect(attempts).toBe(2);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(results.filter((r) => r.status === "fulfilled" && r.value === "created")).toHaveLength(
      1,
    );
    expect(results.filter((r) => r.status === "fulfilled" && r.value === snapshot)).toHaveLength(
      18,
    );
  } finally {
    stateSnapshots.delete(key);
  }
});

test("restore sends only storage and origin to the document", () => {
  const script = buildRestoreStateScript(snapshot);
  expect(script).not.toContain(snapshot.href);
  expect(script).not.toContain('"credentials"');
  expect(script).not.toContain('"cookies"');
  expect(script).toContain(snapshot.origin);
});

test("two processes on one shared queue run setup once and the second restores it", async () => {
  const queue = await startSharedFlowQueueServer(["f1"]);
  const saved = process.env["SPANA_QUEUE_URL"];
  process.env["SPANA_QUEUE_URL"] = queue.url;
  const key = "cross-process";
  let captures = 0;
  const capture = async () => {
    captures++;
    return snapshot;
  };
  try {
    expect(await acquireSnapshot(key, capture)).toBe("created");
    // Another process: its own map is empty, so the answer comes from the queue.
    stateSnapshots.delete(key);
    expect(await acquireSnapshot(key, capture)).toEqual(snapshot);
    expect(captures).toBe(1);
  } finally {
    stateSnapshots.delete(key);
    if (saved === undefined) delete process.env["SPANA_QUEUE_URL"];
    else process.env["SPANA_QUEUE_URL"] = saved;
    await queue.close();
  }
});
