import { createHash } from "node:crypto";
import { Effect } from "effect";
import type { PromiseApp } from "../api/app.js";
import { runEffectPromise } from "../effect/runtime.js";
import { waitForTruthy } from "../smart/wait-for-function.js";
import { isRecord } from "./type-guards.js";

export interface ReplayState {
  route?: string;
  controls: string[];
}

// Do not persist DOM text, entered values, query strings or authorization data.
const screenScript = `(() => ({
  route: location.pathname + location.hash.split("?")[0],
  controls: Array.from(document.querySelectorAll(
    "button,a,input,textarea,select,[role],[data-testid]"
  )).filter(el => el.getClientRects().length && getComputedStyle(el).visibility !== "hidden")
    .map(el => JSON.stringify([
      el.tagName, el.getAttribute("data-testid"), el.getAttribute("role"),
      el.getAttribute("name"), el.getAttribute("aria-label"), el.textContent.trim().slice(0, 120),
      el.disabled, el.checked, el.getAttribute("aria-expanded"), el.getAttribute("aria-selected"),
      el.getAttribute("aria-checked"), el.getAttribute("aria-pressed")
    ]))
}))()`;

function fingerprint(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export async function readReplayState(
  app: PromiseApp,
  normalize: (text: string) => string,
): Promise<ReplayState> {
  const raw = await app.evaluate(screenScript).catch(() => undefined);
  if (isRecord(raw) && typeof raw["route"] === "string" && Array.isArray(raw["controls"])) {
    const controls: unknown[] = raw["controls"];
    return {
      route: fingerprint(normalize(raw["route"])),
      controls: controls.flatMap((value) =>
        typeof value === "string" ? [fingerprint(normalize(value))] : [],
      ),
    };
  }
  const url = await app.url().catch(() => "");
  return url
    ? { route: fingerprint(normalize(url.split("?")[0] ?? "")), controls: [] }
    : { controls: [] };
}

export function changedControls(before: ReplayState, after: ReplayState): string[] {
  const existing = new Set(before.controls);
  return [...new Set(after.controls.filter((control) => !existing.has(control)))];
}

export async function checkReplayEnd(
  read: () => Promise<ReplayState>,
  before: ReplayState,
  expected: readonly string[],
  verificationMs = 0,
  signal?: AbortSignal,
): Promise<void> {
  if (!expected.length) return;
  const changes = new Set(expected);
  const matches = async () => changedControls(before, await read()).some((id) => changes.has(id));
  // One bounded poll, even when navigation replaces the document between probes.
  // Allow the observed verification latency plus scheduling headroom in the same poll.
  const timeout = verificationMs + 1500;
  await runEffectPromise(
    waitForTruthy(() => Effect.promise(matches), { timeout }),
    signal ? { signal } : undefined,
  ).catch((cause) => {
    if (signal?.aborted) throw cause;
    throw new Error("Replay did not produce a recorded control change");
  });
}
