import type { TestCommandOptions, TestCommandResult } from "./cli/test-command.js";
// spana — Web-first cross-platform E2E testing (Web, Capacitor iOS/Android, Electron, Electrobun)

// User-facing API
export { assertWasmReplay, type WasmReplayExpectation } from "./api/wasm-replay.js";
export { buildInfo } from "./build-info.js";
export {
  SpanNameGenerator,
  TracerAttributeFilter,
  TracerDisabledWhen,
  urlAttributes,
  withDriverSpan,
  type SpanOperation,
} from "./drivers/driver-tracing.js";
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
  effectFlow,
  effectify,
  type EffectFlowContext,
  type EffectFlowFn,
  type Effectified,
  type EffectifyContract,
  type EffectPromiseApp,
  type EffectRequestClient,
  type EffectMouse,
} from "./api/effect-flow.js";
export {
  createRequestContext,
  type ApiRequestContext,
  type ApiRequestOptions,
  type ApiResponse,
  type ApiResponseHeaders,
  type CreateRequestContextOptions,
} from "./api/request-context.js";
export {
  createPromiseApp,
  type PromiseApp,
  type PromiseAppOptions,
  type BackUntilVisibleOptions,
  type DismissKeyboardOptions,
  type ScrollUntilVisibleOptions,
  type StorybookOpenOptions,
  type BrowserRequestOptions,
  type BrowserRequestResponse,
  type BrowserRequestClient,
  type BrowserKeyboard,
  type BrowserMouse,
  type BrowserClock,
  type AccessibilityAuditOptions,
  type IsolatedBrowserContext,
  type FrameScope,
} from "./api/app.js";
export {
  createPromiseExpect,
  type PromiseExpectation,
  type NegatedPromiseExpectation,
  type PromiseExpectFn,
  type ToPassExpectation,
  type PollExpectation,
  type PollMatchers,
  type RetryAssertionOptions,
  type ScreenshotAssertionOptions,
  type ProfileExpectation,
} from "./api/expect.js";

// Secondary sessions
export {
  type SecondarySession,
  type SecondarySessionOptions,
  type Sessions,
} from "./core/session-manager.js";

// Schemas & selector helpers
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
export {
  defineConfig,
  type ProvConfig,
  type AppConfig,
  type WebUrlResolver,
  type ElectronAppConfig,
  type ElectrobunAppConfig,
  type ElectrobunRenderer,
  type MacOSAppConfig,
  type WindowsAppConfig,
  type AndroidTvAppConfig,
  type TvOSAppConfig,
  type BridgeConfig,
  type WarmDaemonConfig,
  type BrowserName,
  type WebBrowserEngine,
  type WebContextIsolation,
  type VideoRecordingMode,
  type WebResourceBlockType,
  type WebViewportConfig,
  type WebDeviceConfig,
  type HttpCredentialsConfig,
  type StorybookConfig,
  type StorybookValue,
  type WebExecutionConfig,
  type DeviceStateConfig,
  type LaunchOptions,
  type ArtifactConfig,
  type HarArtifactOptions,
} from "./schemas/config.js";
export { type Element } from "./schemas/element.js";
export { type DeviceInfo } from "./schemas/device.js";
export type {
  AndroidPushNotificationPayload,
  BatteryOptions,
  BiometricOptions,
  Geolocation,
  HardwareKey,
  Orientation,
  PermissionOptions,
  PushPayload,
  StatusBarOptions,
} from "./drivers/device-controls.js";
export {
  type BrowserRouteMatcher,
  type BrowserMockResponse,
  type BrowserRequestInfo,
  type BrowserRoute,
  type BrowserRouteHandler,
  type HttpCredentials,
  type BrowserCookie,
  type BrowserResponseInfo,
  type BrowserNetworkConditions,
  type BrowserLogWatch,
  type BrowserConsoleLog,
  type BrowserHAR,
  type BrowserJSError,
  type CdpSessionHandle,
  type TouchAction,
  type TouchSequence,
  type UploadFilePayload,
  type UploadFileInput,
  type VirtualAuthenticatorOptions,
  type VirtualCredential,
  type VirtualCredentialInput,
  type RawDriverService,
} from "./drivers/raw-driver.js";
export {
  defineDriverAdapter,
  defineDomTransport,
  registerDriverAdapter,
  unregisterDriverAdapter,
  listDriverAdapters,
  resolveDriverAdapter,
  registerDomTransport,
  unregisterDomTransport,
  listDomTransports,
  resolveDomTransport,
  type DriverAdapter,
  type DriverAdapterContext,
  type DriverAdapterHandle,
  type DomTransportAdapter,
  type DomTransportContext,
} from "./drivers/adapter-registry.js";

