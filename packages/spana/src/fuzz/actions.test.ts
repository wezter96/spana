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
});
