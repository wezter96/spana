import type { PromiseApp } from "../api/app.js";
import type { Selector } from "../schemas/selector.js";
import type { ExtractorCell } from "./extract.js";

/** Seeded deterministic PRNG (Mulberry32). */
export interface SeededRng {
  readonly seed: number;
  next(): number;
  int(min: number, maxInclusive: number): number;
  pick<T>(items: readonly T[]): T;
  pickWeighted<T>(entries: readonly (readonly [number, T])[]): T;
}

/** Create a deterministic PRNG from a 32-bit integer seed. */
export function createRng(seed: number): SeededRng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  return {
    seed: seed >>> 0,
    next,
    int(min: number, maxInclusive: number): number {
      if (maxInclusive < min) {
        throw new RangeError(`Invalid range [${min}, ${maxInclusive}]`);
      }
      return min + Math.floor(next() * (maxInclusive - min + 1));
    },
    pick<T>(items: readonly T[]): T {
      if (items.length === 0) throw new Error("Cannot pick from an empty array");
      const index = Math.floor(next() * items.length);
      const item = items[index];
      if (item === undefined) throw new Error("Cannot pick from an empty array");
      return item;
    },
    pickWeighted<T>(entries: readonly (readonly [number, T])[]): T {
      let total = 0;
      for (const [weight] of entries) {
        if (!Number.isFinite(weight) || weight < 0) {
          throw new RangeError(`Expected non-negative finite weight, received ${weight}`);
        }
        total += weight;
      }
      if (total <= 0) {
        throw new Error("Cannot pick from weighted entries with total weight 0");
      }
      let cursor = next() * total;
      for (const [weight, item] of entries) {
        if (weight <= 0) continue;
        cursor -= weight;
        if (cursor <= 0) return item;
      }
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        if (entry && entry[0] > 0) return entry[1];
      }
      throw new Error("Unreachable weighted pick state");
    },
  };
}

/** Weighted action tree matching Bombadil's generator semantics. */
export type Tree<A> =
  | { readonly value: A }
  | { readonly branches: readonly (readonly [number, Tree<A>])[] };

export function leaf<A>(value: A): Tree<A> {
  return { value };
}

export function branch<A>(branches: readonly (readonly [number, Tree<A>])[]): Tree<A> {
  for (const [weight] of branches) {
    if (!Number.isFinite(weight) || weight < 0) {
      throw new RangeError(`Expected non-negative finite weight, received ${weight}`);
    }
  }
  return { branches };
}

type TreePresence<A> = WeakMap<Tree<A>, boolean>;

interface PresenceFrame<A> {
  readonly tree: Tree<A>;
  nextIndex: number;
}

function presenceOfTree<A>(root: Tree<A>): TreePresence<A> {
  const presence: TreePresence<A> = new WeakMap();
  const visiting = new Set<Tree<A>>();
  const stack: PresenceFrame<A>[] = [{ tree: root, nextIndex: 0 }];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (!frame) break;
    const tree = frame.tree;
    if ("value" in tree) {
      presence.set(tree, true);
      stack.pop();
      continue;
    }
    if (presence.has(tree)) {
      stack.pop();
      continue;
    }
    if (frame.nextIndex === 0) visiting.add(tree);

    let childIndex = frame.nextIndex;
    let child: Tree<A> | undefined;
    while (childIndex < tree.branches.length) {
      const branchEntry = tree.branches[childIndex];
      if (branchEntry && branchEntry[0] > 0) {
        child = branchEntry[1];
        break;
      }
      childIndex++;
    }
    frame.nextIndex = childIndex + 1;

    if (child !== undefined && childIndex < tree.branches.length) {
      if (visiting.has(child)) {
        throw new RangeError("Cannot sample a cyclic action tree");
      }
      if (!presence.has(child)) {
        stack.push({ tree: child, nextIndex: 0 });
      }
      continue;
    }

    let hasLeaf = false;
    for (const [weight, subtree] of tree.branches) {
      if (weight > 0 && presence.get(subtree) === true) {
        hasLeaf = true;
        break;
      }
    }
    presence.set(tree, hasLeaf);
    visiting.delete(tree);
    stack.pop();
  }
  return presence;
}

function sampleTree<A>(tree: Tree<A>, rng: SeededRng): A | undefined {
  const presence = presenceOfTree(tree);
  let current = tree;
  for (;;) {
    if ("value" in current) return current.value;
    const nonEmpty: [number, Tree<A>][] = [];
    for (const [weight, subtree] of current.branches) {
      if (weight > 0 && presence.get(subtree) === true) {
        nonEmpty.push([weight, subtree]);
      }
    }
    if (nonEmpty.length === 0) return undefined;
    current = rng.pickWeighted(nonEmpty);
  }
}

interface FlatMapFrame<A, B> {
  readonly tree: Tree<A>;
  readonly branches: readonly (readonly [number, Tree<A>])[];
  nextIndex: number;
  readonly mapped: Array<Tree<B>>;
}

function flatMapFrameFor<A, B>(tree: Tree<A>): FlatMapFrame<A, B> {
  return {
    tree,
    branches:
      "value" in tree ? [] : tree.branches.map(([weight, subtree]) => [weight, subtree] as const),
    nextIndex: 0,
    mapped: [],
  };
}

