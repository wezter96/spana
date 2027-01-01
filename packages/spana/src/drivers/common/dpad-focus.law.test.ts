import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import type { Bounds, Element } from "../../schemas/element.js";
import { rejectionOf } from "../../testing/rejection-of.js";
import {
  chooseDpadDirection,
  findFocusedElement,
  focusUntilMatch,
  navigateFocusAndSelect,
  type DpadDirection,
} from "./dpad-focus.js";

const box = (x: number, y: number, width = 10, height = 10): Bounds => ({ x, y, width, height });
function el(overrides: Partial<Element> = {}): Element {
  return { bounds: box(0, 0), children: [], ...overrides };
}
function directionOracle(from: Bounds, x: number, y: number, tolerance: number) {
  const dx = x - (from.x + from.width / 2);
  const dy = y - (from.y + from.height / 2);
  if (Math.abs(dx) <= tolerance && Math.abs(dy) <= tolerance) return null;
  return Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? "right" : "left") : dy > 0 ? "down" : "up";
}

describe("D-pad focus laws", () => {
  test("chooseDpadDirection follows inclusive tolerance and horizontal tie boundaries", () => {
    const cases: Array<[number, number, DpadDirection | null]> = [
      [13, 5, null],
      [13, 13, null],
      [14, 5, "right"],
      [-4, 5, "left"],
      [5, 14, "down"],
      [5, -4, "up"],
      [14, 14, "right"],
      [-4, 14, "left"],
    ];
    for (const [x, y, expected] of cases) {
      expect(chooseDpadDirection(box(0, 0), x, y)).toBe(expected);
    }
  });

  test("chooseDpadDirection matches a finite oracle and rejects non-finite movement", () => {
    const finite = fc.double({ min: -500, max: 500, noNaN: true, noDefaultInfinity: true });
    fc.assert(
      fc.property(
        fc.record({ x: finite, y: finite, width: finite, height: finite }),
        finite,
        finite,
        fc.double({ min: 0, max: 100, noNaN: true }),
        (from, x, y, tolerance) => {
          expect(chooseDpadDirection(from, x, y, tolerance)).toBe(
            directionOracle(from, x, y, tolerance),
          );
        },
      ),
    );
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(chooseDpadDirection(box(0, 0), bad, 0)).toBeNull();
      expect(chooseDpadDirection(box(0, 0), 0, bad)).toBeNull();
    }
    for (const badTolerance of [-1, Number.NaN, Number.NEGATIVE_INFINITY]) {
      expect(chooseDpadDirection(box(0, 0), 5, 5, badTolerance)).toBeNull();
      expect(chooseDpadDirection(box(0, 0), 100, 5, badTolerance)).toBeNull();
    }
    expect(chooseDpadDirection(box(0, 0), 5, 5, 0)).toBeNull();
    expect(chooseDpadDirection(box(0, 0), 6, 5, 0)).toBe("right");
  });

  test("findFocusedElement is depth-first and terminates on cyclic malformed trees", () => {
    const root = el({ id: "root" });
    const cyclic = el({ id: "cyclic" });
    const focused = el({ id: "focused", focused: true });
    Object.assign(cyclic, { children: [root] });
    Object.assign(root, { children: [cyclic, focused] });
    expect(findFocusedElement(root)).toBe(focused);
    const first = el({ id: "first", focused: true });
    const second = el({ id: "second", focused: true });
    expect(findFocusedElement(el({ children: [first, second] }))).toBe(first);
    expect(findFocusedElement(el({ children: [el()] }))).toBeNull();
    expect(findFocusedElement(el({ children: undefined }))).toBeNull();
  });

  test("target containment uses inclusive edges on large bounds and rejects outside points", async () => {
    const outcome = async (x: number, y: number) => {
      let moves = 0;
      const result = await navigateFocusAndSelect(
        {
          dumpTree: () => Promise.resolve(el({ focused: true, bounds: box(10, 20, 100, 100) })),
          move: () => {
            moves += 1;
            return Promise.resolve();
          },
          select: () => Promise.resolve(),
        },
        x,
        y,
      );
      return { result, moves };
    };
    for (const point of [
      [10, 70],
      [110, 70],
      [60, 20],
      [60, 120],
    ]) {
      expect(await outcome(point[0] ?? 0, point[1] ?? 0)).toEqual({
        result: { steps: 0, reached: true },
        moves: 0,
      });
    }
    for (const point of [
      [9, 70],
      [111, 70],
      [60, 19],
      [60, 121],
    ]) {
      expect(await outcome(point[0] ?? 0, point[1] ?? 0)).toEqual({
        result: { steps: 1, reached: false },
        moves: 1,
      });
    }
  });

  test("navigateFocusAndSelect moves toward the target, then selects once inside", async () => {
    let x = 0;
    const moves: DpadDirection[] = [];
    let selects = 0;
    const result = await navigateFocusAndSelect(
      {
        dumpTree: () => Promise.resolve(el({ focused: true, bounds: box(x, 0) })),
        move: (direction) => {
          moves.push(direction);
          x += direction === "right" ? 20 : -20;
          return Promise.resolve();
        },
        select: () => {
          selects += 1;
          return Promise.resolve();
        },
      },
      25,
      5,
    );
    expect(result).toEqual({ steps: 1, reached: true });
    expect(moves).toEqual(["right"]);
    expect(selects).toBe(1);
  });

  test("navigateFocusAndSelect handles already-aligned, missing-focus, stall, and max-step exits", async () => {
    const run = (tree: Element, maxSteps?: number) => {
      const calls: string[] = [];
      return navigateFocusAndSelect(
        {
          dumpTree: () => Promise.resolve(tree),
          move: (direction) => {
            calls.push(direction);
            return Promise.resolve();
          },
          select: () => {
            calls.push("select");
            return Promise.resolve();
          },
          maxSteps,
        },
        25,
        5,
      ).then((result) => ({ result, calls }));
    };
    expect(await run(el({ focused: true, bounds: box(20, 0) }))).toEqual({
      result: { steps: 0, reached: true },
      calls: ["select"],
    });
    expect(await run(el())).toEqual({ result: { steps: 0, reached: false }, calls: ["select"] });
    expect(await run(el({ focused: true }), 12)).toEqual({
      result: { steps: 1, reached: false },
      calls: ["right", "select"],
    });
    expect(await run(el({ focused: true }), 1)).toEqual({
      result: { steps: 1, reached: false },
      calls: ["right", "select"],
    });
    const aligned = await navigateFocusAndSelect(
      {
        dumpTree: () => Promise.resolve(el({ focused: true, bounds: box(0, 0) })),
        move: () => Promise.reject(new Error("must not move")),
        select: () => Promise.resolve(),
      },
      13,
      5,
    );
    expect(aligned).toEqual({ steps: 0, reached: true });
  });

  test("navigateFocusAndSelect ignores non-finite targets without selecting", async () => {
    let selects = 0;
    const result = await navigateFocusAndSelect(
      {
        dumpTree: () => Promise.resolve(el({ focused: true })),
        move: () => Promise.resolve(),
        select: () => {
          selects += 1;
          return Promise.resolve();
        },
      },
      Number.NaN,
      5,
    );
    expect(result).toEqual({ steps: 0, reached: false });
    expect(selects).toBe(0);
  });

  test("focus signatures track id, text, and bounds so changed focus is not mistaken for a stall", async () => {
    const run = async (second: Element) => {
      const first = el({ id: "same", text: "same", focused: true, bounds: box(0, 0) });
      const states = [first, second];
      let moves = 0;
      await navigateFocusAndSelect(
        {
          dumpTree: () => Promise.resolve(states.length > 1 ? (states.shift() ?? second) : second),
          move: () => {
            moves += 1;
            return Promise.resolve();
          },
          select: () => Promise.resolve(),
        },
        100,
        100,
      );
      return moves;
    };
    expect(await run(el({ id: "changed", text: "same", focused: true, bounds: box(0, 0) }))).toBe(
      2,
    );
    expect(await run(el({ id: "same", text: "changed", focused: true, bounds: box(0, 0) }))).toBe(
      2,
    );
    expect(await run(el({ id: "same", text: "same", focused: true, bounds: box(1, 0) }))).toBe(2);
    expect(await run(el({ id: "same", text: "same", focused: true, bounds: box(0, 0) }))).toBe(1);
  });

  test("navigateFocusAndSelect enforces maxSteps even when focus keeps changing", async () => {
    let moves = 0;
    const result = await navigateFocusAndSelect(
      {
        dumpTree: () => Promise.resolve(el({ id: `focus-${moves}`, focused: true })),
        move: () => {
          moves += 1;
          return Promise.resolve();
        },
        select: () => Promise.resolve(),
        maxSteps: 1,
      },
      100,
      100,
    );
    expect(result).toEqual({ steps: 1, reached: false });
    expect(moves).toBe(1);
  });

  test("focusUntilMatch returns matches, moves at most maxSteps, and stops on stalls", async () => {
    const matching = el({ id: "match", focused: true });
    const immediate: string[] = [];
    expect(
      await focusUntilMatch(
        {
          dumpTree: () => Promise.resolve(matching),
          move: () => {
            immediate.push("move");
            return Promise.resolve();
          },
        },
        "down",
        (candidate) => candidate.id === "match",
        0,
      ),
    ).toBe(matching);
    expect(immediate).toEqual([]);

    const states = [el({ id: "a", focused: true }), matching];
    const moves: DpadDirection[] = [];
    const found = await focusUntilMatch(
      {
        dumpTree: () =>
          Promise.resolve(states.length > 1 ? (states.shift() ?? matching) : matching),
        move: (direction) => {
          moves.push(direction);
          return Promise.resolve();
        },
      },
      "down",
      (candidate) => candidate.id === "match",
    );
    expect(found).toBe(matching);
    expect(moves).toEqual(["down"]);

    const longerStates = [el({ id: "a", focused: true }), el({ id: "b", focused: true }), matching];
    const longerMoves: DpadDirection[] = [];
    expect(
      await focusUntilMatch(
        {
          dumpTree: () =>
            Promise.resolve(
              longerStates.length > 1 ? (longerStates.shift() ?? matching) : matching,
            ),
          move: (direction) => {
            longerMoves.push(direction);
            return Promise.resolve();
          },
        },
        "down",
        (candidate) => candidate.id === "match",
      ),
    ).toBe(matching);
    expect(longerMoves).toEqual(["down", "down"]);

    const stalled = el({ focused: true });
    let stallMoves = 0;
    expect(
      await focusUntilMatch(
        {
          dumpTree: () => Promise.resolve(stalled),
          move: () => {
            stallMoves += 1;
            return Promise.resolve();
          },
        },
        "left",
        () => false,
      ),
    ).toBeNull();
    expect(stallMoves).toBe(1);
    let zeroMoves = 0;
    expect(
      await focusUntilMatch(
        {
          dumpTree: () => Promise.resolve(el({ focused: true })),
          move: () => {
            zeroMoves += 1;
            return Promise.resolve();
          },
        },
        "up",
        () => false,
        0,
      ),
    ).toBeNull();
    expect(zeroMoves).toBe(0);
    let unfocusedMoves = 0;
    expect(
      await focusUntilMatch(
        {
          dumpTree: () => Promise.resolve(el()),
          move: () => {
            unfocusedMoves += 1;
            return Promise.resolve();
          },
        },
        "up",
        () => false,
      ),
    ).toBeNull();
    expect(unfocusedMoves).toBe(1);
  });

  test("focus signatures do not collide for delimiter-containing ids and text", async () => {
    const first = el({ id: "a:b", text: "c", focused: true, bounds: box(0, 0) });
    const second = el({ id: "a", text: "b:c", focused: true, bounds: box(0, 0) });
    const states = [first, second];
    let moves = 0;
    await navigateFocusAndSelect(
      {
        dumpTree: () => Promise.resolve(states.length > 1 ? (states.shift() ?? second) : second),
        move: () => {
          moves += 1;
          return Promise.resolve();
        },
        select: () => Promise.resolve(),
      },
      100,
      100,
    );
    expect(moves).toBe(2);
  });

  test("navigateFocusAndSelect rejects malformed non-finite focus bounds without selecting", async () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      for (const field of ["x", "y", "width", "height"] as const) {
        const calls: string[] = [];
        const bounds = { ...box(0, 0), [field]: bad };
        const message = await rejectionOf(
          navigateFocusAndSelect(
            {
              dumpTree: () => Promise.resolve(el({ focused: true, bounds })),
              move: (direction) => {
                calls.push(direction);
                return Promise.resolve();
              },
              select: () => {
                calls.push("select");
                return Promise.resolve();
              },
            },
            100,
            100,
          ),
        );
        expect(message).toBe("D-pad focus bounds must be finite");
        expect(calls).toEqual([]);
      }
    }
  });

  test("zero-width and zero-height focus bounds are not target containment", async () => {
    const run = async (bounds: Bounds, x: number, y: number) => {
      const calls: string[] = [];
      const result = await navigateFocusAndSelect(
        {
          dumpTree: () => Promise.resolve(el({ focused: true, bounds })),
          move: (direction) => {
            calls.push(direction);
            return Promise.resolve();
          },
          select: () => {
            calls.push("select");
            return Promise.resolve();
          },
        },
        x,
        y,
      );
      return { result, calls };
    };
    expect(await run(box(10, 20, 0, 100), 10, 100)).toEqual({
      result: { steps: 1, reached: false },
      calls: ["down", "select"],
    });
    expect(await run(box(10, 20, 100, 0), 20, 20)).toEqual({
      result: { steps: 1, reached: false },
      calls: ["left", "select"],
    });
  });

  test("invalid step budgets fail closed without moving or selecting", async () => {
    for (const maxSteps of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]) {
      let calls = 0;
      const ops = {
        dumpTree: () => {
          calls += 1;
          return Promise.resolve(el({ focused: true }));
        },
        move: () => {
          calls += 1;
          return Promise.resolve();
        },
        select: () => {
          calls += 1;
          return Promise.resolve();
        },
        maxSteps,
      };
      expect(await navigateFocusAndSelect(ops, 100, 100)).toEqual({ steps: 0, reached: false });
      expect(await focusUntilMatch(ops, "down", () => false, maxSteps)).toBeNull();
      expect(calls).toBe(0);
    }
    let zeroCalls = 0;
    const zeroOps = {
      dumpTree: () => {
        zeroCalls += 1;
        return Promise.resolve(el({ focused: true }));
      },
      move: () => {
        zeroCalls += 1;
        return Promise.resolve();
      },
      select: () => {
        zeroCalls += 1;
        return Promise.resolve();
      },
      maxSteps: 0,
    };
    expect(await navigateFocusAndSelect(zeroOps, 100, 100)).toEqual({ steps: 0, reached: false });
    expect(zeroCalls).toBe(0);
  });
});