// Target × Channel Matrix & DOM Channels
export {
  TARGET_CHANNEL_MATRIX,
  resolveTargetDescriptor,
  resolveElectrobunEngine,
  formatTargetMatrixTable,
  type TargetShell,
  type TargetEngine,
  type TargetChannel,
  type TargetDescriptor,
  type HostOS,
} from "./core/target-matrix.js";
export {
  type DomChannel,
  type DomChannelKind,
  type DomElementMatch,
  type DomRect,
  type DomIdleOptions,
  type DomWaitForSelectorOptions,
  type DomWaitForHiddenOptions,
  type DomWaitForMatchOptions,
  type DomWaitForMatchResult,
  type DomFillOptions,
  type DomStorageEntries,
  type DomClearStorageOptions,
  type DomTargetInfo,
  buildDomWaitForSelectorScript,
  buildDomWaitForHiddenScript,
  buildDomWaitForMatchScript,
  buildDomFillScript,
  buildDomActionabilityDiagScript,
  SPANA_INJECTED_RUNTIME_SCRIPT,
  buildInjectedCallScript,
  type InjectedRuntimeMethod,
} from "./channels/dom-channel.js";
export {
  createCdpDomChannel,
  CdpDomChannel,
  CdpWebSocketMultiplexer,
  type CdpDomChannelOptions,
  type CdpChildSessionInfo,
  type CdpFrameOffsetResolver,
} from "./channels/cdp-client.js";
export {
  createAndroidWebViewCdpChannel,
  AndroidWebViewCdpChannel,
  parseAndroidWebViewSockets,
  type AndroidWebViewCdpOptions,
} from "./channels/android-cdp.js";
export {
  createWebKitInspectorChannel,
  WebKitInspectorChannel,
  type WebKitInspectorOptions,
} from "./channels/webkit-inspector.js";
export {
  AppleWebInspectorClient,
  encodeWebInspectorPacket,
  decodeWebInspectorFrames,
  parseWebInspectorXmlFrame,
  findSimulatorWebInspectorSocket,
  type WebInspectorListingPage,
} from "./channels/apple-webinspector.js";
export {
  createSpanaBridgeChannel,
  createCompositeDomChannel,
  SpanaBridgeChannel,
  type SpanaBridgeServerOptions,
} from "./channels/bridge-server.js";

// Channel resolver & Desktop drivers
export {
  findWebViewFrame,
  invalidateWebViewFrameCache,
  domRectToScreenBounds,
  isOffscreenInViewport,
  resolveElementAcrossChannels,
  type ResolvedElementResult,
} from "./smart/channel-resolver.js";
export {
  ensureWarmBrowserDaemon,
  launchPlaywrightBrowser,
  connectPlaywrightOverCDP,
  connectPlaywrightOverWS,
} from "./drivers/playwright.js";
export {
  resolveWebEngine,
  speculativelyPrelaunchWebBrowser,
  type PrelaunchedWebBrowser,
} from "./runtime/local.js";
export {
  createSafariWebDriver,
  type SafariWebDriverOptions,
  type SafariWebDriverService,
} from "./drivers/safari-webdriver.js";
export {
  launchDirectCdpBrowser,
  makeLightweightCdpDriver,
  UPLOAD_ATTACH_TIMEOUT_MS,
  type DirectCdpBrowserLaunchOptions,
  type DirectCdpBrowserHandle,
  type LightweightCdpDriverOptions,
} from "./drivers/cdp-browser.js";
export {
  createCdpApp,
  launchDirectCdpPage,
  type CreateCdpAppOptions,
  type DirectCdpAppHandle,
} from "./drivers/cdp-embed.js";
export {
  componentFlow,
  createComponentMounter,
  mountComponent,
  type ComponentFlowContext,
  type MountedComponent,
  type MountOptions,
} from "./component/index.js";
export { loadCachedAxeSource } from "./smart/coordinator.js";
export { buildOrderedWorkUnits, orderFlowsLongestFirst } from "./core/parallel.js";
export { makeElectronDriver, type ElectronDriverOptions } from "./drivers/electron.js";
export { makeElectronCdpDriver, launchElectronForCdp } from "./drivers/electron-cdp.js";
export {
  makeElectrobunDriver,
  resolveElectrobunLaunchPlan,
  type ElectrobunDriverOptions,
  type ElectrobunLaunchPlan,
} from "./drivers/electrobun.js";
export {
  createMacOSDriver,
  parseMacOSAXTree,
  buildMacOSAXDumpScript,
  type MacOSDriverOptions,
  type MacOSCommandRunner,
  type MacOSAXNode,
} from "./drivers/macos/index.js";
export {
  createWindowsDriver,
  parseWindowsUIATree,
  buildWindowsUIADumpScript,
  type WindowsDriverOptions,
  type WindowsCommandRunner,
  type WindowsUIANode,
} from "./drivers/windows/index.js";
export {
  createAndroidTvDriver,
  type AndroidTvDriverOptions,
  type AndroidTvAdbRunner,
  type AndroidTvDriverService,
} from "./drivers/android-tv/index.js";
export {
  createTvOSDriver,
  type TvOSDriverOptions,
  type TvOSCommandRunner,
  type SiriRemoteButton,
} from "./drivers/tvos/index.js";
export {
  DEFAULT_WARM_DAEMON_IDLE_TTL_MS,
  listWarmDaemons,
  stopWarmDaemon,
  stopAllWarmDaemons,
  reapIdleWarmDaemons,
  sweepOrphanedSpanaBrowsers,
  getHealthyWarmDaemon,
  updateWarmDaemonSession,
  defaultDaemonStateDir,
  type WarmDaemonRecord,
} from "./runtime/daemon-manager.js";
export { allocateFreePort, isPortAvailable, assertPortAvailable } from "./core/port-allocator.js";
export {
  extractCodeFrame,
  formatCodeFrame,
  type CodeLocation,
  type ExtractedCodeFrame,
} from "./report/code-frame.js";

