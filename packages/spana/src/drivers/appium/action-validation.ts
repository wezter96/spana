export function finiteActionValue(value: number): number {
  if (!Number.isFinite(value)) {
    throw new Error("Appium action coordinates and durations must be finite");
  }
  return value;
}
