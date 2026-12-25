import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { trackLiveProcess, untrackLiveProcess } from "../../core/live-processes.js";

export interface SharedXvfbLease {
  display: string;
  release: () => Promise<void>;
}

interface XvfbState {
  display: string;
  child: ChildProcess;
  refs: number;
  width: number;
  height: number;
}

let activeXvfb: XvfbState | null = null;
let startingXvfb: Promise<XvfbState> | null = null;

function isDisplayFree(num: number): boolean {
  return !existsSync(`/tmp/.X11-unix/X${num}`) && !existsSync(`/tmp/.X${num}-lock`);
}

function findFreeDisplayNumber(start = 99, end = 199): number {
  for (let n = start; n <= end; n++) {
    if (isDisplayFree(n)) return n;
  }
  throw new Error(`No free Xvfb display found in :${start}..:${end}`);
}

async function waitForXSocket(displayNum: number, timeoutMs = 5_000): Promise<void> {
  const socketPath = `/tmp/.X11-unix/X${displayNum}`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(socketPath)) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Xvfb :${displayNum} socket did not appear within ${timeoutMs}ms`);
}

async function spawnXvfb(width: number, height: number): Promise<XvfbState> {
  const num = findFreeDisplayNumber();
  const display = `:${num}`;
  const child = spawn(
    "Xvfb",
    [display, "-screen", "0", `${width}x${height}x24`, "-nolisten", "tcp", "-ac"],
    {
      stdio: "ignore",
      detached: process.platform !== "win32",
    },
  );
  trackLiveProcess(child);
  let spawnError: Error | undefined;
  child.once("error", (err) => {
    spawnError = err;
  });
  try {
    await waitForXSocket(num);
    if (spawnError) throw spawnError;
    return { display, child, refs: 0, width, height };
  } catch (err) {
    untrackLiveProcess(child);
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

function stopXvfbState(state: XvfbState): Promise<void> {
  return new Promise<void>((resolve) => {
    untrackLiveProcess(state.child);
    if (state.child.exitCode !== null || state.child.killed) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      try {
        state.child.kill("SIGKILL");
      } catch {
        // ignore
      }
      resolve();
    }, 1_500);
    state.child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      state.child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

/**
 * Acquire a ref-counted headless `Xvfb` display shared across all O-negative workers in this process.
 * When the last worker calls `release()`, the `Xvfb` process is terminated cleanly.
 */
export async function acquireSharedXvfb(viewport?: {
  width: number;
  height: number;
}): Promise<SharedXvfbLease> {
  const width = Math.max(320, viewport?.width ?? 1280);
  const height = Math.max(240, viewport?.height ?? 820);

  let state = activeXvfb;
  if (!state || state.child.exitCode !== null) {
    startingXvfb ??= spawnXvfb(width, height).finally(() => {
      startingXvfb = null;
    });
    state = await startingXvfb;
    activeXvfb = state;
  }
  state.refs += 1;

  let released = false;
  return {
    display: state.display,
    release: async () => {
      if (released) return;
      released = true;
      if (!activeXvfb) return;
      activeXvfb.refs = Math.max(0, activeXvfb.refs - 1);
      if (activeXvfb.refs === 0) {
        const toStop = activeXvfb;
        activeXvfb = null;
        await stopXvfbState(toStop);
      }
    },
  };
}
