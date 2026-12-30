import type { AppConfig, AppiumExecutionConfig } from "../schemas/config.js";
import type { Platform } from "../schemas/selector.js";

export interface ProviderRunResult {
  passed: boolean;
  name?: string;
  reason?: string;
}

export interface CloudProviderHelper {
  prepareCapabilities(
    platform: Platform,
    caps: Record<string, unknown>,
    appConfig?: AppConfig,
  ): Promise<Record<string, unknown>>;
  cleanup(): Promise<void>;
}

export interface CloudProvider {
  name(): string;
  createHelper(appiumUrl: string, config: AppiumExecutionConfig): CloudProviderHelper;
  extractMeta(sessionId: string, caps: Record<string, unknown>, meta: Record<string, string>): void;
  reportResult(
    appiumUrl: string,
    meta: Record<string, string>,
    result: ProviderRunResult,
  ): Promise<void>;
}