function flatMapTree<A, B>(tree: Tree<A>, fn: (value: A) => Tree<B>): Tree<B> {
  if ("value" in tree) return fn(tree.value);
  const visiting = new Set<Tree<A>>();
  const stack: FlatMapFrame<A, B>[] = [flatMapFrameFor(tree)];
  let result: Tree<B> | undefined;
  const complete = (value: Tree<B>): void => {
    stack.pop();
    const parent = stack[stack.length - 1];
    if (parent) parent.mapped.push(value);
    else result = value;
  };

  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (!frame) break;
    const current = frame.tree;
    if ("value" in current) {
      complete(fn(current.value));
      continue;
    }
    if (frame.nextIndex === 0) {
      if (visiting.has(current)) {
        throw new RangeError("Cannot map a cyclic action tree");
      }
      visiting.add(current);
    }
    if (frame.nextIndex < frame.branches.length) {
      const branchEntry = frame.branches[frame.nextIndex];
      frame.nextIndex++;
      if (branchEntry) stack.push(flatMapFrameFor(branchEntry[1]));
      continue;
    }
    visiting.delete(current);
    complete({
      branches: frame.branches.map(([weight], index) => {
        const mapped = frame.mapped[index];
        return [weight, mapped ?? { branches: [] }] as const;
      }),
    });
  }
  if (result === undefined) throw new Error("Expected a mapped action tree");
  return result;
}

/** Composable generator of weighted UI actions. */
export class ActionGenerator<A> {
  constructor(readonly generate: () => Tree<A>) {}

  /** Transform each generated action while preserving weights. */
  map<B>(fn: (action: A) => B): ActionGenerator<B> {
    return new ActionGenerator(() => flatMapTree(this.generate(), (v) => leaf(fn(v))));
  }

  /** Keep only generated actions matching `predicate`. */
  filter(predicate: (action: A) => boolean): ActionGenerator<A> {
    return new ActionGenerator(() =>
      flatMapTree(this.generate(), (v) => (predicate(v) ? leaf(v) : { branches: [] })),
    );
  }

  /** Enable this generator only when `condition` is truthy. */
  when(condition: boolean | ExtractorCell<boolean> | (() => boolean)): ActionGenerator<A> {
    return new ActionGenerator(() => {
      let enabled: boolean;
      if (typeof condition === "boolean") {
        enabled = condition;
      } else if (typeof condition === "function") {
        enabled = condition();
      } else {
        enabled = condition.current;
      }
      return enabled ? this.generate() : { branches: [] };
    });
  }

  /** Replace each action with an array of actions or a nested generator. */
  flatMap<B>(fn: (action: A) => readonly B[] | ActionGenerator<B>): ActionGenerator<B> {
    return new ActionGenerator(() =>
      flatMapTree(this.generate(), (value): Tree<B> => {
        const result = fn(value);
        if (result instanceof ActionGenerator) {
          return result.generate();
        }
        return branch(result.map((item) => [1, leaf(item)] as const));
      }),
    );
  }

  /** Draw one weighted leaf using `rng`, or `undefined` if no branch is currently enabled. */
  sample(rng: SeededRng): A | undefined {
    return sampleTree(this.generate(), rng);
  }
}

/** Build an action generator from a callback returning a weighted tree or uniform array. */
export function actions<A>(generate: () => Tree<A> | readonly A[]): ActionGenerator<A> {
  return new ActionGenerator(() => {
    const out = generate();
    if ("value" in out || "branches" in out) {
      return out;
    }
    return branch(out.map((value) => [1, leaf(value)] as const));
  });
}

/** Combine actions or nested generators with explicit relative weights. */
export function weighted<A>(
  entries: readonly (readonly [number, A | ActionGenerator<A>])[],
): ActionGenerator<A> {
  return new ActionGenerator(() =>
    branch(
      entries.map(
        ([weight, item]) =>
          [weight, item instanceof ActionGenerator ? item.generate() : leaf(item)] as const,
      ),
    ),
  );
}

/** Narrowing guard for Bombadil-style module exports. */
export function isActionGenerator(value: unknown): value is ActionGenerator<FuzzAction> {
  return value instanceof ActionGenerator;
}

/** Concrete action executed by the Spana fuzz runner and exported to `.flow.ts`. */
export type FuzzAction =
  | { readonly kind: "tap"; readonly selector: Selector; readonly label?: string }
  | {
      readonly kind: "fill";
      readonly selector: Selector;
      readonly value: string;
      readonly label?: string;
    }
  | { readonly kind: "pressKey"; readonly key: string }
  | { readonly kind: "scroll"; readonly direction: "up" | "down" }
  | { readonly kind: "back" }
  | { readonly kind: "openLink"; readonly url: string }
  | { readonly kind: "wait"; readonly ms: number }
  | {
      readonly kind: "custom";
      readonly name: string;
      readonly args?: readonly unknown[];
      readonly run: (app: PromiseApp) => Promise<void>;
    };

