import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { createStepRecorder } from "./step-recorder.js";
import { uncheckedCast } from "./unchecked-generic.js";

/** Everything here that is not held back by a frame finishes within one event-loop turn. */
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A page whose frames arrive only when the test releases them. */
function makeSlowPage() {
  let state = "start";
  const log: string[] = [];
  const waiting: Array<() => void> = [];
  const driver = uncheckedCast<RawDriverService>({
    takeFastFrame: () =>
      Effect.promise(async () => {
        const seen = state;
        log.push(`request ${seen}`);
        await new Promise<void>((release) => waiting.push(release));
        return new TextEncoder().encode(seen);
      }),
  });
  return {
    driver,
    log,
    set: (next: string) => {
      log.push(`act ${next}`);
      state = next;
    },
    /** Release in reverse, so a recorder that relied on arrival order would mix the frames up. */
    releaseAll: () => {
      for (const release of waiting.splice(0).toReversed()) release();
    },
  };
}

describe("overlapping step frames", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-overlap-"));
    dirs.push(dir);
    const page = makeSlowPage();
    const recorder = createStepRecorder(
      page.driver,
      uncheckedCast({ outputDir: dir, stepFrames: { enabled: true } }),
      "Flow",
      "web",
    );
    return { page, recorder };
  };

  for (const via of ["runStep", "recordEffect"] as const) {
    test(`${via}: assertions overlap, an action waits, and every step keeps its own frame`, async () => {
      const { page, recorder } = setup();
      const step = (command: string, run: () => void) =>
        via === "runStep"
          ? recorder.runStep(command, async () => run())
          : Effect.runPromise(
              uncheckedCast<Required<typeof recorder>>(recorder).recordEffect(
                command,
                Effect.sync(run),
              ),
            );

      await step("tap", () => page.set("one"));
      await step("expect.toBeVisible", () => {});
      await step("expect.toHaveText(x)", () => {});
      expect(page.log).toEqual(["act one", "request one", "request one", "request one"]);

      const action = step("tap", () => page.set("two"));
      await nextTurn();
      expect(page.log).not.toContain("act two");

      page.releaseAll();
      await action;
      expect(page.log.slice(-2)).toEqual(["act two", "request two"]);

      page.releaseAll();
      const frames = (await recorder.flushStepFrames?.()) ?? [];
      expect(frames.map((f) => f.stepIndex)).toEqual([1, 2, 3, 4]);
      expect(frames.map((f) => f.deduped)).toEqual([false, true, true, false]);
      expect(frames.map((f) => readFileSync(f.framePath, "utf8"))).toEqual([
        "one",
        "one",
        "one",
        "two",
      ]);
    });
  }

  test("a screenshot assertion waits for earlier frames, like an action", async () => {
    const { page, recorder } = setup();
    await recorder.runStep("tap", async () => page.set("one"));
    let ran = false;
    const shot = recorder.runStep('expect.toMatchScreenshot("home")', async () => {
      ran = true;
    });
    await nextTurn();
    expect(ran).toBe(false);
    page.releaseAll();
    await shot;
    expect(ran).toBe(true);
    page.releaseAll();
    await recorder.flushStepFrames?.();
  });
});