// Cloud provider API — for custom cloud provider authors
export { type CloudProvider, type CloudProviderHelper } from "./cloud/provider.js";

// Reporter API — for custom reporter authors
export {
  type Reporter,
  type FlowResult,
  type RunSummary,
  type StepResult,
  type ScenarioStepResult,
  type Attachment,
  type FlowError,
  type FailureCategory,
} from "./report/types.js";
export {
  buildTimeSinkReport,
  formatTimeSinkReport,
  createTimeSinksReporter,
  type TimeSinkReport,
  type TimeSinkFlow,
} from "./report/time-sinks.js";
export type { FlowTimings, FlowTimeSinks, IdleSite } from "./core/flow-timing.js";
export {
  timeSink,
  waitUntil,
  type TimeSinkApi,
  type WaitUntilOptions,
} from "./core/labeled-wait.js";
export {
  createGitHubPrReporter,
  formatGitHubPrMarkdown,
  type GitHubPrReporterOptions,
} from "./report/github-pr.js";

// CI Filters API (--changed-since)
export {
  decisionFilter,
  pathRuleFilter,
  deterministicImpactFilter,
  createOllamaDecisionJudge,
  createLogprobDecisionJudge,
  probabilityFromTopLogprobs,
  applyTestFilters,
  collectGitChanges,
  buildFilterCandidates,
  formatFilterSummary,
  type TestFilter,
  type FilterCandidate,
  type FilterContext,
  type FilterDecisionOutput,
  type FilterUsage,
  type GitChanges,
  type ChangedFile,
  type DecisionModelJudge,
  type DecisionBatchJudge,
  type DecisionBatchJudgeResult,
  type DecisionFilterOptions,
  type OllamaDecisionJudgeOptions,
  type LogprobDecisionJudgeOptions,
  type PathRule,
  type PathRuleFilterOptions,
  type DeterministicImpactFilterOptions,
  type AppliedFilterReport,
  type ApplyFiltersResult,
} from "./core/filters.js";
export {
  coverageImpactFilter,
  type CoverageImpactFilterOptions,
  type ImpactMap,
} from "./core/impact-map.js";
export type { NetworkCassetteConfig } from "./core/network-cassette.js";

// Composable lazy fixtures, API setup client & per-persona auth cache
export {
  defineSetup,
  applyNamedSetup,
  createFlowWithFixtures,
  extractDestructuredParamNames,
  createApiClient,
  createApiFixture,
  definePersona,
  PersonaAuthCache,
  VirtualCredentialStore,
  type NamedSetupDefinition,
  type FixtureFn,
  type FixtureDefinition,
  type FixtureMap,
  type ExtendedFlowConfig,
  type CreateFixturesOptions,
  type ApiClientOptions,
  type ApiClientRequestOptions,
  type ApiClientResponse,
  type ApiClient,
  type PersonaDefinition,
  type CachedPersonaState,
} from "./api/fixtures.js";

