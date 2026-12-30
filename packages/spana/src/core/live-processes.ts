import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { rmSync } from "node:fs";

export function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (!pid || pid === process.pid) return;
  try {
    // Negative PID kills the detached process group on POSIX (sh + child dev server)
    if (process.platform !== "win32") {
      process.kill(-pid, signal);
      return;
    }
  } catch {
    // Fall back to direct PID kill
  }
  try {
    child.kill(signal);
  } catch {
    // Already exited
  }
}

/** Children to stop with the run, and the temporary folder that goes with each. */
const live = new Map<ChildProcess, string | undefined>();
let signalExitScheduled = false;

function cleanupLiveTempDirs(victims: ReadonlyArray<{ tempDir: string | undefined }>): void {
  for (const victim of victims) {
    if (!victim.tempDir) continue;
    try {
      rmSync(victim.tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
    } catch {
      // Best-effort cleanup
    }
  }
}

function closeWhenExited(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return once(child, "close").then(
    () => undefined,
    () => undefined,
  );
}

function killLive(): void {
  const victims = Array.from(live, ([child, tempDir]) => ({ child, tempDir }));
  for (const victim of victims) {
    killProcessTree(victim.child, victim.tempDir ? "SIGKILL" : "SIGTERM");
  }
  cleanupLiveTempDirs(victims);
}

/**
 * Wait for the currently tracked children to close, then remove their temporary folders.
 * The timeout is only a backstop for a child that ignores termination.
 */
export async function waitForLiveProcessesToExit(timeoutMs = 2_000): Promise<void> {
  const victims = Array.from(live, ([child, tempDir]) => ({
    child,
    tempDir,
    closing: closeWhenExited(child),
  }));
  if (victims.length === 0) return;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all(victims.map((victim) => victim.closing)).then(() => undefined),
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
  cleanupLiveTempDirs(victims);
}

function killLiveOnSignal(signal: NodeJS.Signals): void {
  for (const [child, tempDir] of live) killProcessTree(child, tempDir ? "SIGKILL" : "SIGTERM");
  // Another listener decides how the process ends; without one, end it as the signal would have.
  if (process.listenerCount(signal) !== 1) return;
  // A second signal is the user's explicit force-quit; do not make them wait for children.
  if (signalExitScheduled) process.exit(1);
  signalExitScheduled = true;
  if (live.size === 0) process.exit(1);

  // Do not exit before worker/browser processes finish their own cleanup: exiting here used to
  // abandon profile deletion mid-flight and leave `spana-cdp-*` directories behind.
  void waitForLiveProcessesToExit().then(() => process.exit(1));
}

/** Stop this child with the run. Servers have their own process group, and a signal sent to the parent alone never reaches its workers. */
export function trackLiveProcess(child: ChildProcess, tempDir?: string): void {
  if (live.size === 0) {
    process.on("exit", killLive);
    process.on("SIGINT", killLiveOnSignal);
    process.on("SIGTERM", killLiveOnSignal);
  }
  live.set(child, tempDir);
}

export function untrackLiveProcess(child: ChildProcess): void {
  if (!live.delete(child) || live.size > 0) return;
  process.removeListener("exit", killLive);
  process.removeListener("SIGINT", killLiveOnSignal);
  process.removeListener("SIGTERM", killLiveOnSignal);
}
