/** Pure tree operations on Element-like plain objects. No Effect dependency. */

export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Element {
  elementType?: string | undefined;
  resourceId?: string | undefined;
  text?: string | undefined;
  accessibilityLabel?: string | undefined;
  bounds?: Bounds | undefined;
  children?: readonly Element[] | undefined;
}

export interface FlatElement {
  element: Element;
  depth: number;
  path: number[];
}

/** Flatten an Element tree into a list with depth and path info. */
export function flattenTree(root: Element, depth = 0, path: number[] = []): FlatElement[] {
  interface Frame {
    element: Element;
    depth: number;
    path: number[];
    nextIndex: number;
  }

  const result: FlatElement[] = [{ element: root, depth, path }];
  const stack: Frame[] = [{ element: root, depth, path, nextIndex: 0 }];
  const active = new Set<Element>();
  for (;;) {
    const frame = stack.at(-1);
    if (!frame) break;
    const childIndex = frame.nextIndex;
    const children = frame.element.children;
    if (!children || childIndex >= children.length) {
      active.delete(frame.element);
      stack.pop();
      continue;
    }
    frame.nextIndex++;
    const child = children[childIndex];
    if (child === undefined) continue;
    if (active.has(child)) throw new TypeError("Element tree contains a cycle");
    const childPath = [...frame.path, childIndex];
    const childDepth = frame.depth + 1;
    result.push({ element: child, depth: childDepth, path: childPath });
    active.add(child);
    stack.push({ element: child, depth: childDepth, path: childPath, nextIndex: 0 });
  }
  return result;
}

/** Find an element by path indices in the tree. */
export function getElementByPath(root: Element, path: number[]): Element | undefined {
  let current: Element = root;
  for (const index of path) {
    if (!current.children?.[index]) return undefined;
    current = current.children[index];
  }
  return current;
}

/** Find elements whose bounds contain the given point. Returns deepest match first. */
export function elementsAtPoint(root: Element, x: number, y: number): FlatElement[] {
  return flattenTree(root)
    .filter(({ element: el }) => {
      if (!el.bounds) return false;
      const { x: bx, y: by, width, height } = el.bounds;
      return x >= bx && x <= bx + width && y >= by && y <= by + height;
    })
    .toReversed(); // deepest first
}
