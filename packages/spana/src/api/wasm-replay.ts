/** A recorded reducer replay can be checked without running a browser or loading a guest module. */
export interface WasmReplayExpectation {
  states: readonly number[];
  engines: readonly string[];
  sha256?: string;
}

export function assertWasmReplay(report: unknown, expected: WasmReplayExpectation): void {
  if (
    !expected.states.length ||
    !expected.engines.length ||
    expected.states.some((n) => !Number.isInteger(n) || (n | 0) !== n) ||
    new Set(expected.engines).size !== expected.engines.length
  ) {
    throw new Error("Expected unique engines and a nonempty i32 state sequence");
  }
  if (
    !report ||
    typeof report !== "object" ||
    !("results" in report) ||
    !Array.isArray(report.results) ||
    !("sha256" in report) ||
    typeof report.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(report.sha256) ||
    !("rounds" in report) ||
    report.rounds !== 1
  ) {
    throw new Error("Expected a single-round Panorama replay report");
  }
  if (expected.sha256 !== undefined && expected.sha256 !== report.sha256) {
    throw new Error("WASM bundle digest mismatch");
  }
  const seen = new Set<string>();
  for (const row of report.results as unknown[]) {
    if (
      !row ||
      typeof row !== "object" ||
      !("engine" in row) ||
      typeof row.engine !== "string" ||
      !row.engine ||
      seen.has(row.engine) ||
      !("states" in row) ||
      !Array.isArray(row.states)
    ) {
      throw new Error("Invalid or duplicate WASM engine result");
    }
    seen.add(row.engine);
    if (row.states.length !== expected.states.length)
      throw new Error(row.engine + " replay length mismatch");
    for (const [index, state] of expected.states.entries()) {
      if (row.states[index] !== state)
        throw new Error(
          row.engine + " state mismatch at step " + (index + 1) + ", expected " + state,
        );
    }
  }
  for (const engine of expected.engines) {
    if (!seen.has(engine)) throw new Error("Missing WASM replay engine " + engine);
  }
}
