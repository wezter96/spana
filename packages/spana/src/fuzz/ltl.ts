export type TimeUnit = "milliseconds" | "seconds";
export type TruthValue = "true" | "false" | "pending";
export type IntoFormula = Formula | (() => Formula | boolean);

function toMillis(n: number, unit: TimeUnit): number {
  if (!Number.isFinite(n) || n < 0) {
    throw new RangeError(`Expected a non-negative finite duration, received ${n}`);
  }
  return unit === "seconds" ? n * 1000 : n;
}

/**
 * A 3-valued finite-trace Linear Temporal Logic (LTL) formula.
 * Combine boolean predicates over extracted UI state with `always`, `never`,
 * `eventually`, `next`, and `until`, then step incrementally across states.
 */
export abstract class Formula {
  abstract toString(): string;

  /** Negates this formula. */
  not(): Formula {
    return new NotFormula(this);
  }

  /** Holds when both this formula and `that` hold. */
  and(that: IntoFormula): Formula {
    return new AndFormula(this, now(that));
  }

  /** Holds when this formula or `that` holds. */
  or(that: IntoFormula): Formula {
    return new OrFormula(this, now(that));
  }

  /** Holds when this formula does not hold, or `that` holds. */
  implies(that: IntoFormula): Formula {
    return new ImpliesFormula(this, now(that));
  }
}

export class PureFormula extends Formula {
  constructor(
    readonly label: string,
    readonly value: boolean,
  ) {
    super();
  }

  override toString(): string {
    return this.label;
  }
}

export class ThunkFormula extends Formula {
  constructor(
    readonly label: string,
    readonly evaluate: () => Formula,
  ) {
    super();
  }

  override toString(): string {
    return this.label;
  }
}

export class NotFormula extends Formula {
  constructor(readonly subformula: Formula) {
    super();
  }

  override toString(): string {
    return `!(${this.subformula.toString()})`;
  }
}

export class AndFormula extends Formula {
  constructor(
    readonly left: Formula,
    readonly right: Formula,
  ) {
    super();
  }

  override toString(): string {
    return `(${this.left.toString()}) && (${this.right.toString()})`;
  }
}

export class OrFormula extends Formula {
  constructor(
    readonly left: Formula,
    readonly right: Formula,
  ) {
    super();
  }

  override toString(): string {
    return `(${this.left.toString()}) || (${this.right.toString()})`;
  }
}

export class ImpliesFormula extends Formula {
  constructor(
    readonly left: Formula,
    readonly right: Formula,
  ) {
    super();
  }

  override toString(): string {
    return `(${this.left.toString()}).implies(${this.right.toString()})`;
  }
}

export class NextFormula extends Formula {
  constructor(readonly subformula: Formula) {
    super();
  }

  override toString(): string {
    return `next(${this.subformula.toString()})`;
  }
}

export class UntilFormula extends Formula {
  constructor(
    readonly left: Formula,
    readonly right: Formula,
  ) {
    super();
  }

  override toString(): string {
    return `until(${this.left.toString()}, ${this.right.toString()})`;
  }
}

export class AlwaysFormula extends Formula {
  constructor(
    readonly subformula: Formula,
    readonly boundMs: number | null = null,
  ) {
    super();
  }

  /** Restrict the invariant to a duration measured from when this formula activates. */
  within(n: number, unit: TimeUnit): AlwaysFormula {
    if (this.boundMs !== null) {
      throw new Error("time bound is already set for always()");
    }
    return new AlwaysFormula(this.subformula, toMillis(n, unit));
  }

  override toString(): string {
    return this.boundMs === null
      ? `always(${this.subformula.toString()})`
      : `always(${this.subformula.toString()}).within(${this.boundMs}, "milliseconds")`;
  }
}

export class EventuallyFormula extends Formula {
  constructor(
    readonly subformula: Formula,
    readonly boundMs: number | null = null,
  ) {
    super();
  }

