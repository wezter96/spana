export const EVAL_START_BINDING = "__spanaEvalStarted";
/** Called by the page's tap guard when an armed tap landed on its target (see checkTapGuard). */
export const TAP_LANDED_BINDING = "__spanaTapLanded";

/**
 * Reports over Runtime.bindingCalled that user code began to run, then deletes the binding's
 * global here and in same-origin child frames (addBinding installs it in every context), so page
 * code never sees it (3.35).
 */
export function buildEvalStartProbe(
  name: string,
  token: string,
  scopedToSingleContext = false,
): string {
  const n = JSON.stringify(name);
  if (scopedToSingleContext) {
    return `(() => { const f = globalThis[${n}]; try { delete globalThis[${n}]; } catch {} if (typeof f === "function") f(${JSON.stringify(token)}); })();\n`;
  }
  return `(() => { const f = globalThis[${n}]; const sweep = (w) => { try { delete w[${n}]; for (let i = 0; i < w.frames.length; i++) sweep(w.frames[i]); } catch {} }; sweep(globalThis); if (typeof f === "function") f(${JSON.stringify(token)}); })();\n`;
}

/**
 * After an action wait in an out-of-process frame, wait 2 frames there so its compositor has the
 * hit-test region before the click (8652226). The in-frame stability wait already waited frames,
 * so this only matters when it was off (stableFrames: 0, force): ~33 ms per framed tap saved.
 */
export function needsCompositorSync(opts?: {
  forAction?: boolean;
  stableFrames?: number;
  force?: boolean;
}) {
  if (!opts?.forAction) return false;
  return opts.stableFrames === 0 || Boolean(opts.force);
}

/** A frame that went away or is being replaced (reload, move out of process): look it up again. */
export const FRAME_GONE_ERROR =
  /Execution context was destroyed|Cannot find context with specified id|No frame for given id|Session with given id not found|No target with given id|Target closed|Inspected target navigated or closed/i;

/** Events that mean a main-frame navigation started or committed (a tap that started one landed). */
export const MAIN_FRAME_NAV_EVENTS = new Set([
  "Page.frameStartedNavigating",
  "Page.frameRequestedNavigation",
  "Page.frameStartedLoading",
  "Page.frameNavigated",
]);

/** The main frame waits alone at least this long before an out-of-process iframe may answer (2.39). */
export const MAIN_FRAME_FIRST_MS = 1000;

/** User code was running when a navigation destroyed its document; it was not re-run. */
export class EvalInterruptedError extends Error {
  constructor(readonly detail: string) {
    super(
      `the page navigated while the function was running, so its execution context was destroyed (${detail}). The function was not re-run on the new page because it may have side effects. Wait for the navigation first (app.waitForURL() / app.waitForLoadState()), then evaluate.`,
    );
    this.name = "EvalInterruptedError";
  }
}

/**
 * The page's renderer process died (`Inspector.targetCrashed`). Chrome answers no command sent to
 * it until it is navigated again, so without this each one waited out its own timeout (10 s per
 * `Runtime.evaluate`, a 60 s wait for a minute). Playwright fails the same way ("Target crashed").
 */
export class PageCrashedError extends Error {
  constructor(readonly command: string) {
    super(
      `Page crashed: the browser's renderer process for this page died (Target crashed) while ` +
        `spana was running ${command}. Chrome answers nothing on a crashed page until it navigates ` +
        `again, so the step fails now instead of waiting out its timeout.`,
    );
    this.name = "PageCrashedError";
  }
}

const DEFAULT_LIVENESS_PROBE_TIMEOUTS_MS: readonly number[] = [5_000, 10_000, 15_000];
export interface LivenessProbeConfig {
  timeoutsMs: readonly number[];
}
export const livenessProbeConfig: LivenessProbeConfig = {
  timeoutsMs: DEFAULT_LIVENESS_PROBE_TIMEOUTS_MS,
};

/** Tests only (not exported from the package): shorten the liveness probe; `undefined` resets. */
export function setLivenessProbeTimeoutsForTesting(
  timeoutsMs: readonly number[] | undefined,
): void {
  livenessProbeConfig.timeoutsMs = timeoutsMs ?? DEFAULT_LIVENESS_PROBE_TIMEOUTS_MS;
}

/** Message prefix of every error caused by a lost browser connection (matched by wait loops). */
export const BROWSER_CONNECTION_LOST = "Browser connection lost";

/** The message the channel fails every command with once its browser connection is gone. */
export function browserConnectionLostMessage(detail: string): string {
  return (
    `${BROWSER_CONNECTION_LOST}: ${detail}. The browser exited, crashed, was killed, or stopped ` +
    `answering, so this step fails now instead of waiting out its timeouts; the next flow gets a new browser.`
  );
}
