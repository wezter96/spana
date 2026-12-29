import { isRecord } from "../core/type-guards.js";

// The few schema types spana.config.ts needs, with Zod's names, rules and messages. Every run
// validates its config before the first test, and loading Zod for it took about a sixth of the
// startup time. config-check.law.test.ts compares it with Zod.

export interface CheckIssue {
  path: PropertyKey[];
  message: string;
  /** The value has the wrong type, so later checks on it would only repeat the problem. */
  fatal: boolean;
}

export class ConfigCheckError extends Error {
  override readonly name = "ConfigCheckError";
  constructor(readonly issues: ReadonlyArray<Pick<CheckIssue, "path" | "message">>) {
    super(
      issues.map((issue) => `${issue.path.map(String).join(".")}: ${issue.message}`).join("\n"),
    );
  }
}

/** Gives the value, or nothing when an issue says why there is none. */
type Run<T> = (input: unknown, issues: CheckIssue[]) => { readonly value: T } | undefined;

export class Schema<T, Optional extends boolean = false> {
  constructor(
    readonly run: Run<T>,
    readonly optional: Optional,
  ) {}

  /** The key may be absent. */
  exactOptional(): Schema<T, true> {
    return new Schema(this.run, true);
  }

  parse(input: unknown): T {
    const issues: CheckIssue[] = [];
    const found = this.run(input, issues);
    if (!found || issues.length > 0) throw new ConfigCheckError(issues);
    return found.value;
  }
}

/** A schema whose value passes more checks once its type is right. */
class Checked<T> extends Schema<T> {
  constructor(run: Run<T>) {
    super(run, false);
  }

  protected with(check: (value: T) => { message: string; fatal?: boolean } | undefined): Run<T> {
    return (input, issues) => {
      const start = issues.length;
      const found = this.run(input, issues);
      if (!found || issues.slice(start).some((issue) => issue.fatal)) return found;
      const failed = check(found.value);
      if (failed) issues.push({ path: [], fatal: false, ...failed });
      return found;
    };
  }
}

class StringSchema extends Checked<string> {
  min(length: number, message?: string): StringSchema {
    return new StringSchema(
      this.with((value) =>
        Array.from(value).length >= length
          ? undefined
          : {
              message:
                message ?? `Too small: expected string to have >=${String(length)} characters`,
            },
      ),
    );
  }

  /** An absolute URL; surrounding spaces and line breaks are dropped, as the URL parser does. */
  url(): Schema<string> {
    const checked = this.with((value) =>
      URL.canParse(value.trim()) ? undefined : { message: "Invalid URL" },
    );
    return new Schema((input, issues) => {
      const start = issues.length;
      const found = checked(input, issues);
      if (!found || issues.length > start) return found;
      return { value: found.value.trim().replaceAll(/[\t\n\r]/g, "") };
    }, false);
  }
}

class NumberSchema extends Checked<number> {
  private bound(ok: (value: number) => boolean, message: string): NumberSchema {
    return new NumberSchema(this.with((value) => (ok(value) ? undefined : { message })));
  }
  min(limit: number): NumberSchema {
    return this.bound((n) => n >= limit, `Too small: expected number to be >=${String(limit)}`);
  }
  max(limit: number): NumberSchema {
    return this.bound((n) => n <= limit, `Too big: expected number to be <=${String(limit)}`);
  }
  positive(): NumberSchema {
    return this.bound((n) => n > 0, "Too small: expected number to be >0");
  }
  nonnegative(): NumberSchema {
    return this.min(0);
  }
  int(): NumberSchema {
    return new NumberSchema(
      this.with((value) => {
        if (!Number.isInteger(value)) return { message: wrongType("int", value), fatal: true };
        if (Number.isSafeInteger(value)) return undefined;
        return {
          message:
            value > 0
              ? `Too big: expected int to be <=${String(Number.MAX_SAFE_INTEGER)}`
              : `Too small: expected int to be >=${String(Number.MIN_SAFE_INTEGER)}`,
        };
      }),
    );
  }
}