// Verified Replay Cache (.spana/cache) & self-healing agent hook
export {
  ReplayCacheError,
  ReplayCacheStore,
  ReplaySession,
  buildReplayCacheKey,
  replayRecordedAction,
  type RecordedAction,
  type ReplayCacheEntry,
  type ReplayCacheMode,
  type CacheWriteStatus,
  type ReplayStepOutcome,
  type ReplayCacheSummary,
  type AgentActExecutor,
  type ReplaySessionOptions,
} from "./core/replay-cache.js";

export {
  isNativeAcceleratorActive,
  getNativeAcceleratorPath,
  comparePngNative,
  compareRgbaNative,
  fingerprintPngNative,
  annotateFrameNative,
  tokenizeXmlNative,
  type NativePngCompareResult,
  type NativeXmlRawNode,
} from "./core/native-accel.js";
export {
  formatStepHudLabel,
  createStepFilmstripRecorder,
  buildSuiteFilmstripManifest,
  writeSuiteFilmstrip,
  exportFilmstripMp4,
  exportRawRgbaVideo,
  type StepVisualDiffSummary,
  type StepFrameEntry,
  type FilmstripFlowManifest,
  type SuiteFilmstripManifest,
  type StepFilmstripRecorder,
  type WriteSuiteFilmstripOptions,
  type WrittenSuiteFilmstrip,
} from "./core/step-filmstrip.js";
export {
  compareScreenshots,
  cropToElement,
  applyMask,
  type CompareOptions,
  type CompareResult,
  type ScreenshotCompareMode,
} from "./core/screenshot-compare.js";

// Cross-platform video recording & interactive playback trace
export {
  startCdpScreencastRecorder,
  exportFramesToMp4,
  startAndroidVideoRecorder,
  startIosSimulatorVideoRecorder,
  buildPlaybackTraceFromSteps,
  type PlaybackFrame,
  type PlaybackStepMarker,
  type FlowPlaybackTrace,
  type StopRecordingOptions,
  type StopRecordingResult,
  type VideoRecorderHandle,
  type CdpScreencastLike,
  type CdpScreencastRecorderOptions,
} from "./core/video-recorder.js";

// Hybrid multi-process × in-process worker pool (16–32+ CI workers)
export {
  DEFAULT_MAX_WORKERS_PER_PROCESS,
  planProcessPool,
  partitionFlowsAcrossProcesses,
  runMultiProcessPool,
  writeWorkerProcessReport,
  startSharedFlowQueueServer,
  createRemoteFlowClaimer,
  createRemoteWorkUnitClaimer,
  type SharedFlowQueueServer,
  type ProcessPartitionPlan,
  type ProcessShardCommand,
  type ProcessShardOutcome,
  type MultiProcessPoolOptions,
  type MultiProcessPoolResult,
} from "./core/worker-pool.js";

// Deterministic local API network replay cache & iOS simulator cloning
export {
  NetworkReplayCache,
  attachNetworkReplayCache,
  buildNetworkCacheKey,
  type NetworkCacheMode,
  type CachedNetworkEntry,
  type NetworkReplayCacheOptions,
  type AttachNetworkCacheOptions,
  type AttachNetworkCacheResult,
} from "./core/network-cache.js";
export { cloneIOSSimulator, deleteIOSSimulator } from "./device/ios.js";

// Stdio MCP Server (spana mcp)
export {
  SpanaMcpServer,
  SPANA_MCP_TOOLS,
  formatSelectorCode,
  buildFlowFileFromLines,
  type McpToolDefinition,
  type McpContentBlock,
  type McpToolResult,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type SpanaMcpServerOptions,
} from "./mcp/server.js";

// Auto-booting dev servers & Named project DAG
export {
  startWebServer,
  startWebServers,
  isTcpPortOpen,
  isHttpUrlReady,
  checkServerReady,
  type WebServerConfig,
  type WorkerWebServerResolver,
  type RunningWebServer,
  type StartWebServersOptions,
} from "./runtime/web-server.js";
export {
  resolveProjectExecutionPlan,
  filterFlowsForProject,
  type ProjectConfig,
  type ProjectExecutionPlan,
} from "./core/projects.js";

