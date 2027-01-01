import type { Bounds, Element } from "../../schemas/element.js";

export type DpadDirection = "up" | "down" | "left" | "right";

function boundsCenter(bounds: Bounds): { x: number; y: number } {
  return {
    x: bounds.x + bounds.width / 2,
    y: bounds.y + bounds.height / 2,
  };
}

function boundsContainsPoint(bounds: Bounds, x: number, y: number): boolean {
  return (
    bounds.width > 0 &&
    bounds.height > 0 &&
    x >= bounds.x &&
    x <= bounds.x + bounds.width &&
    y >= bounds.y &&
    y <= bounds.y + bounds.height
  );
}

/** Find the currently focused element in an `Element` tree (depth-first). */
export function findFocusedElement(root: Element): Element | null {
  const stack: Element[] = [root];
  const seen = new Set<Element>();
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || seen.has(node)) continue;
    seen.add(node);
    if (node.focused === true) return node;
    for (let i = (node.children?.length ?? 0) - 1; i >= 0; i--) {
      const child = node.children?.[i];
      if (child) stack.push(child);
    }
  }
  return null;
}

/** Compute a stable signature for a focused element so stall detection works across polls. */
function focusSignature(el: Element | null): string {
  if (!el) return "none";
  return JSON.stringify({
    id: el.id,
    text: el.text,
    bounds: [el.bounds.x, el.bounds.y, el.bounds.width, el.bounds.height],
  });
}

function hasFiniteBounds(bounds: Bounds): boolean {
  return (
    Number.isFinite(bounds.x) &&
    Number.isFinite(bounds.y) &&
    Number.isFinite(bounds.width) &&
    Number.isFinite(bounds.height)
  );
}

/** Compute the dominant D-pad direction from `from` bounds center toward target `(targetX, targetY)`. */
export function chooseDpadDirection(
  from: Bounds,
  targetX: number,
  targetY: number,
  tolerancePx = 8,
): DpadDirection | null {
  if (!Number.isFinite(tolerancePx) || tolerancePx < 0) return null;
  const c = boundsCenter(from);
  const dx = targetX - c.x;
  const dy = targetY - c.y;
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return null;
  if (Math.abs(dx) <= tolerancePx && Math.abs(dy) <= tolerancePx) {
    return null;
  }
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx > 0 ? "right" : "left";
  }
  return dy > 0 ? "down" : "up";
}

export interface DpadNavigationOps {
  dumpTree: () => Promise<Element>;
  move: (direction: DpadDirection) => Promise<void>;
  select: () => Promise<void>;
  maxSteps?: number | undefined;
}

/**
 * Move D-pad focus step-by-step toward `(x, y)` and press Select when aligned
 * or when focus lands inside the target bounds. Stops cleanly if focus stalls.
 */
export async function navigateFocusAndSelect(
  ops: DpadNavigationOps,
  x: number,
  y: number,
): Promise<{ steps: number; reached: boolean }> {
  const maxSteps = ops.maxSteps ?? 12;
  if (!Number.isFinite(maxSteps) || maxSteps <= 0) return { steps: 0, reached: false };
  if (!Number.isFinite(x) || !Number.isFinite(y)) return { steps: 0, reached: false };
  let lastSig: string | null = null;
  let steps = 0;

  for (let i = 0; i < maxSteps; i++) {
    const tree = await ops.dumpTree();
    const focused = findFocusedElement(tree);
    if (!focused) {
      await ops.select();
      return { steps, reached: false };
    }
    if (!hasFiniteBounds(focused.bounds)) {
      throw new Error("D-pad focus bounds must be finite");
    }
    if (boundsContainsPoint(focused.bounds, x, y)) {
      await ops.select();
      return { steps, reached: true };
    }
    const sig = focusSignature(focused);
    if (sig === lastSig) {
      // Focus did not move after the last directional press; press Select on best effort.
      await ops.select();
      return { steps, reached: false };
    }
    lastSig = sig;
    const dir = chooseDpadDirection(focused.bounds, x, y);
    if (!dir) {
      await ops.select();
      return { steps, reached: true };
    }
    await ops.move(dir);
    steps++;
  }

  await ops.select();
  return { steps, reached: false };
}

/**
 * Repeatedly move D-pad focus in `direction` until `predicate(focused)` matches
 * or focus stalls / `maxSteps` is reached.
 */
export async function focusUntilMatch(
  ops: Pick<DpadNavigationOps, "dumpTree" | "move">,
  direction: DpadDirection,
  predicate: (el: Element) => boolean,
  maxSteps = 12,
): Promise<Element | null> {
  if (!Number.isFinite(maxSteps)) return null;
  let lastSig: string | null = null;
  for (let i = 0; i <= maxSteps; i++) {
    const tree = await ops.dumpTree();
    const focused = findFocusedElement(tree);
    if (focused && predicate(focused)) {
      return focused;
    }
    const sig = focusSignature(focused);
    if (sig === lastSig) {
      return null;
    }
    lastSig = sig;
    if (i < maxSteps) {
      await ops.move(direction);
    }
  }
  return null;
}
