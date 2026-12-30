import { describe, expect, test } from "bun:test";
import { actions, branch, createRng, leaf, type Tree } from "./actions.js";

function deepTree(depth: number): Tree<string> {
  let tree = leaf("hit");
  for (let i = 0; i < depth; i++) tree = branch([[1, tree]]);
  return tree;
}

describe("fuzz action trees", () => {
  test("samples and maps deeply nested trees without overflowing the stack", () => {
    const tree = deepTree(20_000);
    expect(actions(() => tree).sample(createRng(1))).toBe("hit");
    expect(
      actions(() => tree)
        .map((value) => `${value}!`)
        .sample(createRng(1)),
    ).toBe("hit!");
  });
  test("cyclic trees neither hang sampling nor crash mapping", () => {
    const cyclic: { branches: Array<readonly [number, Tree<string>]> } = { branches: [] };
    cyclic.branches.push([1, cyclic]);
    expect(() => actions(() => cyclic).sample(createRng(1))).toThrow("cyclic action tree");
    expect(() =>
      actions(() => cyclic)
        .map((value) => value)
        .sample(createRng(1)),
    ).toThrow("cyclic action tree");
  });

  test("mapping uses the branch snapshot from the current draw", () => {
    const first: [number, Tree<string>] = [1, leaf("first")];
    const second: [number, Tree<string>] = [1, leaf("second")];
    const branches: Array<[number, Tree<string>]> = [first, second];
    const tree = branch(branches);
    let appendLate = true;
    const mapped = actions(() => tree).map((value) => {
      if (value === "first") {
        second[0] = 0;
        if (appendLate) {
          branches.push([1, leaf("late")]);
          appendLate = false;
        }
      }
      return value;
    });
    const drawn = mapped.generate();
    if (!("branches" in drawn)) throw new Error("expected branches");
    expect(drawn.branches.map(([weight]) => weight)).toEqual([1, 1]);
    expect(drawn.branches).toHaveLength(2);

    const nextDraw = mapped.generate();
    if (!("branches" in nextDraw)) throw new Error("expected branches");
    expect(nextDraw.branches).toHaveLength(3);
  });
});
