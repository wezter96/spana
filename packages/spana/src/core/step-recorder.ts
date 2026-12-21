import { whenObj } from "./compact.js";
import { DriverError } from "../errors.js";
import { Cause, Effect, Exit, Option, Predicate } from "effect";
import type { RawDriverService } from "../drivers/raw-driver.js";
import type { Attachment, StepResult } from "../report/types.js";
import type { ResolvedArtifactConfig } from "./artifacts.js";
import { captureStepScreenshot } from "./artifacts.js";
import { StepTimings, withStepTimings } from "./step-timing.js";

interface StepRecordOptions {
  selector?: unknown;
  captureScreenshot?: boolean;
}

interface EffectStepRecordOptions extends StepRecordOptions {
  /**
   * Call site captured when the user built the step (Effect steps run later). Its `stack` is read
   * only when the step fails, so passing steps do not pay for formatting it.
   */
  callSite?: { readonly stack?: string | undefined };
}

interface ScreenshotStepOptions {
  selector?: unknown;
  name?: string;
}

export interface StepRecorder {
  runStep<A>(command: string, action: () => Promise<A>, opts?: StepRecordOptions): Promise<A>;
  runScreenshotStep(
    command: string,
    action: () => Promise<Uint8Array>,
    opts?: ScreenshotStepOptions,
  ): Promise<Uint8Array>;
  /**
   * Effect-native step: records the same step result as `runStep` when `effect` exits, with phase
   * timings carried by the fiber. An interrupted step is recorded as failed ("interrupted").
   */
  recordEffect?<A, E, R>(
    command: string,
    effect: Effect.Effect<A, E, R>,
    opts?: EffectStepRecordOptions,
  ): Effect.Effect<A, E, R>;
  getSteps(): StepResult[];
  /** Call-site stack captured synchronously when the most recent failed step was invoked. */
  getLastFailureStack?(): string | undefined;
}

function errorMessage(error: unknown): string {
  return Predicate.isError(error) ? error.message : String(error);
}

function createStepResult(
  command: string,
  durationMs: number,
  status: "passed" | "failed",
  selector?: unknown,
  error?: string,
  attachments?: Attachment[],
  timings?: Record<string, number>,
): StepResult {
  return {
    command,
    selector,
    status,
    durationMs,
    error,
    attachments: attachments && attachments.length > 0 ? attachments : undefined,
    ...whenObj(timings && Object.keys(timings).length > 0, { timings }),
  };
}

export function createStepRecorder(
  driver: RawDriverService,
  artifactConfig: ResolvedArtifactConfig,
  flowName: string,
  platform: string,
): StepRecorder {
  const steps: StepResult[] = [];
  let lastFailureStack: string | undefined;

  return {
    async runStep<A>(command: string, action: () => Promise<A>, opts?: StepRecordOptions) {
      const startedAt = Date.now();
      // Capture call-site frames lazily; stringification happens only if the step throws.
      const callSiteHolder: { stack?: string } = {};
      Error.captureStackTrace(callSiteHolder);
      const timings: Record<string, number> = {};

      try {
        const { result } = await withStepTimings(action, timings);
        const attachments: Attachment[] = [];

        if (opts?.captureScreenshot && artifactConfig.captureSteps) {
          const attachment = await captureStepScreenshot(
            driver,
            artifactConfig,
            flowName,
            platform,
            steps.length + 1,
            command,
          );
          if (attachment) attachments.push(attachment);
        }

        steps.push(
          createStepResult(
            command,
            Date.now() - startedAt,
            "passed",
            opts?.selector,
            undefined,
            attachments,
            timings,
          ),
        );
        return result;
      } catch (error) {
        lastFailureStack = callSiteHolder.stack;
        steps.push(
          createStepResult(
            command,
            Date.now() - startedAt,
            "failed",
            opts?.selector,
            errorMessage(error),
            undefined,
            timings,
          ),
        );
        throw error;
      }
    },

    async runScreenshotStep(
      command: string,
      action: () => Promise<Uint8Array>,
      opts?: ScreenshotStepOptions,
    ) {
      const startedAt = Date.now();
      const callSiteHolder: { stack?: string } = {};
      Error.captureStackTrace(callSiteHolder);

      try {
        const screenshot = await action();
        const attachment = await captureStepScreenshot(
          driver,
          artifactConfig,
          flowName,
          platform,
          steps.length + 1,
          opts?.name ?? command,
          screenshot,
        );

        steps.push(
          createStepResult(
            command,
            Date.now() - startedAt,
            "passed",
            opts?.selector,
            undefined,
            attachment ? [attachment] : undefined,
          ),
        );
        return screenshot;
      } catch (error) {
        lastFailureStack = callSiteHolder.stack;
        steps.push(
          createStepResult(
            command,
            Date.now() - startedAt,
            "failed",
            opts?.selector,
            errorMessage(error),
          ),
        );
        throw error;
      }
    },

    recordEffect<A, E, R>(
      command: string,
      effect: Effect.Effect<A, E, R>,
      opts?: EffectStepRecordOptions,
    ): Effect.Effect<A, E, R> {
      return Effect.suspend(() => {
        const startedAt = Date.now();
        const timings: Record<string, number> = {};
        const failed = (error: string) =>
          Effect.sync(() => {
            lastFailureStack = opts?.callSite?.stack;
            steps.push(
              createStepResult(
                command,
                Date.now() - startedAt,
                "failed",
                opts?.selector,
                error,
                undefined,
                timings,
              ),
            );
          });
        const passed = Effect.gen(function* () {
          const attachments: Attachment[] = [];
          if (opts?.captureScreenshot && artifactConfig.captureSteps && artifactConfig.screenshot) {
            const bytes = yield* Effect.option(driver.takeScreenshot);
            if (Option.isSome(bytes)) {
              const stepIndex = steps.length + 1;
              const attachment = yield* Effect.tryPromise({
                try: () =>
                  captureStepScreenshot(
                    driver,
                    artifactConfig,
                    flowName,
                    platform,
                    stepIndex,
                    command,
                    bytes.value,
                  ),
                catch: (error) =>
                  new DriverError({
                    message: Predicate.isError(error) ? error.message : String(error),
                  }),
              }).pipe(Effect.orDie);
              if (attachment) attachments.push(attachment);
            }
          }
          steps.push(
            createStepResult(
              command,
              Date.now() - startedAt,
              "passed",
              opts?.selector,
              undefined,
              attachments,
              timings,
            ),
          );
        });
        return effect.pipe(
          Effect.provideService(StepTimings, timings),
          Effect.onExit((exit) => {
            if (Exit.isSuccess(exit)) return passed;
            if (Cause.hasInterruptsOnly(exit.cause)) return failed("interrupted");
            return failed(errorMessage(Cause.squash(exit.cause)));
          }),
        );
      });
    },

    getSteps() {
      return steps;
    },

    getLastFailureStack() {
      return lastFailureStack;
    },
  };
}
