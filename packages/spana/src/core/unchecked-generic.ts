/**
 * Audited boundary for legacy unchecked generic APIs (`evaluate<T>()`,
 * `request.get<T>()`, `agent.extract<T>()`, `getPage<T>()`, etc.) where
 * callers supply an unvalidated type parameter `T` for runtime data.
 *
 * Prefer Effect `Schema.decodeUnknown` in new Effect-native APIs
 * (`spana-test/effect`) instead of adding new callers here.
 */
export function uncheckedCast<T>(value: unknown): T {
  return value as T;
}
