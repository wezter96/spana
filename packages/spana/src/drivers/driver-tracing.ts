import { ifDefined, whenObj } from "../core/compact.js";
import { Context, Effect, Predicate, References, Tracer } from "effect";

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
    ...whenObj(hostname !== "", { "server.address": hostname }),
    ...ifDefined(port, (v) => ({ "server.port": v })),
  };
}

function errorTag(error: unknown): string {
  try {
    if (error !== null && typeof error === "object" && "_tag" in error) {
      const tag = error._tag;
      if (typeof tag === "string") return tag;
    }
  } catch {
    return "Unknown";
  }
  return Predicate.isError(error) ? error.name : "Unknown";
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
    // Without a tracer of the caller's nothing reads the span: only its name matters, in stacks.
    if (fiber.getRef(Tracer.Tracer) === Tracer.nativeTracer) {
      return Effect.withSpan(effect, spanName);
    }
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
        Effect.tapError((error) => Effect.annotateCurrentSpan("spana.error.tag", errorTag(error))),
      ),
      spanName,
      { kind: "client", attributes: filtered },
    );
  });
}