// First-class Agent fixture, secrets, explore & cache inspection
export {
  createFlowAgent,
  createOpenAICompatibleAgentProvider,
  runExploreSession,
  formatActionsAsFlowCode,
  secret,
  isSecretValue,
  unique,
  type SecretValue,
  type AgentProviderConfig,
  type FlowAgent,
  type CreateFlowAgentOptions,
  type ExploreSessionResult,
  type AgentChatFn,
  type AgentChatUsage,
} from "./api/agent-fixture.js";
export {
  runExploreLoop,
  formatExploreReport,
  type ExploreFinding,
  type ExploreRunOptions,
  type ExploreRunResult,
  type ExploreChanges,
} from "./api/explore.js";
export {
  inspectReplayCache,
  clearReplayCache,
  formatCacheInspectTable,
  type CacheInspectEntry,
  type CacheInspectResult,
  type CacheClearResult,
} from "./cli/cache-command.js";

// Suite grouping, nested step() & structured data snapshots
export {
  suite,
  step,
  withActiveStepRecorder,
  type SuiteConfig,
  type SuiteBuilder,
} from "./api/suite.js";
export {
  SlotDbManager,
  openSqliteDb,
  createApiEmulator,
  createAiChatEmulator,
  type SqlPrimitive,
  type SqlRow,
  type SqliteDb,
  type ApiEmulator,
  type ApiEmulatorOptions,
  type EmulatorActor,
  type EmulatorPermissionOp,
  type EmulatorPermissionRule,
  type EmulatorRequest,
  type EmulatorResourceSpec,
  type EmulatorResponse,
  type EmulatorRouteDef,
  type RecordedApiRequest,
  type StartedApiEmulator,
  type AiChatCitation,
  type AiChatHistoryEntry,
  type AiChatEmulator,
  type AiChatEmulatorOptions,
  type AiChatRequest,
  type AiChatToolCall,
  type AiChatTurnSpec,
  type AiChatWireFormat,
} from "./emulator/index.js";
export {
  flowMatrix,
  expandMatrixCases,
  type MatrixAxes,
  type MatrixCase,
  type FlowMatrixOptions,
  type MatrixFlowContext,
} from "./api/matrix.js";
export {
  matchDataSnapshot,
  assertDataSnapshot,
  type DataSnapshotOptions,
  type DataSnapshotResult,
} from "./api/snapshots.js";

// Playwright-style Interactive Trace Viewer
export {
  buildRichFlowTrace,
  renderTraceViewerHtml,
  writeRichTraceBundle,
  type RichTraceStep,
  type RichFlowTrace,
  type BuildRichTraceInput,
} from "./core/trace-viewer.js";

// Argent-inspired Live Diagnostics & Profiling
export {
  NetworkEventBuffer,
  buildComponentTreeScript,
  buildPerformanceProfileScript,
  type LiveNetworkEvent,
  type NetworkEventFilter,
  type ComponentTreeNode,
  type ComponentTreeReport,
  type PerformanceProfileReport,
} from "./diagnostics/live-inspector.js";
export {
  DEFAULT_WEB_PERF_BUDGETS,
  WEB_PERF_INIT_SCRIPT,
  WEB_PERF_SNAPSHOT_EXPR,
  analyzeWebPerfSnapshots,
  formatWebPerfConsoleSummary,
  formatWebPerfFixBrief,
  type WebPerfBudgets,
  type WebPerfResourceEntry,
  type WebPerfLoafScript,
  type WebPerfSnapshot,
  type WebPerfIssueCategory,
  type WebPerfSeverity,
  type WebPerfIssue,
  type WebPerfRouteSummary,
  type WebPerfReport,
} from "./diagnostics/web-perf.js";
export {
  captureAndroidLogcat,
  captureIosSimulatorCrashLogs,
  type NativeLogCaptureOptions,
  type IosCrashLogEntry,
} from "./diagnostics/native-logs.js";

// W3C WebDriver BiDi client & Browser Extensions / Multi-Origin OAuth helpers
export {
  WebDriverBidiClient,
  BidiDomChannel,
  createBidiDomChannel,
  deserializeBidiRemoteValue,
  type BidiWebSocketLike,
  type BidiWebSocketFactory,
  type WebDriverBidiClientOptions,
  type BidiDomChannelOptions,
} from "./channels/bidi-client.js";
export {
  createBidiBrowserDriver,
  launchDirectBidiFirefox,
  resolveFirefoxExecutable,
  type BidiBrowserDriverOptions,
  type DirectBidiFirefoxHandle,
  type DirectBidiFirefoxLaunchOptions,
} from "./drivers/bidi-browser.js";
export {
  resolveBrowserExtensions,
  applyExtensionChromeArgs,
  getLoadedExtensions,
  runOAuthPopupFlow,
  type ResolvedBrowserExtension,
  type LoadedExtensionTarget,
  type OAuthPopupFlowOptions,
} from "./drivers/browser-extensions.js";
export type {
  BrowserDialogInfo,
  BrowserDialogHandler,
  BrowserEmulationOptions,
  BrowserDownloadInfo,
} from "./drivers/raw-driver.js";
export type { SelectOptionInput } from "./channels/dom-channel.js";
export {
  CdpHarRecorder,
  createCdpHarRecorder,
  type CdpHarBodyFetcher,
  type CdpHarOptions,
  type HarCookie,
  type HarEntry,
  type HarFile,
  type HarLog,
  type HarRequest,
  type HarResponse,
  type HarTimings,
} from "./channels/cdp-har.js";

