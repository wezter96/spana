import { Context, Effect, type Predicate, References, Tracer } from "effect";
import type { RawDriverService } from "./raw-driver.js";

/**
 * Effect `Tracer` integration for driver operations.
 *
 * Every driver method that returns an Effect emits a client span while
 * respecting Effect's tracing controls (`Effect.withTracerEnabled`,
 * `Tracer.DisablePropagation`, `Effect.withTracerTiming`, `Effect.annotateSpans`).
 * Payloads that could carry user data (selectors, text, coordinates, headers,
 * cookies, storage, HTML) are never recorded: only the service, method, URL
 * scheme/host/port and the error tag are attached.
 */

export interface SpanOperation {
  readonly service: string;
  readonly method: string;
}

/** Predicate that disables driver spans for matching operations. Defaults to tracing everything. */
export const TracerDisabledWhen: Context.Reference<Predicate.Predicate<SpanOperation>> =
  Context.Reference<Predicate.Predicate<SpanOperation>>("spana/tracer/TracerDisabledWhen", {
    defaultValue: () => () => false,
  });

/** Drops driver span attributes by name. Defaults to keeping everything. */
export const TracerAttributeFilter: Context.Reference<
  (attributeName: string, operation: SpanOperation) => boolean
> = Context.Reference<(attributeName: string, operation: SpanOperation) => boolean>(
  "spana/tracer/TracerAttributeFilter",
  { defaultValue: () => () => true },
);

/** Names driver spans. Defaults to `Spana.<method>`. */
export const SpanNameGenerator: Context.Reference<(operation: SpanOperation) => string> =
  Context.Reference<(operation: SpanOperation) => string>("spana/tracer/SpanNameGenerator", {
    defaultValue: () => (operation) => `Spana.${operation.method}`,
  });

const NETWORK_SCHEMES = new Set(["http", "https", "ws", "wss"]);

/**
 * Safe URL attributes: scheme, host and port only. Path, query and fragment are
 * never recorded because they can carry identifiers or secrets.
 */
export function urlAttributes(rawUrl: string): Record<string, unknown> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return {};
  }
  const scheme = url.protocol.replace(/:$/, "");
  if (!NETWORK_SCHEMES.has(scheme)) return { "url.scheme": scheme };
  const hostname = url.hostname.replaceAll(/^\[|\]$/g, "");
  const port = url.port === "" ? undefined : Number(url.port);
  return {
    "url.scheme": scheme,
    ...(hostname !== "" ? { "server.address": hostname } : {}),
    ...(port !== undefined ? { "server.port": port } : {}),
  };
}

function errorTag(error: unknown): string {
  if (error !== null && typeof error === "object" && "_tag" in error) {
    const tag = error._tag;
    if (typeof tag === "string") return tag;
  }
  return error instanceof Error ? error.name : "Unknown";
}

/** Wrap one Effect in a driver span, unless tracing is disabled for it. */
export function withDriverSpan<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  operation: SpanOperation,
  attributes?: () => Record<string, unknown>,
): Effect.Effect<A, E, R> {
  return Effect.withFiber((fiber) => {
    if (!fiber.getRef(References.TracerEnabled) || fiber.getRef(Tracer.DisablePropagation)) {
      return effect;
    }
    if (fiber.getRef(TracerDisabledWhen)(operation)) return effect;

    const spanName = fiber.getRef(SpanNameGenerator)(operation);
    const attributeFilter = fiber.getRef(TracerAttributeFilter);
    const entries: Array<[string, unknown]> = [
      ["spana.service", operation.service],
      ["spana.method", operation.method],
    ];
    try {
      entries.push(...Object.entries(attributes?.() ?? {}));
    } catch {
      /* attribute extraction is best effort */
    }
    const filtered = Object.fromEntries(
      entries.filter(([key, value]) => value !== undefined && attributeFilter(key, operation)),
    );

    return Effect.withSpan(
      effect.pipe(
        Effect.tapError((error) =>
          Effect.annotateCurrentSpan("spana.error.tag", errorTag(error)),
        ),
      ),
      spanName,
      { kind: "client", attributes: filtered },
    );
  });
}

function attributesFor(method: string, args: unknown[]): Record<string, unknown> {
  if (method === "openLink" && typeof args[0] === "string") return urlAttributes(args[0]);
  return {};
}

/**
 * Wrap a driver so every method returning an Effect emits a span.
 * Non-Effect results pass through unchanged.
 */
export function withDriverTracing<T extends string = string, R extends string = string>(
  driver: RawDriverService<T, R>,
  service = "Driver",
): RawDriverService<T, R> {
  return new Proxy(driver, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      const method = String(property);
      return (...args: unknown[]) => {
        const result: unknown = Reflect.apply(value, target, args);
        if (!Effect.isEffect(result)) return result;
        return withDriverSpan(result, { service, method }, () => attributesFor(method, args));
      };
    },
  });
}
