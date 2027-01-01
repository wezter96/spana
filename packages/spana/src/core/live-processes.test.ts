import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
import {
  killProcessTree,
  trackLiveProcess,
  untrackLiveProcess,
  waitForLiveProcessesToExit,
} from "./live-processes.js";
import { uncheckedCast } from "./unchecked-generic.js";

function fakeChild(pid: number | undefined): {
  child: ChildProcess;
  killCalls: Array<NodeJS.Signals | undefined>;
} {
  const killCalls: Array<NodeJS.Signals | undefined> = [];
  const child = uncheckedCast<ChildProcess>({
    pid,
    kill: (signal?: NodeJS.Signals) => {
      killCalls.push(signal);
      return true;
    },
  });
  return { child, killCalls };
}

// Resolve through the test-runner cwd so Stryker child harnesses import the sandboxed mutation.
function resolveLiveProcessesModuleUrl(): string {
  const direct = resolvePath("src/core/live-processes.ts");
  const path = existsSync(direct)
    ? direct
    : resolvePath("packages/spana/src/core/live-processes.ts");
  return pathToFileURL(path).href;
}

const liveProcessesModuleUrl = resolveLiveProcessesModuleUrl();

function targetHarnessScript(options: {
  readonly targetReadyPath: string;
  readonly tempDir?: string | undefined;
  readonly mode: "exit" | "signal";
  readonly extraSignalListener?: boolean;
}): string {
  const tempDirArgument =
    options.tempDir === undefined ? "" : `, ${JSON.stringify(options.tempDir)}`;
  const signalBody = `
writeFileSync(1, String(process.pid) + "\\n");
${
  options.extraSignalListener
    ? options.tempDir === undefined
      ? 'process.on("SIGTERM", () => process.exit(7));'
      : `process.on("SIGTERM", () => {
writeFileSync(1, (existsSync(${JSON.stringify(options.tempDir)}) ? "still-there" : "removed") + "\\n");
process.exit(7);
});`
    : ""
}
setTimeout(() => process.exit(9), 5000);
`;
  return `import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { trackLiveProcess } from ${JSON.stringify(liveProcessesModuleUrl)};
const child = spawn("/bin/sh", [
  "-c",
  "trap 'printf term' TERM; sleep 10 & printf ready > \\"$1\\"; wait",
  "sh",
  ${JSON.stringify(options.targetReadyPath)},
], { detached: true, stdio: ["ignore", "inherit", "ignore"] });
trackLiveProcess(child${tempDirArgument});
const deadline = Date.now() + 2000;
while (!existsSync(${JSON.stringify(options.targetReadyPath)}) && Date.now() < deadline) {}
if (!existsSync(${JSON.stringify(options.targetReadyPath)})) throw new Error("target did not become ready");
child.unref();
${options.mode === "signal" ? signalBody : ""}
`;
}