  /** Require the subformula to hold within `n` `unit` from when this formula activates. */
  within(n: number, unit: TimeUnit): EventuallyFormula {
    if (this.boundMs !== null) {
      throw new Error("time bound is already set for eventually()");
    }
    return new EventuallyFormula(this.subformula, toMillis(n, unit));
  }

  override toString(): string {
    return this.boundMs === null
      ? `eventually(${this.subformula.toString()})`
      : `eventually(${this.subformula.toString()}).within(${this.boundMs}, "milliseconds")`;
  }
}

function liftPredicate(fn: () => Formula | boolean): Formula {
  const result = fn();
  return typeof result === "boolean" ? new PureFormula(fn.toString(), result) : result;
}

/** Lift a boolean condition or thunk into a formula evaluated on the current state. */
export function now(value: IntoFormula): Formula {
  if (typeof value === "function") {
    return new ThunkFormula(value.toString(), () => liftPredicate(value));
  }
  return value;
}

/** Negate a formula or state predicate. */
export function not(value: IntoFormula): Formula {
  return new NotFormula(now(value));
}

/** Require `value` to hold in the current state and every future state (or within a bound). */
export function always(value: IntoFormula): AlwaysFormula {
  return new AlwaysFormula(now(value));
}

/** Convenience alias for `always(not(value))`. */
export function never(value: IntoFormula): AlwaysFormula {
  return new AlwaysFormula(new NotFormula(now(value)));
}

/** Require `value` to hold in the current state or some future state (optionally within a bound). */
export function eventually(value: IntoFormula): EventuallyFormula {
  return new EventuallyFormula(now(value));
}

/** Require `value` to hold on the next captured state. */
export function next(value: IntoFormula): NextFormula {
  return new NextFormula(now(value));
}

/** Require `left` to hold on every state until `right` becomes true. */
export function until(left: IntoFormula, right: IntoFormula): UntilFormula {
  return new UntilFormula(now(left), now(right));
}

/** Narrowing guard for Bombadil-style module exports. */
export function isFormula(value: unknown): value is Formula {
  return value instanceof Formula;
}

// Internal incremental 3-valued progression node.
type Obligation =
  | { readonly kind: "const"; readonly value: true | false; readonly reason?: string }
  | { readonly kind: "not"; readonly inner: Obligation }
  | { readonly kind: "and"; readonly left: Obligation; readonly right: Obligation }
  | { readonly kind: "or"; readonly left: Obligation; readonly right: Obligation }
  | {
      readonly kind: "next";
      readonly target: Formula;
      readonly label: string;
      readonly deferOnce: boolean;
    }
  | {
      readonly kind: "always";
      readonly source: Formula;
      readonly boundMs: number | null;
      readonly startedAtMs: number | null;
      readonly active: readonly Obligation[];
    }
  | {
      readonly kind: "eventually";
      readonly source: Formula;
      readonly boundMs: number | null;
      readonly startedAtMs: number | null;
      readonly active: readonly Obligation[];
    }
  | {
      readonly kind: "until";
      readonly leftSource: Formula;
      readonly rightSource: Formula;
      readonly states: readonly UntilState[];
    };

type UntilState = {
  readonly left: Obligation;
  readonly right: Obligation;
};

function constTrue(): Obligation {
  return { kind: "const", value: true };
}

function constFalse(reason: string): Obligation {
  return { kind: "const", value: false, reason };
}

function isConst(
  ob: Obligation,
): ob is { readonly kind: "const"; readonly value: boolean; readonly reason?: string } {
  return ob.kind === "const";
}

function truthOf(ob: Obligation): TruthValue {
  if (ob.kind !== "const") return "pending";
  return ob.value ? "true" : "false";
}

function reasonOf(ob: Obligation): string | undefined {
  return ob.kind === "const" ? ob.reason : undefined;
}

