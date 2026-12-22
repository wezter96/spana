import {
  initSpanaBridge,
  type SpanaBridgeClientOptions,
  type SpanaBridgeHandle,
} from "./client.js";

export interface ElectronContextBridgeLike {
  exposeInMainWorld(
    apiKey: string,
    api: { readonly url: string; readonly isConnected: () => boolean },
  ): void;
}

export interface ElectronPreloadBridgeOptions extends SpanaBridgeClientOptions {
  /** Only initialize when enabled (defaults to `process.env.SPANA_BRIDGE === "1"` or explicit `true`). */
  enabled?: boolean;
  /** Optional Electron `contextBridge` to expose read-only status into the main world. */
  contextBridge?: ElectronContextBridgeLike;
  /** Name exposed on `window` via `contextBridge` (default: `"__spanaBridgeMeta"`). */
  exposeKey?: string;
}

interface ElectronEnvInfo {
  readonly envFlag: string | undefined;
  readonly envUrl: string | undefined;
  readonly envToken: string | undefined;
  readonly envPort: number | undefined;
  readonly electronVersion: string | undefined;
}

function readElectronEnv(): ElectronEnvInfo {
  if (typeof process === "undefined") {
    return {
      envFlag: undefined,
      envUrl: undefined,
      envToken: undefined,
      envPort: undefined,
      electronVersion: undefined,
    };
  }
  const rawPort = process.env["SPANA_BRIDGE_PORT"];
  return {
    envFlag: process.env["SPANA_BRIDGE"],
    envUrl: process.env["SPANA_BRIDGE_URL"],
    envToken: process.env["SPANA_BRIDGE_TOKEN"],
    envPort: rawPort ? Number.parseInt(rawPort, 10) : undefined,
    electronVersion: process.versions["electron"],
  };
}

function isElectronBridgeEnabled(
  options: ElectronPreloadBridgeOptions,
  envInfo: ElectronEnvInfo,
): boolean {
  if (options.enabled !== undefined) {
    return options.enabled;
  }
  return Boolean(
    envInfo.envFlag === "1" || envInfo.envUrl || envInfo.envPort || options.url || options.port,
  );
}

function exposeElectronBridgeMeta(
  contextBridge: ElectronContextBridgeLike | undefined,
  exposeKey: string | undefined,
  handle: SpanaBridgeHandle,
): void {
  if (!contextBridge) {
    return;
  }
  try {
    contextBridge.exposeInMainWorld(exposeKey ?? "__spanaBridgeMeta", {
      url: handle.url,
      isConnected: () => handle.isConnected(),
    });
  } catch {
    // contextIsolation may be disabled; handle is already attached to window.__SPANA_BRIDGE__
  }
}

/**
 * Electron preload wrapper around `initSpanaBridge`.
 *
 * Call inside your Electron test preload. Spana's Electron driver supplies
 * `SPANA_BRIDGE_URL` and `SPANA_BRIDGE_TOKEN` in the launch environment.
 */
export function initElectronSpanaBridge(
  options: ElectronPreloadBridgeOptions = {},
): SpanaBridgeHandle | null {
  const envInfo = readElectronEnv();
  if (!isElectronBridgeEnabled(options, envInfo)) {
    return null;
  }

  const handle = initSpanaBridge({
    ...options,
    url: options.url ?? envInfo.envUrl,
    token: options.token ?? envInfo.envToken,
    port: options.port ?? envInfo.envPort ?? 9333,
    meta: {
      shell: "electron",
      electronVersion: envInfo.electronVersion,
      ...options.meta,
    },
  });

  exposeElectronBridgeMeta(options.contextBridge, options.exposeKey, handle);
  return handle;
}