function typeName(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "number") return Number.isFinite(value) ? "number" : String(value);
  if (Array.isArray(value)) return "array";
  if (typeof value === "object" && Object.getPrototypeOf(value) !== Object.prototype) {
    const maker: unknown = Reflect.get(value, "constructor");
    if (typeof maker === "function") return maker.name;
  }
  return typeof value;
}

const wrongType = (expected: string, value: unknown) =>
  `Invalid input: expected ${expected}, received ${typeName(value)}`;

function typed<T>(expected: string, is: (value: unknown) => value is T): Run<T> {
  return (input, issues) => {
    if (is(input)) return { value: input };
    issues.push({ path: [], message: wrongType(expected, input), fatal: true });
    return undefined;
  };
}

export const string = () => new StringSchema(typed("string", (value) => typeof value === "string"));
export const number = () =>
  new NumberSchema(typed("number", (value): value is number => Number.isFinite(value)));
export const boolean = () =>
  new Schema(
    typed("boolean", (value) => typeof value === "boolean"),
    false,
  );
export const nullValue = () =>
  new Schema(
    typed("null", (value) => value === null),
    false,
  );
export const undefinedValue = () =>
  new Schema(
    typed("undefined", (value) => value === undefined),
    false,
  );
export const unknown = () => new Schema<unknown>((value) => ({ value }), false);

export function instanceOf<T>(maker: new (...args: never[]) => T): Schema<T> {
  return new Schema(
    typed(maker.name, (value): value is T => value instanceof maker),
    false,
  );
}

export function oneOf<const T extends string>(options: readonly [T, ...T[]]): Schema<T> {
  const names = options.map((option) => JSON.stringify(option)).join("|");
  const message =
    options.length === 1
      ? `Invalid input: expected ${names}`
      : `Invalid option: expected one of ${names}`;
  return new Schema((input, issues) => {
    const found = options.find((option) => option === input);
    if (found !== undefined) return { value: found };
    issues.push({ path: [], message, fatal: true });
    return undefined;
  }, false);
}

export function custom<T>(
  is: (value: unknown) => value is T,
  message = "Invalid input",
): Schema<T> {
  return new Schema((input, issues) => {
    if (is(input)) return { value: input };
    issues.push({ path: [], message, fatal: true });
    return undefined;
  }, false);
}

export function lazy<T>(schema: () => Schema<T>): Schema<T> {
  let built: Schema<T> | undefined;
  return new Schema((input, issues) => (built ??= schema()).run(input, issues), false);
}

function runAt<T>(
  schema: Schema<T, boolean>,
  input: unknown,
  key: PropertyKey,
  issues: CheckIssue[],
): { readonly value: T } | undefined {
  const start = issues.length;
  const found = schema.run(input, issues);
  for (const issue of issues.slice(start)) issue.path.unshift(key);
  return found;
}

export function array<T>(element: Schema<T>): Schema<T[]> {
  return new Schema((input, issues) => {
    if (!Array.isArray(input)) {
      issues.push({ path: [], message: wrongType("array", input), fatal: true });
      return undefined;
    }
    const out: T[] = [];
    // Array.from also visits holes.
    Array.from(input).forEach((item: unknown, index) => {
      const found = runAt(element, item, index, issues);
      if (found) out.push(found.value);
    });
    return out.length === input.length ? { value: out } : undefined;
  }, false);
}

/** Zod's plain object: made by `{}`, `Object.create(null)` or a realm's own Object. */
function isPlainObject(value: unknown): value is Record<PropertyKey, unknown> {
  if (!isRecord(value)) return false;
  const maker = value["constructor"];
  if (typeof maker !== "function") return true;
  const prototype: unknown = maker.prototype;
  return isRecord(prototype) && Object.hasOwn(prototype, "isPrototypeOf");
}