function stepNot(inner: Obligation, elapsedMs: number): Obligation {
  const stepped = stepObligation(inner, elapsedMs);
  if (isConst(stepped)) {
    return stepped.value
      ? constFalse(`negated condition held${stepped.reason ? `: ${stepped.reason}` : ""}`)
      : constTrue();
  }
  return { kind: "not", inner: stepped };
}

function stepAnd(left: Obligation, right: Obligation, elapsedMs: number): Obligation {
  const l = stepObligation(left, elapsedMs);
  if (isConst(l) && !l.value) return l;
  const r = stepObligation(right, elapsedMs);
  if (isConst(r) && !r.value) return r;
  if (isConst(l) && l.value) return r;
  if (isConst(r) && r.value) return l;
  return { kind: "and", left: l, right: r };
}

function stepOr(left: Obligation, right: Obligation, elapsedMs: number): Obligation {
  const l = stepObligation(left, elapsedMs);
  if (isConst(l) && l.value) return l;
  const r = stepObligation(right, elapsedMs);
  if (isConst(r) && r.value) return r;
  if (isConst(l) && !l.value) return r;
  if (isConst(r) && !r.value) return l;
  return { kind: "or", left: l, right: r };
}

function stepAlways(node: Extract<Obligation, { kind: "always" }>, elapsedMs: number): Obligation {
  const startedAtMs = node.startedAtMs ?? elapsedMs;
  if (node.boundMs !== null && elapsedMs - startedAtMs > node.boundMs) {
    // Window elapsed: wait only for already-spawned obligations to resolve.
    const remaining: Obligation[] = [];
    for (const child of node.active) {
      const nextChild = stepObligation(child, elapsedMs);
      if (isConst(nextChild)) {
        if (!nextChild.value) return nextChild;
      } else {
        remaining.push(nextChild);
      }
    }
    if (remaining.length === 0) return constTrue();
    return { ...node, startedAtMs, active: remaining };
  }

  const remaining: Obligation[] = [];
  for (const child of [...node.active, compileFormula(node.source)]) {
    const nextChild = stepObligation(child, elapsedMs);
    if (isConst(nextChild)) {
      if (!nextChild.value) return nextChild;
    } else {
      remaining.push(nextChild);
    }
  }
  return { ...node, startedAtMs, active: remaining };
}

function stepEventually(
  node: Extract<Obligation, { kind: "eventually" }>,
  elapsedMs: number,
): Obligation {
  const startedAtMs = node.startedAtMs ?? elapsedMs;
  if (node.boundMs !== null && elapsedMs - startedAtMs > node.boundMs) {
    const remaining: Obligation[] = [];
    for (const child of node.active) {
      const nextChild = stepObligation(child, elapsedMs);
      if (isConst(nextChild)) {
        if (nextChild.value) return constTrue();
      } else {
        remaining.push(nextChild);
      }
    }
    if (remaining.length === 0) {
      return constFalse(`${node.source.toString()} did not hold within ${node.boundMs} ms`);
    }
    return { ...node, startedAtMs, active: remaining };
  }
  const remaining: Obligation[] = [];
  for (const child of [...node.active, compileFormula(node.source)]) {
    const nextChild = stepObligation(child, elapsedMs);
    if (isConst(nextChild)) {
      if (nextChild.value) return constTrue();
    } else {
      remaining.push(nextChild);
    }
  }
  return { ...node, startedAtMs, active: remaining };
}

function andTruth(left: TruthValue, right: TruthValue): TruthValue {
  if (left === "false" || right === "false") return "false";
  if (left === "true") return right;
  if (right === "true") return left;
  return "pending";
}

function orTruth(left: TruthValue, right: TruthValue): TruthValue {
  if (left === "true" || right === "true") return "true";
  if (left === "false") return right;
  if (right === "false") return left;
  return "pending";
}

