import { Schema } from "effect";

// Assertion errors

export class ElementNotFoundError extends Schema.TaggedError<
  ElementNotFoundError,
  { readonly brand: unique symbol }
>()("ElementNotFoundError", {
  message: Schema.String,
  selector: Schema.Unknown,
  timeoutMs: Schema.optional(Schema.Finite),
}) {}

export class TextMismatchError extends Schema.TaggedError<
  TextMismatchError,
  { readonly brand: unique symbol }
>()("TextMismatchError", {
  message: Schema.String,
  expected: Schema.String,
  actual: Schema.optional(Schema.String),
  selector: Schema.Unknown,
}) {}

// Timeout errors

export class TimeoutError extends Schema.TaggedError<
  TimeoutError,
  { readonly brand: unique symbol }
>()("TimeoutError", {
  message: Schema.String,
  operation: Schema.String,
  timeoutMs: Schema.Finite,
}) {}

export class WaitTimeoutError extends Schema.TaggedError<
  WaitTimeoutError,
  { readonly brand: unique symbol }
>()("WaitTimeoutError", {
  message: Schema.String,
  selector: Schema.Unknown,
  timeoutMs: Schema.Finite,
}) {}

// Connection errors

export class DriverError extends Schema.TaggedError<
  DriverError,
  { readonly brand: unique symbol }
>()("DriverError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
  command: Schema.optional(Schema.String),
  exitCode: Schema.optional(Schema.Finite),
  stdout: Schema.optional(Schema.String),
  stderr: Schema.optional(Schema.String),
}) {}

export class DeviceDisconnectedError extends Schema.TaggedError<
  DeviceDisconnectedError,
  { readonly brand: unique symbol }
>()("DeviceDisconnectedError", {
  message: Schema.String,
  deviceId: Schema.optional(Schema.String),
  platform: Schema.optional(Schema.String),
}) {}

// App errors

export class AppCrashedError extends Schema.TaggedError<
  AppCrashedError,
  { readonly brand: unique symbol }
>()("AppCrashedError", {
  message: Schema.String,
  appId: Schema.optional(Schema.String),
  platform: Schema.optional(Schema.String),
}) {}

export class AppNotInstalledError extends Schema.TaggedError<
  AppNotInstalledError,
  { readonly brand: unique symbol }
>()("AppNotInstalledError", {
  message: Schema.String,
  appId: Schema.String,
  platform: Schema.optional(Schema.String),
}) {}

// Config errors

export class FlowSyntaxError extends Schema.TaggedError<
  FlowSyntaxError,
  { readonly brand: unique symbol }
>()("FlowSyntaxError", {
  message: Schema.String,
  filePath: Schema.String,
}) {}

export class DeviceNotFoundError extends Schema.TaggedError<
  DeviceNotFoundError,
  { readonly brand: unique symbol }
>()("DeviceNotFoundError", {
  message: Schema.String,
  platform: Schema.optional(Schema.String),
  deviceId: Schema.optional(Schema.String),
}) {}

export class ConfigError extends Schema.TaggedError<
  ConfigError,
  { readonly brand: unique symbol }
>()("ConfigError", {
  message: Schema.String,
  filePath: Schema.optional(Schema.String),
}) {}

// Union type of all error types

export type ProvError =
  | ElementNotFoundError
  | TextMismatchError
  | TimeoutError
  | WaitTimeoutError
  | DriverError
  | DeviceDisconnectedError
  | AppCrashedError
  | AppNotInstalledError
  | FlowSyntaxError
  | DeviceNotFoundError
  | ConfigError;

/** Format an unknown thrown value into a human-readable string without `[object Object]`. */
export function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  if (typeof err === "number" || typeof err === "boolean" || typeof err === "bigint") {
    return String(err);
  }
  if (err === null || err === undefined) return String(err);
  try {
    return JSON.stringify(err) ?? Object.prototype.toString.call(err);
  } catch {
    return Object.prototype.toString.call(err);
  }
}
