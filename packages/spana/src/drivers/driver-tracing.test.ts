import { runEffectPromise } from "../effect/runtime.js";
import { describe, expect, test } from "bun:test";
import { Effect, Tracer } from "effect";
import { DriverError } from "../errors.js";
import {
  SpanNameGenerator,
  TracerAttributeFilter,
  TracerDisabledWhen,
  urlAttributes,
  withDriverSpan,
} from "./driver-tracing.js";

function makeRecordingTracer() {
  const spans: Tracer.NativeSpan[] = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  return { spans, tracer };
}

describe("urlAttributes", () => {
  test("keeps scheme, host and port but never the path or query", () => {
    expect(urlAttributes("https://user:pass@example.com:8443/account/42?token=secret")).toEqual({
      "url.scheme": "https",
      "server.address": "example.com",
      "server.port": 8443,
    });
    expect(urlAttributes("myapp://profile/settings")).toEqual({ "url.scheme": "myapp" });
    expect(urlAttributes("not a url")).toEqual({});
  });
});

describe("withDriverSpan", () => {
  test("emits a client span with the operation attributes", async () => {
    const { spans, tracer } = makeRecordingTracer();
    await runEffectPromise(
      withDriverSpan(Effect.void, { service: "App", method: "tap" }).pipe(
        Effect.provideService(Tracer.Tracer, tracer),
      ),
    );
    expect(spans).toHaveLength(1);
    const firstSpan = spans[0];
    if (!firstSpan) throw new Error("expected span");
    expect(firstSpan.name).toBe("Spana.tap");
    expect(firstSpan.kind).toBe("client");
    expect(firstSpan.attributes.get("spana.method")).toBe("tap");
    expect(firstSpan.attributes.get("spana.service")).toBe("App");
  });

  test("records the error tag, not the error message", async () => {
    const { spans, tracer } = makeRecordingTracer();
    await runEffectPromise(
      withDriverSpan(Effect.fail(new DriverError({ message: "secret text" })), {
        service: "App",
        method: "inputText",
      }).pipe(Effect.flip, Effect.provideService(Tracer.Tracer, tracer)),
    );
    const firstSpan = spans[0];
    if (!firstSpan) throw new Error("expected span");
    expect(firstSpan.attributes.get("spana.error.tag")).toBe("DriverError");
    expect([...firstSpan.attributes.values()]).not.toContain("secret text");
  });

  test("TracerDisabledWhen suppresses spans", async () => {
    const { spans, tracer } = makeRecordingTracer();
    await runEffectPromise(
      withDriverSpan(Effect.void, { service: "App", method: "tap" }).pipe(
        Effect.provideService(Tracer.Tracer, tracer),
        Effect.provideService(TracerDisabledWhen, () => true),
      ),
    );
    expect(spans).toHaveLength(0);
  });

  test("TracerAttributeFilter drops attributes", async () => {
    const { spans, tracer } = makeRecordingTracer();
    await runEffectPromise(
      withDriverSpan(Effect.void, { service: "App", method: "tap" }).pipe(
        Effect.provideService(Tracer.Tracer, tracer),
        Effect.provideService(TracerAttributeFilter, (name) => name !== "spana.method"),
      ),
    );
    const firstSpan = spans[0];
    if (!firstSpan) throw new Error("expected span");
    expect(firstSpan.attributes.has("spana.method")).toBe(false);
  });

  test("SpanNameGenerator renames spans", async () => {
    const { spans, tracer } = makeRecordingTracer();
    await runEffectPromise(
      withDriverSpan(Effect.void, { service: "App", method: "tap" }).pipe(
        Effect.provideService(Tracer.Tracer, tracer),
        Effect.provideService(SpanNameGenerator, () => "custom.span"),
      ),
    );
    expect(spans[0]?.name).toBe("custom.span");
  });
});
