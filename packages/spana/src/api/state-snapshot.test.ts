import { expect, test } from "bun:test";
import {
  acquireSnapshot,
  buildRestoreStateScript,
  stateSnapshots,
  type StateSnapshot,
} from "./state-snapshot.js";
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
