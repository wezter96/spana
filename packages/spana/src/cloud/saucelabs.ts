import { optionalItems } from "../core/compact.js";
import type { AppConfig, AppiumExecutionConfig, SauceLabsHelperConfig } from "../schemas/config.js";
import {
  parseAppiumCredentials,
  readOptionRecord,
  startManagedProcess,
  uploadMultipartJson,
} from "./common.js";
import { isRecord } from "../core/type-guards.js";
import type { CloudProvider, CloudProviderHelper, ProviderRunResult } from "./provider-types.js";

type CloudCapabilities = Parameters<CloudProvider["extractMeta"]>[1];
type CloudOptionRecord = ReturnType<typeof readOptionRecord>;

interface SauceConnectState {
  tunnelCleanup: (() => Promise<void>) | undefined;
  tunnelStartPromise: Promise<() => Promise<void>> | undefined;
  activeTunnelName: string | undefined;
  generatedTunnelName: string | undefined;
}

function detectSauceApiRegion(hostname: string): string {
  const regional = /^ondemand\.([a-z]+-[a-z]+-\d+)\.saucelabs\.com$/.exec(hostname);
  return regional?.[1] ?? "us-west-1";
}

function detectSauceConnectRegion(hostname: string): string {
  return detectSauceApiRegion(hostname).replace(/-\d+$/, "");
}

function extractSauceAppId(
  response: Awaited<ReturnType<typeof uploadMultipartJson>>,
): string | undefined {
  const item = isRecord(response["item"]) ? response["item"] : undefined;
  if (typeof item?.["id"] === "string" && item["id"]) return item["id"];
  if (typeof response["id"] === "string" && response["id"]) return response["id"];
  return undefined;
}

async function resolveSauceAppReference(
  appiumUrl: string,
  helperConfig: SauceLabsHelperConfig | undefined,
  appConfig: AppConfig | undefined,
  cache: Map<string, string>,
): Promise<string | undefined> {
  const managedApp = helperConfig?.app;
  if (managedApp?.id) {
    return managedApp.id;
  }

  const appPath = managedApp?.path ?? appConfig?.appPath;
  if (!appPath) {
    return undefined;
  }

  const cacheKey = `${appPath}:${managedApp?.name ?? ""}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const { url, username, password } = parseAppiumCredentials(appiumUrl, "Sauce Labs");
  const auth = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
  const region = detectSauceApiRegion(url.hostname);
  const response = await uploadMultipartJson({
    url: `https://api.${region}.saucelabs.com/v1/storage/upload`,
    auth,
    fileField: "payload",
    filePath: appPath,
    fileName: managedApp?.name,
    fields: managedApp?.name ? { name: managedApp.name } : undefined,
  });

  const appId = extractSauceAppId(response);
  if (!appId) {
    throw new Error("Sauce Labs upload did not return an app id.");
  }

  const appReference = `storage:${appId}`;
  cache.set(cacheKey, appReference);
  return appReference;
}

async function startSauceConnect(
  appiumUrl: string,
  helperConfig: SauceLabsHelperConfig,
  tunnelName: string,
): Promise<() => Promise<void>> {
  const { url, username, password } = parseAppiumCredentials(appiumUrl, "Sauce Labs");
  const region = detectSauceConnectRegion(url.hostname);
  const args = [
    "run",
    "--username",
    username,
    "--access-key",
    password,
    "--region",
    region,
    "--tunnel-name",
    tunnelName,
    ...optionalItems(helperConfig.connect?.args),
  ];

  return await startManagedProcess({
    label: "Sauce Connect",
    command: helperConfig.connect?.binary ?? "sc",
    args,
    readyWhen: [/you may start your tests/i, /Sauce Connect Proxy is up/i, /Sauce Connect is up/i],
  });
}

