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

  test("keeps exact IPv6, default-port, zero-port, and websocket boundaries", () => {
    expect(urlAttributes("http://[2001:db8::1]:8080/path?token=secret")).toEqual({
      "url.scheme": "http",
      "server.address": "2001:db8::1",
      "server.port": 8080,
    });
    expect(urlAttributes("https://example.com:443/secret")).toEqual({
      "url.scheme": "https",
      "server.address": "example.com",
    });
    expect(urlAttributes("ws://example.com:0/socket")).toEqual({
      "url.scheme": "ws",
      "server.address": "example.com",
      "server.port": 0,
    });
    expect(urlAttributes("wss://example.com/socket")).toEqual({
      "url.scheme": "wss",
      "server.address": "example.com",
    });
  });

  test("omits hosts and ports for non-network custom schemes", () => {
    expect(urlAttributes("myapp://user@example.com:8443/profile?token=secret")).toEqual({
      "url.scheme": "myapp",
    });
    expect(urlAttributes("file:///tmp/secret")).toEqual({ "url.scheme": "file" });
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

  test("hostile error tag getters cannot replace the original failure", async () => {
    const { spans, tracer } = makeRecordingTracer();
    const failure = {};
    Object.defineProperty(failure, "_tag", {
      enumerable: true,
      get() {
        throw new Error("tag getter boom");
      },
    });

    const result = await runEffectPromise(
      withDriverSpan(Effect.fail(failure), { service: "App", method: "inputText" }).pipe(
        Effect.flip,
        Effect.provideService(Tracer.Tracer, tracer),
      ),
    );
    expect(result).toBe(failure);
    expect(spans[0]?.attributes.get("spana.error.tag")).toBe("Unknown");
  });

  test("non-tagged and non-string-tagged errors use safe fallback names", async () => {
    const { spans, tracer } = makeRecordingTracer();
    for (const failure of [
      new TypeError("secret type"),
      Object.fromEntries([["_tag", "CustomFailure"]]),
      Object.fromEntries([["_tag", 42]]),
      "plain failure",
    ]) {
      await runEffectPromise(
        withDriverSpan(Effect.fail(failure), { service: "App", method: "tap" }).pipe(
          Effect.flip,
          Effect.provideService(Tracer.Tracer, tracer),
        ),
      );
    }
    expect(spans.map((span) => span.attributes.get("spana.error.tag"))).toEqual([
      "TypeError",
      "CustomFailure",
      "Unknown",
      "Unknown",
    ]);
  });

  test("undefined and throwing custom attributes cannot hide operation identity", async () => {
    const { spans, tracer } = makeRecordingTracer();
    await runEffectPromise(
      withDriverSpan(Effect.void, { service: "App", method: "tap" }, () => ({
        kept: "yes",
        omitted: undefined,
      })).pipe(Effect.provideService(Tracer.Tracer, tracer)),
    );
    await runEffectPromise(
      withDriverSpan(Effect.void, { service: "App", method: "swipe" }, () => {
        throw new Error("attributes exploded");
      }).pipe(Effect.provideService(Tracer.Tracer, tracer)),
    );
    expect(spans[0]?.attributes.get("kept")).toBe("yes");
    expect(spans[0]?.attributes.has("omitted")).toBe(false);
    expect(spans[1]?.attributes.get("spana.service")).toBe("App");
    expect(spans[1]?.attributes.get("spana.method")).toBe("swipe");
  });

  test("disabled trace propagation suppresses driver spans", async () => {
    const { spans, tracer } = makeRecordingTracer();
    await runEffectPromise(
      withDriverSpan(Effect.void, { service: "App", method: "tap" }).pipe(
        Effect.provideService(Tracer.Tracer, tracer),
        Effect.provideService(Tracer.DisablePropagation, true),
      ),
    );
    expect(spans).toHaveLength(0);
  });

  test("Effect tracing disabled suppresses driver spans", async () => {
    const { spans, tracer } = makeRecordingTracer();
    await runEffectPromise(
      withDriverSpan(Effect.void, { service: "App", method: "tap" }).pipe(
        Effect.withTracerEnabled(false),
        Effect.provideService(Tracer.Tracer, tracer),
      ),
    );
    expect(spans).toHaveLength(0);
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
