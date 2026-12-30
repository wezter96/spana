interface CdpTargetInfo {
  readonly targetId?: string;
  readonly type?: string;
  readonly title?: string;
  readonly url?: string;
  readonly attached?: boolean;
  readonly openerId?: string;
  readonly browserContextId?: string;
}

export type EvalCallback<T> = { bivariance(...args: readonly unknown[]): T }["bivariance"];

type CdpJsonPrimitive = string | number | boolean | null | undefined;
export type CdpJsonValue = CdpJsonPrimitive | readonly CdpJsonValue[] | CdpJsonObject;
export interface CdpJsonObject {
  [key: string]: CdpJsonValue;
}

export interface CdpCommandPayload {
  id: number;
  method: string;
  params: object;
  sessionId?: string;
}

export interface CdpRuntimeEvaluateParams {
  expression: string;
  returnByValue: boolean;
  awaitPromise?: boolean;
  contextId?: number;
}

export function isCdpJsonObject(value: unknown): value is CdpJsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface CdpFrameInfo {
  readonly id?: string;
  readonly parentId?: string;
  readonly loaderId?: string;
  readonly name?: string;
  readonly url?: string;
}

interface CdpRequestInfo {
  readonly url?: string;
  readonly method?: string;
  readonly headers?: CdpJsonObject;
  readonly postData?: string;
}

interface CdpResponseInfo {
  readonly url?: string;
  readonly status?: number;
  readonly statusText?: string;
  readonly headers?: CdpJsonObject;
  readonly mimeType?: string;
  readonly fromDiskCache?: boolean;
  readonly fromServiceWorker?: boolean;
}

interface CdpRemoteObject {
  readonly type?: string;
  readonly className?: string;
  readonly value?: unknown;
  readonly description?: string;
}

interface CdpExceptionDetails {
  readonly text?: string;
  readonly url?: string;
  readonly lineNumber?: number;
  readonly columnNumber?: number;
  readonly exception?: CdpRemoteObject;
  readonly stackTrace?: {
    readonly callFrames?: ReadonlyArray<{
      readonly functionName?: string;
      readonly url?: string;
      readonly lineNumber?: number;
      readonly columnNumber?: number;
    }>;
  };
}

export interface CdpEventMap {
  "Browser.downloadWillBegin": {
    readonly guid?: string;
    readonly url?: string;
    readonly suggestedFilename?: string;
    readonly state?: string;
  };
  "Browser.downloadProgress": {
    readonly guid?: string;
    readonly state?: string;
    readonly totalBytes?: number;
    readonly receivedBytes?: number;
  };
  "Target.targetCreated": { readonly targetInfo?: CdpTargetInfo };
  "Target.attachedToTarget": {
    readonly sessionId?: string;
    readonly targetInfo?: CdpTargetInfo;
    readonly waitingForDebugger?: boolean;
  };
  "Target.targetInfoChanged": {
    readonly sessionId?: string;
    readonly targetInfo?: CdpTargetInfo;
  };
  "Target.detachedFromTarget": { readonly sessionId?: string; readonly targetId?: string };
  "Target.targetDestroyed": { readonly targetId?: string };
  "Target.targetCrashed": { readonly targetId?: string; readonly status?: string };
  "Page.javascriptDialogOpening": {
    readonly url?: string;
    readonly message?: string;
    readonly type?: string;
    readonly defaultPrompt?: string;
  };
  "Page.frameNavigated": { readonly frame?: CdpFrameInfo; readonly type?: string };
  "Page.frameStartedNavigating": {
    readonly frameId?: string;
    readonly url?: string;
    readonly loaderId?: string;
    readonly frame?: CdpFrameInfo;
  };
  "Page.navigatedWithinDocument": { readonly frameId?: string; readonly url?: string };
  "Page.domContentEventFired": { readonly timestamp?: number };
  "Page.loadEventFired": { readonly timestamp?: number };
  "Page.fileChooserOpened": {
    readonly frameId?: string;
    readonly backendNodeId?: number;
    readonly mode?: string;
  };
  "Page.screencastFrame": { readonly data?: string; readonly sessionId?: number };
  "Runtime.consoleAPICalled": {
    readonly type?: string;
    readonly args?: readonly CdpRemoteObject[];
    readonly timestamp?: number;
  };
  "Runtime.exceptionThrown": { readonly exceptionDetails?: CdpExceptionDetails };
  "Runtime.bindingCalled": { readonly name?: string; readonly payload?: string };
  "Runtime.executionContextsCleared": Record<string, never>;
  "Runtime.executionContextDestroyed": { readonly executionContextId?: number };
  "Network.requestWillBeSent": {
    readonly requestId?: string;
    readonly loaderId?: string;
    readonly frameId?: string;
    readonly type?: string;
    readonly timestamp?: number;
    readonly wallTime?: number;
    readonly request?: CdpRequestInfo;
    readonly redirectResponse?: CdpResponseInfo;
  };
  "Network.requestWillBeSentExtraInfo": {
    readonly requestId?: string;
    readonly headers?: CdpJsonObject;
  };
  "Network.responseReceived": {
    readonly requestId?: string;
    readonly loaderId?: string;
    readonly frameId?: string;
    readonly type?: string;
    readonly timestamp?: number;
    readonly response?: CdpResponseInfo;
  };
  "Network.responseReceivedExtraInfo": {
    readonly requestId?: string;
    readonly headers?: CdpJsonObject;
    readonly statusCode?: number;
  };
  "Network.loadingFinished": {
    readonly requestId?: string;
    readonly timestamp?: number;
    readonly encodedDataLength?: number;
  };
  "Network.loadingFailed": {
    readonly requestId?: string;
    readonly timestamp?: number;
    readonly errorText?: string;
    readonly canceled?: boolean;
  };
  "Fetch.requestPaused": {
    readonly requestId?: string;
    readonly frameId?: string;
    readonly resourceType?: string;
    readonly type?: string;
    readonly request?: CdpRequestInfo;
    readonly responseStatusCode?: number;
    readonly responseStatusText?: string;
    readonly responseHeaders?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
    readonly responseErrorReason?: string;
  };
  "Fetch.authRequired": {
    readonly requestId?: string;
    readonly frameId?: string;
    readonly request?: CdpRequestInfo;
  };
}

