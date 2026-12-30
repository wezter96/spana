import type { TestCommandOptions, TestCommandResult } from "./cli/test-command.js";
// spana — Web-first cross-platform E2E testing (Web, Capacitor iOS/Android, Electron, Electrobun)

export * from "./flow-api.js";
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
export {
  ensureWarmBrowserDaemon,
  launchPlaywrightBrowser,
  connectPlaywrightOverCDP,
  connectPlaywrightOverWS,
} from "./drivers/playwright.js";
export {
  createSafariWebDriver,
  type SafariWebDriverOptions,
  type SafariWebDriverService,
} from "./drivers/safari-webdriver.js";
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
  createWasmDriver,
  createWasmDriverAdapter,
  type WasmRuntimeMode,
  type WasmDriverOptions,
  type WasmEvalContext,
} from "./drivers/wasm.js";
export {
  findFtlcBinary,
  checkResultCacheWithFtlc,
  runCdpBatchWithFtlc,
  type FtlcCacheManifest,
  type FtlcCacheCheckResult,
  type FtlcCdpBatchFlowOutcome,
  type FtlcCdpBatchPlan,
  type FtlcCdpBatchResult,
} from "./core/ftlc-accel.js";
export {
  FTLC_VERSION,
  ftlcInstallDir,
  installFtlc,
  resolveFtlcSourcePath,
  type FtlcInstallResult,
} from "./core/ftlc-installer.js";
export {
  diffRgbaBatch,
  diffRgbaBatchAsync,
  shutdownGpuDiffDaemon,
  type RgbaBatchBackend,
  type RgbaBatchDiffOptions,
  type RgbaBatchDiffResult,
} from "./core/visual-gpu.js";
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