async function configureSauceConnect(
  appiumUrl: string,
  helperConfig: SauceLabsHelperConfig,
  mergedOptions: CloudOptionRecord,
  state: SauceConnectState,
): Promise<void> {
  if (!helperConfig.connect?.enabled) return;

  const explicitTunnelName =
    typeof mergedOptions["tunnelName"] === "string"
      ? mergedOptions["tunnelName"]
      : helperConfig.connect.tunnelName;
  if (!state.tunnelStartPromise) {
    const tunnelName = explicitTunnelName ?? (state.generatedTunnelName ??= `spana-${process.pid}`);
    state.activeTunnelName = tunnelName;
    state.tunnelStartPromise = startSauceConnect(appiumUrl, helperConfig, tunnelName);
  } else if (explicitTunnelName !== undefined && state.activeTunnelName !== explicitTunnelName) {
    throw new Error(
      `Sauce Connect tunnel already uses tunnel name "${state.activeTunnelName ?? "(default)"}" and cannot also prepare "${explicitTunnelName}".`,
    );
  }
  if (state.activeTunnelName !== undefined) mergedOptions["tunnelName"] = state.activeTunnelName;
  const startPromise = state.tunnelStartPromise;
  try {
    state.tunnelCleanup = await startPromise;
  } catch (error) {
    if (state.tunnelStartPromise === startPromise) {
      state.tunnelStartPromise = undefined;
      state.activeTunnelName = undefined;
    }
    throw error;
  }
}

export class SauceLabsProvider implements CloudProvider {
  name() {
    return "Sauce Labs";
  }

  createHelper(appiumUrl: string, config: AppiumExecutionConfig): CloudProviderHelper {
    const helperConfig = config.saucelabs;
    const connectState: SauceConnectState = {
      tunnelCleanup: undefined,
      tunnelStartPromise: undefined,
      activeTunnelName: undefined,
      generatedTunnelName: undefined,
    };
    const uploadedApps = new Map<string, string>();

    return {
      prepareCapabilities: async (_platform, caps, appConfig) => {
        if (!helperConfig) {
          return caps;
        }

        const existingOptions = readOptionRecord(caps["sauce:options"], "sauce:options");
        const mergedOptions = {
          ...helperConfig.options,
          ...existingOptions,
        };

        await configureSauceConnect(appiumUrl, helperConfig, mergedOptions, connectState);

        const nextCaps = { ...caps };
        if (Object.keys(mergedOptions).length > 0) {
          nextCaps["sauce:options"] = mergedOptions;
        }

        if (nextCaps["appium:app"] === undefined) {
          const appReference = await resolveSauceAppReference(
            appiumUrl,
            helperConfig,
            appConfig,
            uploadedApps,
          );
          if (appReference) {
            nextCaps["appium:app"] = appReference;
          }
        }

        return nextCaps;
      },
      cleanup: async () => {
        const readyCleanup = connectState.tunnelCleanup;
        const startPromise = connectState.tunnelStartPromise;
        connectState.tunnelCleanup = undefined;
        connectState.tunnelStartPromise = undefined;
        connectState.activeTunnelName = undefined;
        if (readyCleanup) {
          await readyCleanup();
          return;
        }
        if (startPromise) {
          const cleanup = await startPromise;
          await cleanup();
        }
      },
    };
  }

  extractMeta(sessionId: string, caps: CloudCapabilities, meta: Record<string, string>) {
    meta["sessionId"] = sessionId;
    const opts = caps["sauce:options"];
    if (isRecord(opts)) {
      if (typeof opts["build"] === "string") meta["build"] = opts["build"];
      if (typeof opts["name"] === "string") meta["name"] = opts["name"];
    }
  }

  async reportResult(appiumUrl: string, meta: Record<string, string>, result: ProviderRunResult) {
    const url = new URL(appiumUrl);
    const auth = Buffer.from(`${url.username}:${url.password}`).toString("base64");
    const sessionId = meta["sessionId"];

    const region = detectSauceApiRegion(url.hostname);

    await fetch(`https://api.${region}.saucelabs.com/rest/v1/${url.username}/jobs/${sessionId}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Basic ${auth}`,
      },
      body: JSON.stringify({
        passed: result.passed,
        name: result.name ?? "",
      }),
    });
  }
}
