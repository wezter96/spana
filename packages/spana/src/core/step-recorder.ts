import { ifTruthy, ifDefined, whenObj } from "./compact.js";
import { DriverError } from "../errors.js";
import { runEffectPromise } from "../effect/runtime.js";
import { Cause, Effect, Exit, Option, Predicate } from "effect";
import type { RawDriverService } from "../drivers/raw-driver.js";
import type { Attachment, StepResult } from "../report/types.js";
import type { ResolvedArtifactConfig } from "./artifacts.js";
import { captureStepScreenshot } from "./artifacts.js";
import { StepTimings, withStepTimings } from "./step-timing.js";
import { createStepFilmstripRecorder, type StepFrameEntry } from "./step-filmstrip.js";
import {
  createDomSnapshotStore,
  domSnapshotScript,
  type DomRect,
  type DomSnapshotEntry,
  type StepDomSnapshotRef,
} from "./dom-snapshot.js";

/**
 * Assertions only read the page, so the previous steps' frames may still be in flight while one runs.
 * Screenshot assertions are excluded: they take their own capture and can restyle the page for it.
 */
function isReadOnlyStep(command: string): boolean {
  return command.startsWith("expect.") && !command.includes("Screenshot");
}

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
  /** Before/After DOM snapshots of web actions, when `trace` and `domSnapshots` are on. */
  getDomSnapshots?(): DomSnapshotTrace | undefined;
  /** Call-site stack captured synchronously when the most recent failed step was invoked. */
  getLastFailureStack?(): string | undefined;
  /** Flush any pending async filmstrip frame writes and return recorded entries. */
  flushStepFrames?(): Promise<StepFrameEntry[]>;
  /** Append already-executed step results from an in-page compiled `app.batch(...)` call. */
  recordBatchSteps?(batchSteps: readonly StepResult[], startedAt: number): void;
}

export interface DomSnapshotTrace {
  readonly snapshots: Record<string, DomSnapshotEntry>;
  readonly steps: ReadonlyMap<StepResult, StepDomSnapshotRef>;
}

interface DomCapture {
  id?: string;
  target?: DomRect;
}

/**
 * Captures a snapshot before and after each action step. Best-effort: a page that blocks
 * `Runtime.evaluate` (an open `alert()`) costs at most the timeout, never the step.
 */
function createDomSnapshotRecorder(
  driver: RawDriverService,
  artifactConfig: ResolvedArtifactConfig,
  platform: string,
) {
  if (!artifactConfig.trace || !artifactConfig.domSnapshots || platform !== "web") return undefined;
  const store = createDomSnapshotStore();
  const steps = new Map<StepResult, StepDomSnapshotRef>();
  const capture = (phase: "before" | "after"): Effect.Effect<DomCapture> =>
    driver.evaluate(domSnapshotScript(phase)).pipe(
      Effect.timeoutOption(2_000),
      // Exit, not option: a defect in capture must never fail or re-record the step.
      Effect.exit,
      Effect.map((exit) =>
        store.add(Exit.isSuccess(exit) ? Option.getOrUndefined(exit.value) : undefined, Date.now()),
      ),
    );
  return {
    trace: { snapshots: store.snapshots, steps } satisfies DomSnapshotTrace,
    before: (isAction: boolean | undefined) => (isAction ? capture("before") : Effect.undefined),
    after: (step: StepResult, before: DomCapture | undefined, startedAt: number) =>
      before
        ? capture("after").pipe(
            Effect.map((after) => {
              steps.set(step, {
                ...ifDefined(before.id, (v) => ({ beforeSnapshotId: v })),
                ...ifDefined(after.id, (v) => ({ afterSnapshotId: v })),
                ...ifDefined(after.target, (v) => ({ targetRect: v })),
                wallTimeMs: { start: startedAt, end: startedAt + step.durationMs },
              });
            }),
          )
        : Effect.void,
  };
}

function errorMessage(error: unknown): string {
  return Predicate.isError(error) ? error.message : String(error);
}

function createStepResult(
  command: string,
  startedAt: number,
  flowStart: number | undefined,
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
    durationMs: Date.now() - startedAt,
    ...ifDefined(flowStart, (start) => ({ startedAtMs: startedAt - start })),
    ...ifDefined(error, (value) => ({ error: value })),
    ...ifDefined(attachments && attachments.length > 0 ? attachments : undefined, (value) => ({
      attachments: value,
    })),
    ...ifTruthy(timings, (entries) =>
      whenObj(Object.keys(entries).length > 0, { timings: entries }),
    ),
  };
}

