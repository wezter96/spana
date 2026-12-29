/**
 * Minimal entry for ordinary flow files (`flow`, `suite`, `step`, selector helpers, `defineConfig`)
 * so importing them does not pull drivers, CDP channels, HAR recorders, or trace viewers:
 * see `cli/flow-api-resolver.ts`.
 */
export {
  flow,
  FlowSkippedError,
  isFlowSkippedError,
  type FlowConfig,
  type FlowSkipCondition,
  type FlowContext,
  type FlowFn,
  type FlowDefinition,
} from "./api/flow.js";
export {
  suite,
  step,
  withActiveStepRecorder,
  type SuiteConfig,
  type SuiteBuilder,
} from "./api/suite.js";
export {
  systemUI,
  byRole,
  byCss,
  byLabel,
  byPlaceholder,
  byAltText,
  byTitle,
  or,
  and,
  within,
  inFrame,
  nth,
  first,
  last,
  filterSelector,
  isSystemUISelector,
  isTestIDSelector,
  isComposableDomSelector,
  type Selector,
  type ObjectSelector,
  type SelectorModifiers,
  type ExtendedSelector,
  type RelativeSelector,
  type Platform,
  type TapMode,
} from "./schemas/selector.js";
export { defineConfig } from "./schemas/config.js";