export function record<T>(key: Schema<string>, element: Schema<T>): Schema<Record<string, T>> {
  return new Schema((input, issues) => {
    if (!isPlainObject(input)) {
      issues.push({ path: [], message: wrongType("record", input), fatal: true });
      return undefined;
    }
    const out: Record<string, T> = {};
    for (const name of Reflect.ownKeys(input)) {
      if (name === "__proto__" || !Object.prototype.propertyIsEnumerable.call(input, name))
        continue;
      const keyIssues: CheckIssue[] = [];
      const outName = key.run(name, keyIssues);
      if (!outName || keyIssues.length > 0) {
        issues.push({ path: [name], message: "Invalid key in record", fatal: true });
        continue;
      }
      const found = runAt(element, input[name], name, issues);
      if (found) out[outName.value] = found.value;
    }
    return { value: out };
  }, false);
}

type Output<S> = S extends Schema<infer T, boolean> ? T : never;

export function union<const T extends readonly unknown[]>(options: {
  readonly [K in keyof T]: Schema<T[K]>;
}): Schema<T[number]> {
  return new Schema((input, issues) => {
    const close: Array<{ found: { readonly value: T[number] }; issues: CheckIssue[] }> = [];
    for (const option of options) {
      const own: CheckIssue[] = [];
      const found = option.run(input, own);
      if (!found) continue;
      if (own.length === 0) return found;
      if (!own.some((issue) => issue.fatal)) close.push({ found, issues: own });
    }
    // Only one option had the right type: its problems say more than "Invalid input".
    const [only] = close;
    if (only && close.length === 1) {
      issues.push(...only.issues);
      return only.found;
    }
    issues.push({ path: [], message: "Invalid input", fatal: true });
    return undefined;
  }, false);
}

export type Shape = Record<string, Schema<unknown, boolean>>;
type OptionalKeys<S extends Shape> = {
  [K in keyof S]: S[K] extends Schema<unknown, true> ? K : never;
}[keyof S];
type ObjectOutput<S extends Shape> = {
  [K in Exclude<keyof S, OptionalKeys<S>>]: Output<S[K]>;
} & { [K in OptionalKeys<S>]?: Output<S[K]> };

/**
 * JS configs often derive optional settings from the environment, so a declared key set to
 * undefined counts as absent. An unknown key is an error even when unset, unless `unknownKeys`
 * is "drop". Fields are built on first use: a run only pays for the sections its config sets.
 */
export function object<S extends Shape>(
  shape: () => S,
  unknownKeys: "error" | "drop" = "error",
): Schema<ObjectOutput<S>> {
  let built: S | undefined;
  return new Schema((input, issues) => {
    if (!isRecord(input)) {
      issues.push({ path: [], message: wrongType("object", input), fatal: true });
      return undefined;
    }
    const fields = (built ??= shape());
    const out: Record<string, unknown> = {};
    let complete = true;
    for (const [key, field] of Object.entries(fields)) {
      // Read directly, so getters on a config class's prototype count too.
      const value = input[key];
      if (value === undefined && field.optional) continue;
      const found = runAt(field, value, key, issues);
      if (!found) complete = false;
      else if (value !== undefined) out[key] = found.value;
    }
    if (unknownKeys === "error") {
      const extra: string[] = [];
      for (const key in input) if (!Object.hasOwn(fields, key)) extra.push(key);
      if (extra.length > 0) {
        const names = extra.map((key) => JSON.stringify(key)).join(", ");
        const message = `Unrecognized key${extra.length > 1 ? "s" : ""}: ${names}`;
        issues.push({ path: [], message, fatal: false });
      }
    }
    // Every field of S was checked, and each required one that is missing was reported.
    const isOutput = (value: object): value is ObjectOutput<S> => value === out && complete;
    return isOutput(out) ? { value: out } : undefined;
  }, false);
}
