import type { ChildProcess } from "node:child_process";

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

const live = new Set<ChildProcess>();

function killLive(): void {
  for (const child of live) killProcessTree(child, "SIGTERM");
}

function killLiveOnSignal(signal: NodeJS.Signals): void {
  killLive();
  // Another listener decides how the process ends; without one, end it as the signal would have.
  if (process.listenerCount(signal) === 1) process.exit(1);
}

/** Stop this child with the run. Servers have their own process group, and a signal sent to the parent alone never reaches its workers. */
export function trackLiveProcess(child: ChildProcess): void {
  if (live.size === 0) {
    process.on("exit", killLive);
    process.on("SIGINT", killLiveOnSignal);
    process.on("SIGTERM", killLiveOnSignal);
  }
  live.add(child);
}

export function untrackLiveProcess(child: ChildProcess): void {
  if (!live.delete(child) || live.size > 0) return;
  process.removeListener("exit", killLive);
  process.removeListener("SIGINT", killLiveOnSignal);
  process.removeListener("SIGTERM", killLiveOnSignal);
}
