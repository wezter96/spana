# `spana-test/effect` (experimental)

Effect-native flows and operations over Spana's shared smart coordinator and raw drivers. The
Promise API (`spana-test`) is preserved; this entry is for programs written with your own `effect`
(4.1.x, a peer dependency of this entry).

```ts
import { Effect, Schema } from "effect";
import * as Spana from "spana-test/effect";

const name = Spana.locator({ testID: "name" }); // reusable selector
const greet = Spana.locator({ testID: "greet" });

export default Spana.flow(
  "greets the user",
  { tags: ["smoke"], maxConcurrentActions: 1 },
  Effect.gen(function* () {
    yield* Spana.navigate("/");
    yield* name.fill("Ada");
    yield* greet.tap();
    yield* Spana.expectText({ testID: "out" }, "Hello, Ada");
    // Page results are `unknown`; decode them instead of asserting their type.
    const title = yield* Spana.evaluateSchema(Schema.String, "document.title");
    yield* Effect.log(`title: ${title}`);
    // A second isolated browser context, closed with the scope (web drivers only).
    yield* Effect.scoped(
      Effect.gen(function* () {
        const other = yield* Spana.isolatedContext({ url: "/" });
        yield* greet.expectVisible().pipe(Spana.withSession(other));
      }),
    );
  }),
);
```

- **Services.** A body may require `AppSession` (the flow's driver, coordinator and report
  recorder), `FlowInfo` and `Scope`. Inject your own services inside the body with
  `Effect.provideService` / `Effect.provide(layer)`; such layers may require `AppSession`.
- **Errors.** Operations fail with the tagged errors of `spana-test`: `ElementNotFoundError`,
  `WaitTimeoutError`, `TextMismatchError`, `DriverError` (and `Schema.SchemaError` for
  `evaluateSchema`, reported as that step's failure). Use `Effect.catchTag`.
- **Concurrency.** Each session runs at most `maxConcurrentActions` operations at once (default 1),
  so `Effect.all(..., { concurrency: "unbounded" })` bounds active operation fibers.
  A driver call backed by a non-cancellable Promise may continue after interruption; its permit
  cannot prevent that external call from overlapping later work. Prefer scoped isolated sessions
  and avoid resuming input on an interrupted shared session.
- **Lifecycles.** `isolatedContext()` and `scopedAppSession()` close with their scope on success,
  failure or interruption (bounded, logged close). A closed session rejects further operations.
  A flow timeout interrupts the body; the runner waits (bounded) for its finalizers before it
  reports and runs the next flow.
- **Reports and tracing.** Native steps are recorded like Promise app steps (an interrupted step
  is reported failed with `interrupted`) and emit the same `Spana.<method>` driver spans, nested
  in your spans.
- **Platforms.** Operations run on any driver the coordinator supports; `navigate`/`currentUrl`
  need a driver with deep links or page URLs, `evaluate*` needs a web or webview context and
  `isolatedContext` needs a web driver with isolated contexts (it fails with a `DriverError`
  naming the platform elsewhere). The surface is deliberately small: use the Promise API for
  everything else.
- **Predicate waits.** `yield* Spana.waitForFunction("document.readyState === 'complete'")`
  uses the same interruptible two-stage host polling as the Promise API (25 ms startup slots,
  then 100 ms). Set a positive `pollInterval` to keep a fixed interval. The result is `unknown`;
  decode it with a Schema. This does not make Promise-backed driver evaluation cancellable.
- **Route and dialog handlers (web drivers).** `Spana.route(matcher, handler, options?)` and
  `Spana.onDialog(handler, options?)` register an Effect handler for the current scope and remove
  it when the scope closes. The handler runs with the services of the fiber that registered it.

  ```ts
  yield *
    Spana.route("**/api/user", (req) =>
      Effect.gen(function* () {
        const fixtures = yield* Fixtures; // your own service
        if (req.request.method !== "GET") return yield* req.continue();
        yield* req.fulfill({ status: 200, json: { name: fixtures.user } });
      }),
    );
  yield *
    Spana.onDialog((dialog) => (dialog.type === "prompt" ? dialog.accept("yes") : dialog.dismiss));
  ```

  Each event is resolved once: by the handler (`continue`, `fallback`, `abort`, `fulfill`;
  `accept`, `dismiss`), otherwise by the driver's fallback (route: continue to the network;
  dialog: dismiss) when the handler leaves it unresolved, fails, times out or is interrupted. An
  event the handler already resolved is **not rolled back** if the handler fails afterwards. A
  failure (`RouteHandlerError` with `matcher` and `method`, or `DialogHandlerError`) fails the
  running native flow; outside a flow it is the registration's `failures` effect.
  `options.timeoutMs` (route 30 s, dialog 10 s by default) is a per-event budget that includes
  waiting for one of `options.concurrency` slots; interruption only takes effect at
  interruptible points, and a request method already sent to the browser is abandoned, not
  cancelled. Native operations (`tap`, `navigate`, ...) fail fast inside any handler: the page
  action that triggered the event holds its session's permit until the event is resolved. One
  scoped dialog handler per session; it shares the driver's single dialog slot with the Promise
  `app.onDialog` (last one set wins), and a reset that fails or times out leaves the session's
  slot unusable for further scoped dialog handlers rather than racing a late reset.

- **Skipping.** `yield* Spana.skipFlow("reason")` reports the flow as skipped.

## With `@effect/vitest` (outside the flow runner)

Build the session from a driver acquisition with `appSessionLayer`. Use `it.live`: Spana's waits
poll on the clock, which `it.effect`'s `TestClock` freezes (or advance it with `TestClock.adjust`).

```ts
import { it, expect } from "@effect/vitest";
import { Effect } from "effect";
import * as Spana from "spana-test/effect";

const SessionLive = Spana.appSessionLayer(
  acquireDriver, // Effect<{ driver, close }, E, R>: your driver and how to close it
  { appId: "https://app.test", platform: "web", coordinator: { parse } },
);

it.live("signs in", () =>
  Effect.gen(function* () {
    yield* Spana.locator({ testID: "login" }).tap();
    const text = yield* Spana.getText({ testID: "title" });
    expect(text).toBe("Welcome");
  }).pipe(Effect.provide(SessionLive)),
);
```

Verified with the packed package, `vitest@5.0.0`, `@effect/vitest@4.1.7` and a separately
installed `effect@4.1.7`: strict type check without `skipLibCheck` (TypeScript 7) and runtime,
including a caller-implemented `RawDriverService`. The entry's declarations import your `effect`
(the main `spana-test` entries keep their standalone vendored declarations).
