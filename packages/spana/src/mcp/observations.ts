export interface Screen {
  head: string[];
  lines: string[];
  tail: string[];
}

interface Row {
  ref: number;
  line: string;
}

interface Snapshot {
  revision: number;
  head: string[];
  tail: string[];
  elements: Row[];
}

// References identify displayed rows, never DOM handles. Reuse equal lines in
// occurrence order, including repeated labels and selectors without test IDs.
export class ObservationHistory {
  private previous: Snapshot | undefined;
  private nextRef = 1;

  observe(screen: Screen, mode: "full" | "delta", base?: number) {
    const prior = this.previous;
    if (
      prior &&
      mode === "delta" &&
      (base === undefined || base === prior.revision) &&
      screen.lines.length === prior.elements.length &&
      screen.lines.every((line, i) => line === prior.elements[i]?.line) &&
      JSON.stringify(screen.head) === JSON.stringify(prior.head) &&
      JSON.stringify(screen.tail) === JSON.stringify(prior.tail)
    ) {
      const revision = prior.revision + 1;
      this.previous = { ...prior, revision };
      return { kind: "delta", base: prior.revision, revision };
    }
    const available = new Map<string, number[]>();
    for (const { line, ref } of prior?.elements ?? []) {
      const refs = available.get(line);
      if (refs) refs.push(ref);
      else available.set(line, [ref]);
    }
    const elements = screen.lines.map((line) => ({
      ref: available.get(line)?.shift() ?? this.nextRef++,
      line,
    }));
    const { head, tail } = screen;
    const revision = (prior?.revision ?? 0) + 1;
    this.previous = { revision, head, tail, elements };
    const full = { kind: "full", ...this.previous };
    if (!prior || mode === "full" || (base !== undefined && prior.revision !== base)) return full;
    const removed = Array.from(available.values()).flat();
    const known = new Set(prior.elements.map((row) => row.ref));
    const upsert = elements.filter((row) => !known.has(row.ref));
    const reordered = elements.some((row, i) => prior.elements[i]?.ref !== row.ref);
    const delta = {
      kind: "delta",
      base: prior.revision,
      revision,
      ...(JSON.stringify(head) !== JSON.stringify(prior.head) ? { head } : {}),
      ...(JSON.stringify(tail) !== JSON.stringify(prior.tail) ? { tail } : {}),
      ...(removed.length ? { removed } : {}),
      ...(upsert.length ? { upsert } : {}),
      ...(reordered ? { order: elements.map((row) => row.ref) } : {}),
    };
    return Buffer.byteLength(JSON.stringify(delta)) < Buffer.byteLength(JSON.stringify(full))
      ? delta
      : full;
  }
}
