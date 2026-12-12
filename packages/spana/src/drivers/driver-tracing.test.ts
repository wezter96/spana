import { describe, expect, test } from "bun:test";
import { Effect, Tracer } from "effect";
import { DriverError } from "../errors.js";
import type { RawDriverService } from "./raw-driver.js";
import {
  SpanNameGenerator,
  TracerAttributeFilter,
  TracerDisabledWhen,
  urlAttributes,
  withDriverTracing,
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

const fakeDriver = () =>
  ({
    tapAtCoordinate: (_x: number, _y: number) => Effect.void,
    inputText: (_text: string) => Effect.fail(new DriverError({ message: "secret text" })),
    openLink: (_url: string) => Effect.void,
    getRawPage: () => ({ raw: true }),
  }) as unknown as RawDriverService;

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

describe("withDriverTracing", () => {
  test("emits a client span with safe attributes", async () => {
    const { spans, tracer } = makeRecordingTracer();
    const driver = withDriverTracing(fakeDriver(), "Test");
    await Effect.runPromise(
      driver.tapAtCoordinate(10, 20).pipe(Effect.provideService(Tracer.Tracer, tracer)),
    );
    expect(spans).toHaveLength(1);
    expect(spans[0]!.name).toBe("Spana.tapAtCoordinate");
    expect(spans[0]!.kind).toBe("client");
    expect(spans[0]!.attributes.get("spana.method")).toBe("tapAtCoordinate");
    expect(spans[0]!.attributes.get("spana.service")).toBe("Test");
    expect([...spans[0]!.attributes.keys()]).not.toContain("x");
    expect([...spans[0]!.attributes.keys()]).not.toContain("y");
  });

  test("records the error tag, not the error message", async () => {
    const { spans, tracer } = makeRecordingTracer();
    const driver = withDriverTracing(fakeDriver());
    await Effect.runPromise(
      driver.inputText("secret text").pipe(
        Effect.flip,
        Effect.provideService(Tracer.Tracer, tracer),
      ),
    );
    expect(spans[0]!.attributes.get("spana.error.tag")).toBe("DriverError");
    expect([...spans[0]!.attributes.values()]).not.toContain("secret text");
  });

  test("records URL scheme and host for openLink", async () => {
    const { spans, tracer } = makeRecordingTracer();
    const driver = withDriverTracing(fakeDriver());
    await Effect.runPromise(
      driver
        .openLink("https://example.com:9443/private?q=1")
        .pipe(Effect.provideService(Tracer.Tracer, tracer)),
    );
    expect(spans[0]!.attributes.get("server.address")).toBe("example.com");
    expect(spans[0]!.attributes.get("server.port")).toBe(9443);
    expect([...spans[0]!.attributes.values()]).not.toContain(
      "https://example.com:9443/private?q=1",
    );
  });

  test("passes non-Effect results through", () => {
    const driver = withDriverTracing(fakeDriver());
    expect(driver.getRawPage?.()).toEqual({ raw: true });
  });

  test("TracerDisabledWhen suppresses spans", async () => {
    const { spans, tracer } = makeRecordingTracer();
    const driver = withDriverTracing(fakeDriver());
    await Effect.runPromise(
      driver
        .tapAtCoordinate(1, 2)
        .pipe(
          Effect.provideService(Tracer.Tracer, tracer),
          Effect.provideService(TracerDisabledWhen, () => true),
        ),
    );
    expect(spans).toHaveLength(0);
  });

  test("TracerAttributeFilter drops attributes", async () => {
    const { spans, tracer } = makeRecordingTracer();
    const driver = withDriverTracing(fakeDriver());
    await Effect.runPromise(
      driver
        .tapAtCoordinate(1, 2)
        .pipe(
          Effect.provideService(Tracer.Tracer, tracer),
          Effect.provideService(TracerAttributeFilter, (name) => name !== "spana.method"),
        ),
    );
    expect(spans[0]!.attributes.has("spana.method")).toBe(false);
  });

  test("SpanNameGenerator renames spans", async () => {
    const { spans, tracer } = makeRecordingTracer();
    const driver = withDriverTracing(fakeDriver());
    await Effect.runPromise(
      driver
        .tapAtCoordinate(1, 2)
        .pipe(
          Effect.provideService(Tracer.Tracer, tracer),
          Effect.provideService(SpanNameGenerator, () => "custom.span"),
        ),
    );
    expect(spans[0]!.name).toBe("custom.span");
  });
});
