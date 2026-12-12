/** Runtime type guards for narrowing unknown payloads without unsafe type assertions. */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asOptString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function asOptNumber(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

export function asOptBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}
