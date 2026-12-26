import { test, expect } from "bun:test";
import * as fc from "fast-check";
import { changedControls } from "./replay-state.js";

test("a control is a replay witness exactly when new in the final state", () => {
  fc.assert(
    fc.property(fc.array(fc.string()), fc.array(fc.string()), (before, after) => {
      const changes = changedControls({ controls: before }, { controls: after });
      expect(changes).toEqual([...new Set(after)].filter((value) => !before.includes(value)));
      expect(changedControls({ controls: after }, { controls: after })).toEqual([]);
    }),
  );
});
