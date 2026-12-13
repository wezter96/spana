/** Return `value` when `condition` is truthy, else `{}` (exactOptionalPropertyTypes-safe). */
export function whenObj<T extends object>(condition: unknown, value: T): Partial<T> {
  return condition ? value : {};
}

/** Return `build(value)` when `value !== undefined`, else `{}`. */
export function ifDefined<V, T extends object>(
  value: V | undefined,
  build: (v: V) => T,
): Partial<T> {
  return value !== undefined ? build(value) : {};
}

/** Return `build(value)` when `value` is truthy, else `{}`. */
export function ifTruthy<V, T extends object>(
  value: V | null | undefined | false | "" | 0,
  build: (v: V) => T,
): Partial<T> {
  return value ? build(value) : {};
}

/** Return `items` when `condition` is truthy, else `[]`. */
export function whenItems<T>(condition: unknown, items: readonly T[]): readonly T[] {
  return condition ? items : [];
}

/** Return `build(value)` when `value` is truthy, else `[]`. */
export function ifTruthyItems<V, T>(
  value: V | null | undefined | false | "" | 0,
  build: (v: V) => readonly T[],
): readonly T[] {
  return value ? build(value) : [];
}

/** Return `items` when defined, else an empty array. */
export function optionalItems<T>(items: Iterable<T> | undefined): readonly T[] {
  if (!items) return [];
  return Array.isArray(items) ? (items as readonly T[]) : Array.from(items);
}

/** Lazily compute `items` only when `condition` is truthy (safe for side-effecting calls). */
export function whenItemsLazy<T>(condition: unknown, build: () => readonly T[]): readonly T[] {
  return condition ? build() : [];
}