function foldUntil(states: readonly UntilState[]): TruthValue {
  let acc: TruthValue = "pending";
  for (let i = states.length - 1; i >= 0; i--) {
    const state = states[i];
    if (!state) continue;
    acc = orTruth(truthOf(state.right), andTruth(truthOf(state.left), acc));
  }
  return acc;
}

function isSettledNeutralUntilState(state: UntilState): boolean {
  return isConst(state.left) && state.left.value && isConst(state.right) && !state.right.value;
}

function stepUntil(node: Extract<Obligation, { kind: "until" }>, elapsedMs: number): Obligation {
  const stepped = node.states.map((state) => ({
    left: isConst(state.left) ? state.left : stepObligation(state.left, elapsedMs),
    right: isConst(state.right) ? state.right : stepObligation(state.right, elapsedMs),
  }));
  const right = stepObligation(compileFormula(node.rightSource), elapsedMs);
  const left = stepObligation(compileFormula(node.leftSource), elapsedMs);
  stepped.push({ left, right });
  const states = stepped.filter((state) => !isSettledNeutralUntilState(state));

  const cutoff = states.findIndex(
    (state) =>
      (isConst(state.right) && state.right.value) || (isConst(state.left) && !state.left.value),
  );
  const active = cutoff < 0 ? states : states.slice(0, cutoff + 1);
  const folded = foldUntil(active);
  if (folded === "true") return constTrue();
  if (folded === "false") {
    const violation = active.find((state) => isConst(state.left) && !state.left.value);
    if (violation) return violation.left;
    return constFalse(`${node.rightSource.toString()} never held before the trace ended`);
  }
  return { ...node, states: active };
}