export function createStepRecorder(
  driver: RawDriverService,
  artifactConfig: ResolvedArtifactConfig,
  flowName: string,
  platform: string,
  flowStart?: number,
): StepRecorder {
  const steps: StepResult[] = [];
  let lastFailureStack: string | undefined;
  const dom = createDomSnapshotRecorder(driver, artifactConfig, platform);
  const filmstrip = artifactConfig.stepFrames?.enabled
    ? createStepFilmstripRecorder(
        driver,
        artifactConfig.outputDir,
        artifactConfig.stepFrames,
        flowName,
        platform,
      )
    : undefined;
  const record = async (
    step: StepResult,
    before: DomCapture | undefined,
    startedAt: number,
    isAction: boolean,
  ) => {
    steps.push(step);
    if (filmstrip) {
      await filmstrip.capture({
        stepIndex: steps.length,
        command: step.command,
        selector: step.selector,
        status: step.status,
        durationMs: step.durationMs,
        isAction,
      });
    }
    if (dom) await runEffectPromise(dom.after(step, before, startedAt));
  };

  return {
    async runStep<A>(command: string, action: () => Promise<A>, opts?: StepRecordOptions) {
      // Capture call-site frames lazily; stringification happens only if the step throws.
      const callSiteHolder: { stack?: string } = {};
      Error.captureStackTrace(callSiteHolder);
      if (filmstrip && !isReadOnlyStep(command)) await filmstrip.settle();
      const before = dom ? await runEffectPromise(dom.before(opts?.captureScreenshot)) : undefined;
      const startedAt = Date.now();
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

        await record(
          createStepResult(
            command,
            startedAt,
            flowStart,
            "passed",
            opts?.selector,
            undefined,
            attachments,
            timings,
          ),
          before,
          startedAt,
          Boolean(opts?.captureScreenshot),
        );
        return result;
      } catch (error) {
        lastFailureStack = callSiteHolder.stack;
        await record(
          createStepResult(
            command,
            startedAt,
            flowStart,
            "failed",
            opts?.selector,
            errorMessage(error),
            undefined,
            timings,
          ),
          before,
          startedAt,
          Boolean(opts?.captureScreenshot),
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
            startedAt,
            flowStart,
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
            startedAt,
            flowStart,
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
      const settleFrames =
        filmstrip && !isReadOnlyStep(command)
          ? Effect.tryPromise({ try: () => filmstrip.settle(), catch: () => undefined }).pipe(
              Effect.ignore,
            )
          : Effect.void;
      const before = Effect.andThen(
        settleFrames,
        dom ? dom.before(opts?.captureScreenshot) : Effect.undefined,
      );
      return Effect.flatMap(before, (domBefore) => {
        const startedAt = Date.now();
        const timings: Record<string, number> = {};
        const afterDom = (step: StepResult) =>
          dom ? dom.after(step, domBefore, startedAt) : Effect.void;
        const captureFilmstrip = (step: StepResult, stepIndex: number) =>
          filmstrip
            ? Effect.tryPromise({
                try: () =>
                  filmstrip.capture({
                    stepIndex,
                    command: step.command,
                    selector: step.selector,
                    status: step.status,
                    durationMs: step.durationMs,
                    isAction: Boolean(opts?.captureScreenshot),
                  }),
                catch: () => undefined,
              }).pipe(Effect.ignore)
            : Effect.void;
        const failed = (error: string, captureDom = true) =>
          Effect.suspend(() => {
            lastFailureStack = opts?.callSite?.stack;
            const step = createStepResult(
              command,
              startedAt,
              flowStart,
              "failed",
              opts?.selector,
              error,
              undefined,
              timings,
            );
            steps.push(step);
            const stepIndex = steps.length;
            return captureDom
              ? Effect.all([captureFilmstrip(step, stepIndex), afterDom(step)]).pipe(Effect.asVoid)
              : Effect.void;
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
          const step = createStepResult(
            command,
            startedAt,
            flowStart,
            "passed",
            opts?.selector,
            undefined,
            attachments,
            timings,
          );
          steps.push(step);
          yield* captureFilmstrip(step, steps.length);
          yield* afterDom(step);
        });
        return effect.pipe(
          Effect.provideService(StepTimings, timings),
          Effect.onExit((exit) => {
            if (Exit.isSuccess(exit)) return passed;
            // An interrupted fiber gets no After snapshot: the page may be mid-teardown.
            if (Cause.hasInterruptsOnly(exit.cause)) return failed("interrupted", false);
            return failed(errorMessage(Cause.squash(exit.cause)));
          }),
        );
      });
    },

    getSteps() {
      return steps;
    },

    getDomSnapshots() {
      return dom?.trace;
    },

    getLastFailureStack() {
      return lastFailureStack;
    },

    async flushStepFrames() {
      return filmstrip ? filmstrip.flush() : [];
    },

    recordBatchSteps(batchSteps, startedAt) {
      let cursor = startedAt;
      for (const step of batchSteps) {
        steps.push({
          ...step,
          ...ifDefined(flowStart, (start) => ({ startedAtMs: cursor - start })),
        });
        cursor += step.durationMs;
      }
    },
  };
}
