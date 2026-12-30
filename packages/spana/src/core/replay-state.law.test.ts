import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import * as fc from "fast-check";
import type { PromiseApp } from "../api/app.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { changedControls, checkReplayEnd, readReplayState } from "./replay-state.js";
import { uncheckedCast } from "./unchecked-generic.js";

test("a control is a replay witness exactly when new in the final state", () => {
  fc.assert(
    fc.property(fc.array(fc.string()), fc.array(fc.string()), (before, after) => {
      const changes = changedControls({ controls: before }, { controls: after });
      expect(changes).toEqual([...new Set(after)].filter((value) => !before.includes(value)));
      expect(changedControls({ controls: after }, { controls: after })).toEqual([]);
    }),
  );
});

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const app = (evaluated: unknown, url = "", evaluateFails = false, urlFails = false): PromiseApp =>
  uncheckedCast<PromiseApp>({
    evaluate: async () => {
      if (evaluateFails) throw new Error("navigation destroyed execution context");
      return evaluated;
    },
    url: async () => {
      if (urlFails) throw new Error("url unavailable during navigation");
      return url;
    },
  });
const upper = (text: string) => text.toUpperCase();

test("valid page data is normalized, hashed, and non-string controls are dropped", async () => {
  const state = await readReplayState(
    app({ route: "/feed#frag?secret=1", controls: ["button:Save", 7, null, "link:Open"] }),
    upper,
  );
  expect(state).toEqual({
    route: hash("/FEED#FRAG?SECRET=1"),
    controls: [hash("BUTTON:SAVE"), hash("LINK:OPEN")],
  });
});

test("malformed page data falls back to the queryless URL and empty page data has no route", async () => {
  for (const raw of [
    undefined,
    null,
    [],
    {},
    { route: 3, controls: [] },
    { route: "/x", controls: "no" },
  ]) {
    const state = await readReplayState(app(raw, "https://example.test/app?q=secret#top"), upper);
    expect(state).toEqual({ route: hash("HTTPS://EXAMPLE.TEST/APP"), controls: [] });
  }
  expect(await readReplayState(app(undefined, ""), upper)).toEqual({ controls: [] });
  expect(await readReplayState(app(undefined, "", true), upper)).toEqual({ controls: [] });
  expect(
    await readReplayState(app(undefined, "https://example.test/x", false, true), upper),
  ).toEqual({
    controls: [],
  });
});

test("checkReplayEnd is vacuous without expectations and resolves when a recorded control appears", async () => {
  let reads = 0;
  await checkReplayEnd(
    async () => {
      reads++;
      throw new Error("must not read");
    },
    { controls: [] },
    [],
  );
  expect(reads).toBe(0);
  await checkReplayEnd(
    async () => ({ controls: ["before", "after", "other"] }),
    { controls: ["before"] },
    ["after", "missing"],
    0,
  );
});

test("checkReplayEnd fails with its contract message when no recorded control appears", async () => {
  const error = await rejectionOf(
    checkReplayEnd(
      async () => ({ controls: ["before"] }),
      { controls: ["before"] },
      ["after"],
      -1500,
    ),
  );
  expect(error).toBe("Replay did not produce a recorded control change");
});
