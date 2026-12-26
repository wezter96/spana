/**
 * `spana-test/effect` (experimental): Effect-native flows and operations over Spana's shared smart
 * coordinator and raw drivers. Operations need an `AppSession`; inside `flow(...)` the runner
 * provides it, elsewhere build one with `appSessionLayer`. Errors are the precise tagged errors of
 * `spana-test` (`ElementNotFoundError`, `WaitTimeoutError`, `TextMismatchError`, `DriverError`).
 */
export {
  AppSession,
  appSessionLayer,
  isolatedContext,
  makeAppSession,
  scopedAppSession,
  withSession,
  type AppSessionOptions,
  type AppSessionShape,
  type DriverResource,
  type IsolatedContextOptions,
} from "./session.js";
export {
  batch,
  clear,
  currentUrl,
  doubleTap,
  evaluate,
  evaluateSchema,
  expectHidden,
  expectText,
  expectVisible,
  fill,
  getText,
  inputText,
  isVisible,
  locator,
  navigate,
  pressKey,
  takeScreenshot,
  tap,
  waitForFunction,
  type LocateError,
  type Locator,
} from "./operations.js";
export {
  flow,
  FlowInfo,
  skipFlow,
  type FlowInfoShape,
  type FlowServices,
  type NativeFlowConfig,
} from "./flow.js";
export {
  DialogHandlerError,
  onDialog,
  route,
  RouteHandlerError,
  type DialogRequest,
  type HandlerOptions,
  type HandlerRegistration,
  type RouteOverrides,
  type RouteRequest,
  type RouteRequestInfo,
  type RouteResponse,
} from "./handlers.js";
export {
  DriverError,
  ElementNotFoundError,
  TextMismatchError,
  WaitTimeoutError,
} from "../errors.js";
export type {
  BrowserMockResponse,
  BrowserRouteMatcher,
  RawDriverService,
} from "../drivers/raw-driver.js";
export type { CoordinatorConfig } from "../smart/coordinator.js";
export type { ExtendedSelector, Selector } from "../schemas/selector.js";
export type { WaitOptions } from "../smart/auto-wait.js";

export type { FunctionWaitOptions } from "../smart/wait-for-function.js";
