---
title: Effect Integration
description: Use Spana's Effect-native core with effectFlow(), Effect.fn, scoped resources and Stream-based events.
---

Spana is built on [Effect](https://effect.website/) and exposes it where it helps. You can use the promise API, the Effect API, or both in the same suite.

## Two APIs, one flow model

`flow()` stays the default: async/await with `app` and `expect`.

```ts
import { flow } from "spana-test";

export default flow("user can log in", async ({ app, expect }) => {
  await app.tap({ testID: "email-input" });
  await app.inputText("user@example.com");
  await app.tap({ testID: "login-button" });
  await expect({ testID: "home-screen" }).toBeVisible();
});
```

`effectFlow()` gives you the same context, but every async `app` method is a `yield*`-able `Effect` that fails with a typed `DriverError`:

```ts
import { effectFlow } from "spana-test";
import { Effect } from "effect";

export default effectFlow("user can log in", (ctx) =>
  Effect.gen(function* () {
    yield* ctx.app.tap({ testID: "email-input" });
    yield* ctx.app.inputText("user@example.com");
    yield* ctx.app.tap({ testID: "login-button" });
    yield* Effect.promise(() => ctx.expect({ testID: "home-screen" }).toBeVisible());
  }),
);
```

Use `effectify()` to get the same Effect-shaped view of any promise-returning object, so both styles can share helpers:

```ts
import { effectify } from "spana-test";

const effectApp = effectify(ctx.app);
yield* effectApp.tap({ testID: "save" });
```

## What is Effect-native

- **Drivers:** every `RawDriverService` operation returns `Effect<A, DriverError>`, including the native Android and iOS drivers and the web CDP/Playwright drivers.
- **Resources:** sessions, runtime handles and CLI cleanups are released through Effect `Scope`s, so bail-outs and interrupts do not strand daemons or browsers.
- **Runner:** parallel workers are Effect fibers; retries use `Effect.sleep` and the scheduler closes with `Effect.ensuring`.
- **Studio:** the backend runs on `ManagedRuntime` + `Layer`.

## Driver spans

Every `app` operation in a flow emits an Effect client span named `Spana.<method>`. Spans carry only low-risk data: the service and method name, plus the error tag on failure. Selectors, typed text, coordinates, headers, cookies and storage are never recorded. Custom Effect code can wrap its own operations with `withDriverSpan(effect, { service, method })`.

Tune them per effect with `Effect.provideService`:

```ts
import { SpanNameGenerator, TracerAttributeFilter, TracerDisabledWhen } from "spana-test";
import { Effect } from "effect";

const program = anEffect.pipe(
  Effect.provideService(TracerDisabledWhen, (op) => op.method === "dumpHierarchy"),
  Effect.provideService(TracerAttributeFilter, (name) => name !== "server.address"),
  Effect.provideService(SpanNameGenerator, (op) => `spana.${op.method}`),
);
```

## Prefer Effect.fn for named operations

Use `Effect.gen` for inline composition. Use `Effect.fn` when you name a reusable operation that returns an Effect: it gives the span a name and keeps stack traces useful.

```ts
import { Effect } from "effect";

const loadProfile = Effect.fn("loadProfile")(function* (id: string) {
  return yield* fetchProfile(id);
});
```

## Interop rules

- `Effect.tryPromise` for code that can reject; `Effect.promise` only for code that never rejects.
- Keep `Effect.runPromise` at the outer edge of a program, not inside an Effect.
- Use `Effect.timeout`, `Effect.all` and `Effect.retry` around app actions instead of hand-written timers.