export interface CdpFrameTreeNode {
  readonly frame?: {
    readonly id?: string;
    readonly parentId?: string;
    readonly url?: string;
    readonly name?: string;
  };
  readonly childFrames?: readonly CdpFrameTreeNode[];
}

export interface MinimalWebSocketEvent {
  readonly data?: unknown;
  readonly message?: unknown;
  readonly parsed?: CdpJsonObject;
}

export interface MinimalWebSocket {
  readonly readyState: number;
  send(data: string): void;
  /** Optional zero-copy fast path used by `CdpWebSocketMultiplexer` to avoid double JSON parse/stringify. */
  sendParsed?(payload: object): void;
  close(): void;
  addEventListener(type: string, listener: (event: MinimalWebSocketEvent) => void): void;
  removeEventListener?(type: string, listener: (event: MinimalWebSocketEvent) => void): void;
}

export type WebSocketFactory = (url: string) => MinimalWebSocket;

export interface CdpTargetDescriptor {
  id: string;
  type?: string;
  title?: string;
  url?: string;
  /** Android WebView sends JSON here, e.g. `{"attached":true,"visible":true,...}`. */
  description?: string;
  webSocketDebuggerUrl?: string;
}

export interface CdpDomChannelOptions {
  /** Base HTTP URL of the CDP debug endpoint, e.g. `http://127.0.0.1:9222` */
  endpointUrl: string;
  /** Optional direct WebSocket URL (skips `/json/list` discovery) */
  webSocketUrl?: string;
  /** Optional target filter (matches URL or title substring/RegExp) */
  targetFilter?: string | RegExp;
  /** Command timeout in ms. Default: 10_000. */
  timeoutMs?: number | undefined;
  /** Injectable fetch for testing */
  fetchFn?: typeof fetch | undefined;
  /** Injectable WebSocket factory for testing */
  createWebSocket?: WebSocketFactory | undefined;
}

export interface CancellableEventWait<T> {
  readonly promise: Promise<T>;
  readonly cancel: () => void;
}

export interface ContextDestroyedRace {
  readonly promise: Promise<never>;
  readonly cleanup: () => void;
}

export interface PendingRequest {
  resolve: (value: CdpJsonValue) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
  /** Session the command went to (`null`: the browser session). */
  sessionId: string | null;
}

/**
 * Commands a crashed page still takes: a navigation reloads its renderer (Chrome answers it and
 * reports `Inspector.targetReloadedAfterCrash`), and target/browser commands do not need it.
 */
export function reachesCrashedPage(method: string): boolean {
  return (
    method === "Page.navigate" ||
    method === "Page.reload" ||
    method === "Page.navigateToHistoryEntry" ||
    method === "Page.stopLoading" ||
    method === "Page.close" ||
    method.startsWith("Target.") ||
    method.startsWith("Browser.")
  );
}

export interface CdpChildSessionInfo {
  sessionId: string;
  targetId?: string;
  url?: string;
}

export interface CdpFrameTransform {
  x: number;
  y: number;
  scaleX?: number;
  scaleY?: number;
}

export type CdpFrameOffsetResolver = (child: CdpChildSessionInfo) => Promise<CdpFrameTransform>;
