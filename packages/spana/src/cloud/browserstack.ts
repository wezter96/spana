import { optionalItems } from "../core/compact.js";
import { isRecord } from "../core/type-guards.js";
import type {
  AppConfig,
  AppiumExecutionConfig,
  BrowserStackHelperConfig,
} from "../schemas/config.js";
import {
  parseAppiumCredentials,
  readOptionRecord,
  startManagedProcess,
  uploadMultipartJson,
} from "./common.js";
import type { CloudProvider, CloudProviderHelper, ProviderRunResult } from "./provider-types.js";

type CloudCapabilities = Parameters<CloudProvider["extractMeta"]>[1];
type CloudOptionRecord = ReturnType<typeof readOptionRecord>;

function extractBrowserStackAppUrl(
  response: Awaited<ReturnType<typeof uploadMultipartJson>>,
): string | undefined {
  if (typeof response["app_url"] === "string") return response["app_url"];
  if (typeof response["url"] === "string") return response["url"];
  return undefined;
}

async function resolveBrowserStackAppReference(
  appiumUrl: string,
  helperConfig: BrowserStackHelperConfig | undefined,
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

  const cacheKey = `${appPath}:${managedApp?.name ?? ""}:${managedApp?.customId ?? ""}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const { username, password } = parseAppiumCredentials(appiumUrl, "BrowserStack");
  const auth = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
  const response = await uploadMultipartJson({
    url: "https://api-cloud.browserstack.com/app-automate/upload",
    auth,
    fileField: "file",
    filePath: appPath,
    fileName: managedApp?.name,
    fields: managedApp?.customId ? { custom_id: managedApp.customId } : undefined,
  });

  const appUrl = extractBrowserStackAppUrl(response);
  if (!appUrl) {
    throw new Error("BrowserStack upload did not return an app_url.");
  }

  cache.set(cacheKey, appUrl);
  return appUrl;
}

async function startBrowserStackLocal(
  appiumUrl: string,
  helperConfig: BrowserStackHelperConfig,
  localIdentifier: string | undefined,
): Promise<() => Promise<void>> {
  const { password } = parseAppiumCredentials(appiumUrl, "BrowserStack");
  const args = ["--key", password];

  if (localIdentifier) {
    args.push("--local-identifier", localIdentifier);
  }

  args.push(...optionalItems(helperConfig.local?.args));

  return await startManagedProcess({
    label: "BrowserStack Local",
    command: helperConfig.local?.binary ?? "BrowserStackLocal",
    args,
    readyWhen: [
      /You can now access your local server/i,
      /Connected/i,
      /local (testing|connection).*(running|connected)/i,
    ],
  });
}

function configureBrowserStackLocalOptions(
  helperConfig: BrowserStackHelperConfig,
  mergedOptions: CloudOptionRecord,
): string | undefined {
  if (!helperConfig.local?.enabled) return undefined;

  if (mergedOptions["local"] !== undefined && mergedOptions["local"] !== true) {
    throw new Error("BrowserStack local helper requires bstack:options.local to be true when set.");
  }

  const capabilityIdentifier = mergedOptions["localIdentifier"];
  if (
    capabilityIdentifier !== undefined &&
    (typeof capabilityIdentifier !== "string" || capabilityIdentifier === "")
  ) {
    throw new Error("BrowserStack local identifier must be a non-empty string.");
  }
  const configuredIdentifier = helperConfig.local.identifier;
  if (configuredIdentifier !== undefined && configuredIdentifier === "") {
    throw new Error("BrowserStack local identifier must be a non-empty string.");
  }
  const localIdentifier =
    typeof capabilityIdentifier === "string" ? capabilityIdentifier : configuredIdentifier;

  mergedOptions["local"] = true;
  if (localIdentifier) {
    mergedOptions["localIdentifier"] = localIdentifier;
  }
  return localIdentifier;
}

export class BrowserStackProvider implements CloudProvider {
  name() {
    return "BrowserStack";
  }

  createHelper(appiumUrl: string, config: AppiumExecutionConfig): CloudProviderHelper {
    const helperConfig = config.browserstack;
    let localStartPromise: Promise<() => Promise<void>> | undefined;
    let localCleanup: (() => Promise<void>) | undefined;
    let activeLocalIdentifier: string | undefined;
    const uploadedApps = new Map<string, string>();

    return {
      prepareCapabilities: async (_platform, caps, appConfig) => {
        if (!helperConfig) {
          return caps;
        }

        const existingOptions = readOptionRecord(caps["bstack:options"], "bstack:options");
        const mergedOptions = {
          ...helperConfig.options,
          ...existingOptions,
        };

        const localIdentifier = configureBrowserStackLocalOptions(helperConfig, mergedOptions);
        if (helperConfig.local?.enabled) {
          if (!localStartPromise) {
            activeLocalIdentifier = localIdentifier;
            localStartPromise = startBrowserStackLocal(appiumUrl, helperConfig, localIdentifier);
          } else if (activeLocalIdentifier !== localIdentifier) {
            throw new Error(
              `BrowserStack local tunnel already uses local identifier "${activeLocalIdentifier ?? "(default)"}" and cannot also prepare "${localIdentifier ?? "(default)"}".`,
            );
          }
          const startPromise = localStartPromise;
          try {
            localCleanup = await startPromise;
          } catch (error) {
            if (localStartPromise === startPromise) {
              localStartPromise = undefined;
              activeLocalIdentifier = undefined;
            }
            throw error;
          }
        }

        const nextCaps = { ...caps };
        if (Object.keys(mergedOptions).length > 0) {
          nextCaps["bstack:options"] = mergedOptions;
        }

        if (nextCaps["appium:app"] === undefined) {
          const appReference = await resolveBrowserStackAppReference(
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
        const readyCleanup = localCleanup;
        const startPromise = localStartPromise;
        localCleanup = undefined;
        localStartPromise = undefined;
        activeLocalIdentifier = undefined;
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
    const rawOpts = caps["bstack:options"];
    if (isRecord(rawOpts)) {
      if (Object.hasOwn(rawOpts, "buildName") && typeof rawOpts["buildName"] === "string") {
        meta["buildName"] = rawOpts["buildName"];
      }
      if (Object.hasOwn(rawOpts, "projectName") && typeof rawOpts["projectName"] === "string") {
        meta["projectName"] = rawOpts["projectName"];
      }
    }
  }

  async reportResult(appiumUrl: string, meta: Record<string, string>, result: ProviderRunResult) {
    const url = new URL(appiumUrl);
    const auth = Buffer.from(`${url.username}:${url.password}`).toString("base64");
    const sessionId = meta["sessionId"];

    await fetch(`https://api-cloud.browserstack.com/app-automate/sessions/${sessionId}.json`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Basic ${auth}`,
      },
      body: JSON.stringify({
        status: result.passed ? "passed" : "failed",
        reason: result.reason ?? "",
        name: result.name ?? "",
      }),
    });
  }
}