function compileFormula(formula: Formula): Obligation {
  if (formula instanceof PureFormula) {
    return formula.value ? constTrue() : constFalse(formula.label);
  }
  if (formula instanceof ThunkFormula) {
    try {
      return compileFormula(formula.evaluate());
    } catch (err) {
      return constFalse(
        `extractor/predicate threw: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (formula instanceof NotFormula) {
    return { kind: "not", inner: compileFormula(formula.subformula) };
  }
  if (formula instanceof AndFormula) {
    return {
      kind: "and",
      left: compileFormula(formula.left),
      right: compileFormula(formula.right),
    };
  }
  if (formula instanceof OrFormula) {
    return {
      kind: "or",
      left: compileFormula(formula.left),
      right: compileFormula(formula.right),
    };
  }
  if (formula instanceof ImpliesFormula) {
    return {
      kind: "or",
      left: { kind: "not", inner: compileFormula(formula.left) },
      right: compileFormula(formula.right),
    };
  }
  if (formula instanceof NextFormula) {
    return { kind: "next", target: formula.subformula, label: formula.toString(), deferOnce: true };
  }
  if (formula instanceof AlwaysFormula) {
    return {
      kind: "always",
      source: formula.subformula,
      boundMs: formula.boundMs,
      startedAtMs: null,
      active: [],
    };
  }
  if (formula instanceof EventuallyFormula) {
    return {
      kind: "eventually",
      source: formula.subformula,
      boundMs: formula.boundMs,
      startedAtMs: null,
      active: [],
    };
  }
  if (formula instanceof UntilFormula) {
    return {
      kind: "until",
      leftSource: formula.left,
      rightSource: formula.right,
      states: [],
    };
  }
  return constFalse("unknown formula node");
}

function stepObligation(ob: Obligation, elapsedMs: number): Obligation {
  switch (ob.kind) {
    case "const":
      return ob;
    case "not":
      return stepNot(ob.inner, elapsedMs);
    case "and":
      return stepAnd(ob.left, ob.right, elapsedMs);
    case "or":
      return stepOr(ob.left, ob.right, elapsedMs);
    case "next":
      return ob.deferOnce
        ? { ...ob, deferOnce: false }
        : stepObligation(compileFormula(ob.target), elapsedMs);
    case "always":
      return stepAlways(ob, elapsedMs);
    case "eventually":
      return stepEventually(ob, elapsedMs);
    case "until":
      return stepUntil(ob, elapsedMs);
    default:
      return constFalse("unknown obligation");
  }
}

function finalizeObligation(ob: Obligation): { value: boolean; reason?: string } {
  switch (ob.kind) {
    case "const":
      return ob.reason ? { value: ob.value, reason: ob.reason } : { value: ob.value };
    case "not": {
      const inner = finalizeObligation(ob.inner);
      return inner.value
        ? {
            value: false,
            reason: `negated formula held at end of trace${inner.reason ? `: ${inner.reason}` : ""}`,
          }
        : { value: true };
    }
    case "and": {
      const left = finalizeObligation(ob.left);
      if (!left.value) return left;
      return finalizeObligation(ob.right);
    }
    case "or": {
      const left = finalizeObligation(ob.left);
      if (left.value) return { value: true };
      return finalizeObligation(ob.right);
    }
    case "next":
      return { value: false, reason: `${ob.label} had no subsequent state` };
    case "always": {
      for (const child of ob.active) {
        const res = finalizeObligation(child);
        if (!res.value) return res;
      }
      return { value: true };
    }
    case "eventually": {
      for (const child of ob.active) {
        if (finalizeObligation(child).value) return { value: true };
      }
      return {
        value: false,
        reason: `${ob.source.toString()} never held before the trace ended`,
      };
    }
    case "until": {
      let leftFailure: { value: false; reason?: string } | null = null;
      for (const state of ob.states) {
        const right = finalizeObligation(state.right);
        if (right.value) {
          return leftFailure ?? { value: true };
        }
        const left = finalizeObligation(state.left);
        if (!left.value && !leftFailure) {
          leftFailure = { value: false, ...(left.reason ? { reason: left.reason } : {}) };
        }
      }
      return (
        leftFailure ?? {
          value: false,
          reason: `${ob.rightSource.toString()} never held before the trace ended`,
        }
      );
    }
    default:
      return { value: false, reason: "unknown obligation" };
  }
}

export interface PropertyStepResult {
  readonly status: TruthValue;
  readonly reason?: string;
}

export interface PropertyFinalResult {
  readonly status: "true" | "false";
  readonly reason?: string;
}

export interface PropertyEvaluator {
  readonly name: string;
  readonly formula: Formula;
  step(elapsedMs: number): PropertyStepResult;
  finalize(): PropertyFinalResult;
}

/**
 * Compile a temporal formula into an incremental finite-trace evaluator.
 * Once resolved to `"true"` or `"false"`, subsequent calls keep that verdict.
 */
export function createPropertyEvaluator(name: string, formula: Formula): PropertyEvaluator {
  let obligation: Obligation | null = null;

  return {
    name,
    formula,
    step(elapsedMs: number): PropertyStepResult {
      if (!Number.isFinite(elapsedMs) || elapsedMs < 0) {
        throw new RangeError(
          `elapsedMs must be a non-negative finite number, got ${String(elapsedMs)}`,
        );
      }
      if (obligation === null) {
        const initial = compileFormula(formula);
        // The first step evaluates the current state while new next obligations defer once.
        obligation = stepObligation(initial, elapsedMs);
      } else if (obligation.kind !== "const") {
        obligation = stepObligation(obligation, elapsedMs);
      }
      const status = truthOf(obligation);
      const reason = reasonOf(obligation);
      return reason !== undefined ? { status, reason } : { status };
    },
    finalize(): PropertyFinalResult {
      if (obligation === null) {
        return { status: "false", reason: "property was never evaluated on any state" };
      }
      const final = finalizeObligation(obligation);
      obligation = final.value
        ? constTrue()
        : constFalse(final.reason ?? `${name} violated at end of trace`);
      return final.value
        ? { status: "true" }
        : { status: "false", reason: final.reason ?? `${name} violated at end of trace` };
    },
  };
}
