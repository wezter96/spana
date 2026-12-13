import { Context, type Deferred } from "effect";
import type { DialogHandlerError, RouteHandlerError } from "./handlers.js";

/**
 * `true` while a route or dialog handler runs. The page action that triggered the event holds the
 * session's action permit until the event is resolved, so native operations fail fast here
 * instead of waiting for that permit forever.
 */
export const InHandler: Context.Reference<boolean> = Context.Reference<boolean>(
  "spana-test/effect/InHandler",
  { defaultValue: () => false },
);

/** A failure of a scoped route or dialog handler. */
export type HandlerError = RouteHandlerError | DialogHandlerError;

/**
 * Where handler failures go: the native flow runner provides one per flow and races the body
 * against it, so a failing handler fails the flow. `undefined` outside a native flow.
 */
export const HandlerFailures: Context.Reference<
  Deferred.Deferred<never, HandlerError> | undefined
> = Context.Reference<Deferred.Deferred<never, HandlerError> | undefined>(
  "spana-test/effect/HandlerFailures",
  { defaultValue: () => undefined },
);
