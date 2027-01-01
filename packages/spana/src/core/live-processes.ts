import type { ChildProcess } from "node:child_process";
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
let liveListenersInstalled = false;

function killLive(): void {
  for (const [child, tempDir] of live) {
    if (!tempDir) {
      killProcessTree(child, "SIGTERM");
      continue;
    }
    // Nothing in a folder we delete needs an orderly shutdown, which would write to it meanwhile.
    killProcessTree(child, "SIGKILL");
    try {
      rmSync(tempDir, { recursive: true, maxRetries: 3, retryDelay: 20 });
    } catch {
      // The system cleans its temporary folder up later.
    }
  }
  live.clear();
}

function killLiveOnSignal(signal: NodeJS.Signals): void {
  killLive();
  // Another listener decides how the process ends; without one, end it as the signal would have.
  if (process.listenerCount(signal) === 1) process.exit(1);
}

/** Stop this child with the run. Servers have their own process group, and a signal sent to the parent alone never reaches its workers. */
export function trackLiveProcess(child: ChildProcess, tempDir?: string): void {
  if (!liveListenersInstalled) {
    process.on("exit", killLive);
    process.on("SIGINT", killLiveOnSignal);
    process.on("SIGTERM", killLiveOnSignal);
    liveListenersInstalled = true;
  }
  live.set(child, tempDir);
}

export function untrackLiveProcess(child: ChildProcess): void {
  if (!live.delete(child) || live.size > 0) return;
  process.removeListener("exit", killLive);
  process.removeListener("SIGINT", killLiveOnSignal);
  process.removeListener("SIGTERM", killLiveOnSignal);
  liveListenersInstalled = false;
}