/** Diverse built-in input corpus for fuzzing text/number/search controls. */
export const DEFAULT_FUZZ_STRINGS: readonly string[] = [
  "",
  " ",
  "spana",
  "0",
  "-1",
  "999999999",
  "åäö 🚀",
  "<script>\"'&",
  "a".repeat(64),
  "test@example.com",
];

/** Compact descriptor for an actionable element discovered on the current screen. */
export interface DiscoveredControl {
  readonly kind: "button" | "link" | "input" | "checkbox" | "select" | "other";
  readonly selector: Selector;
  readonly key: string;
  readonly label?: string;
  readonly href?: string;
  readonly inputType?: string;
}

export interface DefaultUiActionContext {
  readonly allowedOrigins: readonly string[];
  readonly actionCounts: ReadonlyMap<string, number>;
  readonly staleActionCounts: ReadonlyMap<string, number>;
  readonly visitedUrls: ReadonlySet<string>;
  readonly currentUrl: string;
  readonly fuzzStrings?: readonly string[];
  readonly rng: SeededRng;
}

function isAllowedHref(
  href: string,
  currentUrl: string,
  allowedOrigins: readonly string[],
): boolean {
  if (
    !href ||
    href.startsWith("javascript:") ||
    href.startsWith("mailto:") ||
    href.startsWith("tel:")
  ) {
    return false;
  }
  try {
    const resolved = new URL(href, currentUrl);
    return allowedOrigins.includes(resolved.origin);
  } catch {
    return false;
  }
}

function noveltyWeight(
  key: string,
  base: number,
  counts: ReadonlyMap<string, number>,
  staleCounts: ReadonlyMap<string, number>,
  isNewDestination: boolean,
): number {
  const seen = counts.get(key) ?? 0;
  const stale = staleCounts.get(key) ?? 0;
  let weight = base;
  if (seen === 0) weight *= 3;
  else if (seen <= 2) weight *= 2;
  if (isNewDestination) weight *= 2;
  // Down-weight actions that repeatedly leave the state fingerprint unchanged.
  if (stale >= 3) weight = Math.max(1, Math.round(weight / 2));
  return weight;
}

function baseWeightForKind(kind: DiscoveredControl["kind"]): number {
  switch (kind) {
    case "button":
      return 5;
    case "checkbox":
      return 4;
    default:
      return 3;
  }
}

/**
 * Convert discovered screen controls into a novelty-weighted action tree.
 * Same-origin links are kept; off-origin links and dangerous URI schemes are dropped.
 */
export function buildDefaultUiActions(
  controls: readonly DiscoveredControl[],
  context: DefaultUiActionContext,
): Tree<FuzzAction> {
  const strings = context.fuzzStrings ?? DEFAULT_FUZZ_STRINGS;
  const branches: [number, Tree<FuzzAction>][] = [];

  for (const ctrl of controls) {
    let isNewDest = false;
    if (ctrl.kind === "link" && ctrl.href) {
      if (!isAllowedHref(ctrl.href, context.currentUrl, context.allowedOrigins)) continue;
      try {
        const dest = new URL(ctrl.href, context.currentUrl).toString();
        isNewDest = !context.visitedUrls.has(dest);
      } catch {
        continue;
      }
    }

    if (ctrl.kind === "input") {
      const value = context.rng.pick(strings);
      const fillKey = `fill:${ctrl.key}`;
      const weight = noveltyWeight(
        fillKey,
        3,
        context.actionCounts,
        context.staleActionCounts,
        false,
      );
      branches.push([
        weight,
        leaf({
          kind: "fill",
          selector: ctrl.selector,
          value,
          ...(ctrl.label ? { label: ctrl.label } : {}),
        }),
      ]);
      continue;
    }

    const baseWeight = baseWeightForKind(ctrl.kind);
    const tapKey = `tap:${ctrl.key}`;
    const weight = noveltyWeight(
      tapKey,
      baseWeight,
      context.actionCounts,
      context.staleActionCounts,
      isNewDest,
    );
    branches.push([
      weight,
      leaf({
        kind: "tap",
        selector: ctrl.selector,
        ...(ctrl.label ? { label: ctrl.label } : {}),
      }),
    ]);
  }

  // Light baseline exploration actions so the fuzzer can always recover or trigger scroll/wait bugs.
  branches.push([1, leaf({ kind: "scroll", direction: "down" })]);
  branches.push([1, leaf({ kind: "scroll", direction: "up" })]);
  branches.push([1, leaf({ kind: "wait", ms: 100 })]);

  return branch(branches);
}

/** Deterministic key used for novelty tracking and reporting. */
export function fuzzActionKey(action: FuzzAction): string {
  switch (action.kind) {
    case "tap":
      return `tap:${JSON.stringify(action.selector)}`;
    case "fill":
      return `fill:${JSON.stringify(action.selector)}`;
    case "pressKey":
      return `pressKey:${action.key}`;
    case "scroll":
      return `scroll:${action.direction}`;
    case "back":
      return "back";
    case "openLink":
      return `openLink:${action.url}`;
    case "wait":
      return `wait:${action.ms}`;
    case "custom":
      return `custom:${action.name}`;
    default:
      return "unknown";
  }
}
