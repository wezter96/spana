/** Snapshot of observable application state captured after every fuzz step. */
export interface FuzzStateSnapshot {
  readonly step: number;
  readonly elapsedMs: number;
  readonly url: string;
  readonly title: string;
  readonly platform: string;
  readonly consoleErrors: readonly string[];
  readonly pageErrors: readonly string[];
  readonly failedResponses: readonly { readonly url: string; readonly status: number }[];
  readonly brokenImages: number;
  readonly domTextLength: number;
  readonly interactiveCount: number;
  readonly custom: Readonly<Record<string, unknown>>;
}

type CellState<T> =
  | { hasValue: false; previous: T | undefined; history: T[] }
  | { hasValue: true; current: T; previous: T | undefined; history: T[] };

interface CellRuntime<T> {
  state: CellState<T>;
}

function emptyCellRuntime<T>(): CellRuntime<T> {
  return {
    state: {
      hasValue: false,
      previous: undefined,
      history: [],
    },
  };
}

const DEFAULT_HISTORY_LIMIT = 32;

/**
 * Isolated per-run extractor cell. Reading `.current` evaluates against the active
 * fuzz session's snapshot without leaking global state across concurrent runs.
 */
export class ExtractorCell<T, S = FuzzStateSnapshot> {
  private readonly fallback: CellRuntime<T> = emptyCellRuntime();
  private readonly activeRuntimes: Array<CellRuntime<T>> = [];

  constructor(
    readonly name: string,
    readonly query: (state: S) => T,
    readonly historyLimit: number = DEFAULT_HISTORY_LIMIT,
  ) {
    if (!Number.isSafeInteger(historyLimit) || historyLimit < 1) {
      throw new RangeError(
        `Extractor historyLimit must be a positive integer, got ${String(historyLimit)}`,
      );
    }
  }

  private runtime(): CellRuntime<T> {
    return this.activeRuntimes[this.activeRuntimes.length - 1] ?? this.fallback;
  }

  /** Current extracted value (throws if read before the first snapshot). */
  get current(): T {
    const rt = this.runtime();
    if (!rt.state.hasValue) {
      throw new Error(`Extractor "${this.name}" was read before any state snapshot was captured`);
    }
    return rt.state.current;
  }

  /** Value from the previous snapshot, or `undefined` on step 0. */
  get previous(): T | undefined {
    return this.runtime().state.previous;
  }

  /** Bounded recent values (oldest to newest). */
  get history(): readonly T[] {
    return this.runtime().state.history;
  }

  /** Whether a value has been captured at least once in the active run. */
  get ready(): boolean {
    return this.runtime().state.hasValue;
  }

  /** @internal */
  bind(runtime: CellRuntime<T>): void {
    this.activeRuntimes.push(runtime);
  }

  /** @internal */
  unbind(): void {
    this.activeRuntimes.pop();
  }

  /** @internal */
  captureInto(runtime: CellRuntime<T>, state: S): void {
    const value = this.query(state);
    const previous = runtime.state.hasValue ? runtime.state.current : undefined;
    const history = runtime.state.history;
    history.push(value);
    if (history.length > this.historyLimit) {
      history.splice(0, history.length - this.historyLimit);
    }
    runtime.state = {
      hasValue: true,
      current: value,
      previous,
      history,
    };
  }
}

export interface ExtractorContext<S = FuzzStateSnapshot> {
  register(cell: ExtractorCell<unknown, S>): void;
  update(state: S): void;
  reset(): void;
  runWith<R>(fn: () => R): R;
  values(): Record<string, unknown>;
}

/** Create an isolated binding scope for a set of extractors within one fuzz run. */
export function createExtractorContext<S = FuzzStateSnapshot>(
  initialCells: readonly ExtractorCell<unknown, S>[] = [],
): ExtractorContext<S> {
  const entries = new Map<ExtractorCell<unknown, S>, CellRuntime<unknown>>();
  const ensure = (cell: ExtractorCell<unknown, S>): CellRuntime<unknown> => {
    const existing = entries.get(cell);
    if (existing) return existing;
    const rt: CellRuntime<unknown> = emptyCellRuntime();
    entries.set(cell, rt);
    return rt;
  };
  for (const cell of initialCells) ensure(cell);

  return {
    register(cell) {
      ensure(cell);
    },
    update(state) {
      for (const [cell, rt] of entries) {
        cell.captureInto(rt, state);
      }
    },
    reset() {
      for (const rt of entries.values()) {
        rt.state = {
          hasValue: false,
          previous: undefined,
          history: [],
        };
      }
    },
    runWith<R>(fn: () => R): R {
      for (const [cell, rt] of entries) cell.bind(rt);
      try {
        return fn();
      } finally {
        for (const cell of entries.keys()) cell.unbind();
      }
    },
    values() {
      const out: Record<string, unknown> = {};
      for (const [cell, rt] of entries) {
        if (rt.state.hasValue) out[cell.name] = rt.state.current;
      }
      return out;
    },
  };
}

/** Define a named state extractor cell for use inside temporal properties and action guards. */
export function extract<T, S = FuzzStateSnapshot>(
  name: string,
  query: (state: S) => T,
  historyLimit?: number,
): ExtractorCell<T, S> {
  return new ExtractorCell(name, query, historyLimit);
}

/** Narrowing guard for Bombadil-style module exports. */
export function isExtractorCell(value: unknown): value is ExtractorCell<unknown> {
  return value instanceof ExtractorCell;
}