function runExitHarness(tempDir?: string): {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
} {
  const workspace = mkdtempSync(join(tmpdir(), "spana-live-exit-"));
  try {
    const result = spawnSync(
      process.execPath,
      [
        "-e",
        targetHarnessScript({
          targetReadyPath: join(workspace, "target-ready"),
          tempDir,
          mode: "exit",
        }),
      ],
      { encoding: "utf8", timeout: 5000 },
    );
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

interface SignalHarness {
  readonly child: ChildProcess;
  readonly ready: Promise<number>;
  readonly exited: Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }>;
  readonly closed: Promise<void>;
  stdout(): string;
  stderr(): string;
  cleanup(): void;
}

function startSignalHarness(extraSignalListener: boolean, tempDir?: string): SignalHarness {
  const workspace = mkdtempSync(join(tmpdir(), "spana-live-signal-"));
  const child = spawn(
    process.execPath,
    [
      "-e",
      targetHarnessScript({
        targetReadyPath: join(workspace, "target-ready"),
        mode: "signal",
        tempDir,
        extraSignalListener,
      }),
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer | string) => {
    stdout += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderr += chunk.toString();
  });
  const ready = new Promise<number>((resolve) => {
    let pending = "";
    child.stdout?.on("data", (chunk: Buffer | string) => {
      pending += chunk.toString();
      const newline = pending.indexOf("\n");
      if (newline >= 0) resolve(Number.parseInt(pending.slice(0, newline), 10));
    });
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  const closed = new Promise<void>((resolve) => {
    child.once("close", () => resolve());
  });
  return {
    child,
    ready,
    exited,
    closed,
    stdout: () => stdout,
    stderr: () => stderr,
    cleanup: () => {
      if (child.exitCode === null) child.kill("SIGKILL");
      rmSync(workspace, { recursive: true, force: true });
    },
  };
}

describe("killProcessTree", () => {
  let fallbackChild: ChildProcess | undefined;

  beforeAll(() => {
    if (process.platform === "win32") return;
    fallbackChild = spawn("/bin/sh", ["-c", "sleep 10"], { stdio: "ignore" });
  });

  afterAll(() => {
    if (fallbackChild?.exitCode === null) fallbackChild.kill("SIGKILL");
  });

  test("ignores missing and current-process pids without signaling anything", () => {
    const missing = fakeChild(undefined);
    const current = fakeChild(process.pid);
    killProcessTree(missing.child, "SIGTERM");
    killProcessTree(current.child, "SIGTERM");
    expect(missing.killCalls).toEqual([]);
    expect(current.killCalls).toEqual([]);
  });

  test.skipIf(process.platform === "win32")(
    "falls back to the direct child when the process group does not exist",
    async () => {
      const child = fallbackChild;
      if (!child) return;
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolvePromise) => {
          child.once("exit", (code, signal) => resolvePromise({ code, signal }));
        },
      );
      killProcessTree(child, "SIGKILL");
      const outcome = await exited;
      expect(outcome.code).toBeNull();
      expect(outcome.signal).toBe("SIGKILL");
    },
  );
});

describe("tracked live-process cleanup", () => {
  const fixtures: {
    exitWithoutTemp?: ReturnType<typeof runExitHarness>;
    exitWithTemp?: ReturnType<typeof runExitHarness>;
    exitTempDir?: string;
    loneSignal?: SignalHarness;
    extraSignal?: SignalHarness;
    orderedSignal?: SignalHarness;
    orderedTempDir?: string;
  } = {};

  beforeAll(() => {
    if (process.platform === "win32") return;
    fixtures.exitWithoutTemp = runExitHarness();

    fixtures.exitTempDir = mkdtempSync(join(tmpdir(), "spana-live-tracked-"));
    writeFileSync(join(fixtures.exitTempDir, "nested"), "payload");
    fixtures.exitWithTemp = runExitHarness(fixtures.exitTempDir);

    fixtures.loneSignal = startSignalHarness(false);
    fixtures.extraSignal = startSignalHarness(true);

    fixtures.orderedTempDir = mkdtempSync(join(tmpdir(), "spana-live-signal-tracked-"));
    writeFileSync(join(fixtures.orderedTempDir, "nested"), "payload");
    fixtures.orderedSignal = startSignalHarness(true, fixtures.orderedTempDir);
  });

  afterAll(() => {
    fixtures.loneSignal?.cleanup();
    fixtures.extraSignal?.cleanup();
    fixtures.orderedSignal?.cleanup();
    if (fixtures.exitTempDir) rmSync(fixtures.exitTempDir, { recursive: true, force: true });
    if (fixtures.orderedTempDir) rmSync(fixtures.orderedTempDir, { recursive: true, force: true });
  });

  test.skipIf(process.platform === "win32")(
    "exit cleanup terminates a tracked process group with SIGTERM",
    () => {
      const result = fixtures.exitWithoutTemp;
      if (!result) return;
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("term");
      expect(result.stderr).toBe("");
    },
  );

  test.skipIf(process.platform === "win32")(
    "exit cleanup uses SIGKILL before recursively removing a nonempty temp dir",
    () => {
      const result = fixtures.exitWithTemp;
      const tempDir = fixtures.exitTempDir;
      if (!result || !tempDir) return;
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("");
      expect(existsSync(tempDir)).toBe(false);
    },
  );

  test.skipIf(process.platform === "win32")(
    "a lone SIGTERM listener cleans up and exits with status one",
    async () => {
      const harness = fixtures.loneSignal;
      if (!harness) return;
      const pid = await harness.ready;
      process.kill(pid, "SIGTERM");
      const outcome = await harness.exited;
      await harness.closed;
      expect(outcome.code).toBe(1);
      expect(outcome.signal).toBeNull();
      expect(harness.stdout()).toBe(`${pid}
term`);
      expect(harness.stderr()).toBe("");
    },
  );

  test.skipIf(process.platform === "win32")(
    "an additional SIGTERM listener owns the exit decision after cleanup",
    async () => {
      const harness = fixtures.extraSignal;
      if (!harness) return;
      const pid = await harness.ready;
      process.kill(pid, "SIGTERM");
      const outcome = await harness.exited;
      await harness.closed;
      expect(outcome.code).toBe(7);
      expect(outcome.signal).toBeNull();
      expect(harness.stdout()).toBe(`${pid}
term`);
      expect(harness.stderr()).toBe("");
    },
  );

  test.skipIf(process.platform === "win32")(
    "signal cleanup finishes before another listener decides how to exit",
    async () => {
      const harness = fixtures.orderedSignal;
      const tempDir = fixtures.orderedTempDir;
      if (!harness || !tempDir) return;
      const pid = await harness.ready;
      process.kill(pid, "SIGTERM");
      const outcome = await harness.exited;
      await harness.closed;
      expect(outcome.code).toBe(7);
      expect(outcome.signal).toBeNull();
      expect(harness.stdout()).toBe(`${pid}
removed
`);
      expect(harness.stderr()).toBe("");
      expect(existsSync(tempDir)).toBe(false);
    },
  );
});

describe("trackLiveProcess", () => {
  test("signal cleanup is idempotent and keeps one registration for later children", () => {
    const tracked = fakeChild(999999999);
    const later = fakeChild(999999998);
    const before = new Set(process.listeners("SIGTERM"));
    const beforeCount = process.listenerCount("SIGTERM");
    const extraListener = () => {};
    trackLiveProcess(tracked.child);
    process.on("SIGTERM", extraListener);
    try {
      const listener = process.listeners("SIGTERM").find((candidate) => !before.has(candidate));
      if (!listener) throw new Error("missing SIGTERM cleanup listener");
      // Omit the signal so the listener does not take its process-exit branch in this test process.
      Reflect.apply(listener, undefined, []);
      Reflect.apply(listener, undefined, []);
      expect(tracked.killCalls).toEqual(["SIGTERM"]);
      trackLiveProcess(later.child);
      expect(process.listenerCount("SIGTERM")).toBe(beforeCount + 2);
    } finally {
      process.removeListener("SIGTERM", extraListener);
      untrackLiveProcess(later.child);
      untrackLiveProcess(tracked.child);
    }
  });

  test("installs cleanup listeners once and removes them after the last untrack", () => {
    const first = fakeChild(12345).child;
    const second = fakeChild(12346).child;
    const before = {
      exit: process.listenerCount("exit"),
      sigint: process.listenerCount("SIGINT"),
      sigterm: process.listenerCount("SIGTERM"),
    };
    try {
      trackLiveProcess(first);
      expect(process.listenerCount("exit")).toBe(before.exit + 1);
      expect(process.listenerCount("SIGINT")).toBe(before.sigint + 1);
      expect(process.listenerCount("SIGTERM")).toBe(before.sigterm + 1);

      trackLiveProcess(second, "/tmp/spana-live-test");
      expect(process.listenerCount("exit")).toBe(before.exit + 1);
      expect(process.listenerCount("SIGINT")).toBe(before.sigint + 1);
      expect(process.listenerCount("SIGTERM")).toBe(before.sigterm + 1);

      untrackLiveProcess(first);
      expect(process.listenerCount("exit")).toBe(before.exit + 1);
      untrackLiveProcess(second);
      expect(process.listenerCount("exit")).toBe(before.exit);
      expect(process.listenerCount("SIGINT")).toBe(before.sigint);
      expect(process.listenerCount("SIGTERM")).toBe(before.sigterm);
    } finally {
      untrackLiveProcess(first);
      untrackLiveProcess(second);
    }
  });
});

describe("waitForLiveProcessesToExit", () => {
  test("waits for close before removing the child temporary directory", async () => {
    const dir = join(tmpdir(), `spana-live-test-${process.pid}-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const emitter = new EventEmitter();
    const child = uncheckedCast<ChildProcess>(
      Object.assign(emitter, {
        pid: 12345,
        exitCode: null,
        signalCode: null,
      }),
    );
    trackLiveProcess(child, dir);
    try {
      let settled = false;
      const waiting = waitForLiveProcessesToExit().then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(existsSync(dir)).toBe(true);

      emitter.emit("close", 0, null);
      await waiting;
      expect(settled).toBe(true);
      expect(existsSync(dir)).toBe(false);
    } finally {
      untrackLiveProcess(child);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("removes the child temporary directory after the bounded wait for an unresponsive child", async () => {
    const dir = join(tmpdir(), `spana-live-timeout-${process.pid}-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const child = uncheckedCast<ChildProcess>(
      Object.assign(new EventEmitter(), {
        pid: 12345,
        exitCode: null,
        signalCode: null,
      }),
    );
    trackLiveProcess(child, dir);
    try {
      await waitForLiveProcessesToExit(1);
      expect(existsSync(dir)).toBe(false);
    } finally {
      untrackLiveProcess(child);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
