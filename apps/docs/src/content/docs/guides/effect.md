---
title: Effect Integration
description: Use Spana's Effect-native core with effectFlow(), Effect.fn, scoped resources and Stream-based events.
---

Spana is built on [Effect](https://effect.website/) and exposes it where it helps. You can use the promise API, the Effect API, or both in the same suite.

To import Effect in your tests, install the compatible peer dependency alongside Spana.

```bash
npm install -D spana-test "effect@^4.1.0"
```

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
    yield* Effect.tryPromise(() => ctx.expect({ testID: "home-screen" }).toBeVisible());
  }),
);
```

Use `effectify(ctx.app)` for the compatibility view of an existing `PromiseApp`:

```ts
import { effectify } from "spana-test";

const effectApp = effectify(ctx.app);
yield * effectApp.tap({ testID: "save" });
const unsubscribe = effectApp.onRequest((request) => console.log(request.url));
unsubscribe(); // still synchronous, as are frame(), getPage(), cdp(), lastNavigationStatus()
```

For arbitrary objects, an explicit contract is required. JavaScript erases return types: calling a method to detect a Promise would execute actions eagerly, and checking whether its declaration uses `async` misses ordinary Promise-returning functions.

```ts
const api = effectify(
  { read: () => Promise.resolve(1), label: () => "ready", version: "1" },
  { read: "async", label: "sync", version: "value" },
);
yield * api.read(); // lazy; rerunning the Effect invokes read() again
api.label(); // synchronous; synchronous throws remain synchronous
```

Contracts recursively describe namespace objects. Synchronous factories and their return values remain raw; `frame()` returns the existing Promise-based frame helper, and `newContext()` resolves to the existing Promise-based context. Adapt those separately with a contract if needed. Promise callback parameters remain Promise callbacks. The `then` name is reserved to prevent accidental Promise assimilation of the adapter.

The `PromiseApp` view preserves the generic signatures of `evaluate`, `$eval`, `$$eval`, `waitForFunction`, API requests and `getPage`, plus the mouse overloads. Arbitrary higher-rank generic async functions cannot be reconstructed by TypeScript's conditional mapped types: write an explicitly typed wrapper for those rather than asserting a more precise result. Synchronous generic methods are preserved unchanged.

This is a compatibility bridge, not a native execution path: interrupting the Effect stops waiting, but cannot cancel an already-started Promise/device operation. Unexpected failures become `DriverError` with their original `cause`; existing `DriverError` objects are retained.

## Experimental: native operations (`spana-test/effect`)

`effectFlow()` and `effectify()` wrap the Promise API. The experimental `spana-test/effect` entry instead runs operations directly on Spana's coordinator and drivers, with precise tagged errors (`ElementNotFoundError`, `WaitTimeoutError`, `TextMismatchError`, `DriverError`), report steps and driver spans like the Promise API. Its surface is deliberately small and may change.

```ts
import { Effect, Schema } from "effect";
import * as Spana from "spana-test/effect";

export default Spana.flow(
  "shows the mocked user",
  Effect.gen(function* () {
    // Scoped: removed when the flow ends. Web drivers only.
    yield* Spana.route("**/api/user", (req) => req.fulfill({ status: 200, json: { name: "Ada" } }));
    yield* Spana.navigate("/");
    yield* Spana.locator({ testID: "load-user" }).tap();
    yield* Spana.expectText({ testID: "user-name" }, "Ada");
    const title = yield* Spana.evaluateSchema(Schema.String, "document.title");
    yield* Effect.log(title);
  }),
);
```

Know the limits before relying on cancellation: interrupting an operation stops waiting for it, but a driver call already sent to the device or browser is not cancelled. A route or dialog handler that fails after resolving its event does not undo that resolution. Native operations cannot run inside a handler. See [the full guide](https://github.com/wezter96/spana/blob/main/docs/examples/effect-native.md) for sessions, isolated contexts, handlers, `@effect/vitest` and these limits.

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
