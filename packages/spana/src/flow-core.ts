/**
 * Minimal entry for ordinary flow files (`flow`, `suite`, `step`, selector helpers, `defineConfig`)
 * so importing them does not pull drivers, CDP channels, HAR recorders, or trace viewers:
 * see `cli/flow-api-resolver.ts`.
 */
export {
  flow,
  FlowSkippedError,
  isFlowSkippedError,
  type CompiledBatchPlan,
  type FlowConfig,
  type FlowSkipCondition,
  type FlowContext,
  type FlowFn,
  type FlowDefinition,
} from "./api/flow.js";
export {
  flowMatrix,
  expandMatrixCases,
  type FlowMatrixOptions,
  type MatrixAxes,
  type MatrixCase,
  type MatrixFlowContext,
} from "./api/matrix.js";
export {
  createBatchBuilder,
  resolveBatchOps,
  type BatchBuilder,
  type BatchInput,
} from "./api/batch.js";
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
