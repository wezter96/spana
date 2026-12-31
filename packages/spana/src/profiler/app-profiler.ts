import { ifDefined } from "../core/compact.js";
import { ignoreBestEffortFailure } from "../core/rejections.js";
import type { CdpSessionHandle } from "../drivers/raw-driver.js";
import type { CreateProfilerOptions } from "./index.js";
import type {
  AppProfiler,
  Profiler,
  ProfilerStartOptions,
  ProfileSource,
  ReactNativeIdleOptions,
} from "./types.js";

/** What `app.profiler` needs from the app. */
export interface AppProfilerContext {
  appId: string;
  device: () => Promise<{ platform: string; deviceId: string }>;
  evaluate: (expression: string) => Promise<unknown>;
  cdp: () => CdpSessionHandle | undefined;
  registerCleanup?: (fn: () => Promise<void>) => void;
}

/** @internal Exported for focused contract tests; not re-exported from the public profiler index. */
export function defaultProfilerSource(platform: string): ProfileSource {
  if (platform === "android") return "gfxinfo";
  if (platform === "ios") return "instruments";
  return "cdp";
}

/** @internal Exported for focused contract tests; not re-exported from the public profiler index. */
export function profilerOptions(
  source: ProfileSource,
  opts: ProfilerStartOptions,
  ctx: AppProfilerContext,
  platform: string,
  deviceId: string,
): CreateProfilerOptions {
  if (source === "cdp")
    return {
      source,
      evaluate: ctx.evaluate,
      ...ifDefined(ctx.cdp(), (defined) => ({ cdp: defined })),
      platform,
    };
  if (source === "hermes")
    return { source, ...ifDefined(opts.metroUrl, (defined) => ({ metroUrl: defined })) };
  const outputPath = opts.outputPath;
  if (source === "instruments") {
    const attach = opts.attach ?? ctx.appId;
    return {
      source,
      udid: deviceId,
      attach,
      ...ifDefined(opts.template, (defined) => ({ template: defined })),
      ...ifDefined(outputPath, (defined) => ({ outputPath: defined })),
    };
  }
  if (source === "o-negative") {
    throw new Error(
      "O-negative frame profiling is exposed directly via driver.getNativeFrameProfile().",
    );
  }
  return {
    source,
    serial: deviceId,
    packageName: opts.packageName ?? ctx.appId,
    ...ifDefined(outputPath, (defined) => ({ outputPath: defined })),
  };
}

/** @internal Exported for focused contract tests; not re-exported from the public profiler index. */
export function shouldUsePageEvaluateForIdle(
  opts: ReactNativeIdleOptions,
  platform: string,
): boolean {
  return !opts.evaluate && !opts.metroUrl && platform === "web";
}

/** @internal Backs `app.profiler`. */
export function createAppProfiler(ctx: AppProfilerContext): AppProfiler {
  let active: Profiler | undefined;
  let starting = false;
  let stopping: Profiler | undefined;
  const stopProfiler = async (profiler: Profiler) => {
    if (stopping === profiler) {
      throw new Error("app.profiler.stop(): stop is already in progress");
    }
    stopping = profiler;
    try {
      const report = await profiler.stop();
      active = undefined;
      return report;
    } finally {
      stopping = undefined;
    }
  };
  return {
    async start(opts = {}) {
      if (active || starting)
        throw new Error("app.profiler.start(): a profile is already running; stop it first");
      starting = true;
      try {
        const { platform, deviceId } = await ctx.device();
        const source = opts.source ?? defaultProfilerSource(platform);
        const { createProfiler } = await import("./index.js");
        const profiler = createProfiler(profilerOptions(source, opts, ctx, platform, deviceId));
        await profiler.start();
        active = profiler;
        // A flow that ends without stop() must not leave xctrace or perfetto running.
        ctx.registerCleanup?.(async () => {
          if (active !== profiler) return;
          await stopProfiler(profiler).then(ignoreBestEffortFailure, ignoreBestEffortFailure);
        });
      } finally {
        starting = false;
      }
    },
    async stop() {
      const profiler = active;
      if (!profiler)
        throw new Error("app.profiler.stop(): no profile is running; call start() first");
      return stopProfiler(profiler);
    },
    async waitForIdle(opts = {}) {
      const onWeb = shouldUsePageEvaluateForIdle(opts, (await ctx.device()).platform);
      const { waitForReactNativeIdle } = await import("./hermes.js");
      await waitForReactNativeIdle(onWeb ? { ...opts, evaluate: ctx.evaluate } : opts);
    },
  };
}