// WebAssembly (WASM) & Canvas / WebGPU / WASI support
export {
  resolveChromiumGpuArgs,
  parseByteSize,
  formatByteSize,
  isWasmTrapError,
  SPANA_WASM_HOOK_SCRIPT,
  type WebGpuMode,
  type WasmSemanticNode,
  type WasmModuleMetric,
  type WasmTrap,
  type CrossOriginIsolationReport,
  type WasmMetrics,
} from "./drivers/wasm-utils.js";
export {
  createWasmDriver,
  createWasmDriverAdapter,
  type WasmRuntimeMode,
  type WasmDriverOptions,
  type WasmEvalContext,
} from "./drivers/wasm.js";
export {
  createFlowResultCache,
  createFlowCacheKeyMemo,
  computeFlowCacheKey,
  hashFileContent,
  type ResultCacheConfig,
  type FlowCacheKeyInput,
  type FlowCacheKeyMemo,
  type CachedFlowEntry,
  type FlowResultCache,
} from "./core/result-cache.js";
export {
  findFtlcBinary,
  checkResultCacheWithFtlc,
  runCdpBatchWithFtlc,
  type FtlcCacheManifest,
  type FtlcCacheCheckResult,
  type FtlcCdpBatchPlan,
  type FtlcCdpBatchResult,
} from "./core/ftlc-accel.js";
export {
  createNativeBridgeDriver,
  createNativeBridgeDriverAdapter,
  generateNativeBridgeToken,
  parseNativeBridgeTree,
  NATIVE_BRIDGE_PROTOCOL_VERSION,
  type NativeBridgeOptions,
  type NativeBridgeDriverOptions,
  type NativeBridgeBatchOp,
} from "./drivers/native-bridge/index.js";
export type {
  WasmAppConfig,
  LinuxAppConfig,
  ONegativeOptions,
  StepFramesConfig,
} from "./schemas/config.js";
export {
  O_NEGATIVE_PROTOCOL_VERSION,
  ONegativeClient,
  ONegativeProtocolError,
  createONegativeDriver,
  createONegativeDriverAdapter,
  parseONegativeTree,
  extractDoubledTestIds,
  buildONegativeProfileReport,
  mapKeyToONegative,
  generateONegativeToken,
  acquireSharedXvfb,
  type ONegativeClientOptions,
  type ONegativeDriverOptions,
  type ONegativePlatform,
  type ONegativeProfileReport,
  type ONegativePhaseAverages,
  type SharedXvfbLease,
} from "./drivers/o-negative/index.js";

// Programmatic in-process test runner & portable CI timings (lazy-loaded to keep `spana-test` import time minimal)
export {
  createBatchBuilder,
  resolveBatchOps,
  type BatchBuilder,
  type BatchInput,
} from "./api/batch.js";
export type { BatchRunResponse, BatchStepOp, BatchStepResult } from "./channels/dom-channel.js";
export { readDurationHintsFile, writeDurationHintsFile } from "./cli/iteration.js";
export type { TestCommandOptions, TestCommandResult } from "./cli/test-command.js";
export async function runTestCommand(opts: TestCommandOptions): Promise<boolean> {
  const { runTestCommand: run } = await import("./cli/test-command.js");
  return run(opts);
}
export async function runTestCommandWithResult(
  opts: TestCommandOptions,
): Promise<TestCommandResult> {
  const { runTestCommandWithResult: run } = await import("./cli/test-command.js");
  return run(opts);
}

// Native profiling (Hermes, Android gfxinfo/Perfetto, iOS Instruments, Chromium CDP) and gray-box idle sync
export * from "./profiler/index.js";

export { measureFocusRing, assertFocusRing, type FocusRingOptions } from "./core/focus-ring.js";
