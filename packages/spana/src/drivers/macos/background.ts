import { spawn, type ChildProcess } from "node:child_process";
import { isRecord } from "../../core/type-guards.js";

/** Sends one tool call to `computer-use run` and gives the text of its reply. */
export interface ComputerUseClient {
  call(tool: string, given: Record<string, unknown>): Promise<string>;
  close(): void;
}

interface AppWindow {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Above the tool's own waits: 30 s for an app that does not answer. */
const REPLY_TIMEOUT_MS = 60_000;

function parseJson(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

/**
 * A failed step is no refusal to the tool: it says `1. not done: <why>` in an ordinary reply.
 * Without this check a tap that hit nothing would pass.
 */
function readReply(line: string): string | undefined {
  const reply = parseJson(line);
  if (!isRecord(reply) || typeof reply.text !== "string") return undefined;
  const firstLine = reply.text.split("\n", 1)[0] ?? "";
  if (reply.refused !== false || firstLine.startsWith("1. not done")) throw new Error(firstLine);
  return reply.text;
}

/** One `computer-use run` process, started at the first call. It answers one line for each line, in order. */
export function createComputerUseClient(command: string): ComputerUseClient {
  let child: ChildProcess | undefined;
  let waiting: Array<{ resolve: (line: string) => void; reject: (error: Error) => void }> = [];

  const stop = (error: Error) => {
    child?.kill();
    child = undefined;
    const failed = waiting;
    waiting = [];
    for (const one of failed) one.reject(error);
  };

  const start = (): ChildProcess => {
    const started = spawn(command, ["run", "--mode", "full"], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    const lost = (why: string) => {
      if (child === started) stop(new Error(`computer-use (${command}) ${why}`));
    };
    started.on("error", (error) =>
      lost(
        `did not start: ${error.message}. Install it from https://github.com/robzilla1738/blood-computer-use and set apps.macos.computerUsePath`,
      ),
    );
    started.on("exit", (code) => lost(`stopped with code ${code}`));
    // A write to a process that just died; "exit" reports it.
    started.stdin?.on("error", () => undefined);
    // Not `readline`: it also splits at U+2028, which an app's own text may hold.
    let unread = "";
    started.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      const lines = (unread + chunk).split("\n");
      unread = lines.pop() ?? "";
      if (child === started) for (const line of lines) waiting.shift()?.resolve(line);
    });
    return started;
  };

  return {
    async call(tool, given) {
      child ??= start();
      const { stdin } = child;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const line = await new Promise<string>((resolve, reject) => {
          waiting.push({ resolve, reject });
          // Replies carry no id, so after a late one no later reply could be trusted: end the process.
          timer = setTimeout(
            () => stop(new Error(`computer-use did not answer ${tool} in ${REPLY_TIMEOUT_MS} ms`)),
            REPLY_TIMEOUT_MS,
          );
          stdin?.write(`${JSON.stringify({ tool, given })}\n`);
        });
        const text = readReply(line);
        if (text !== undefined) return text;
        const unknown = new Error(`computer-use gave an unknown reply: ${line.slice(0, 200)}`);
        stop(unknown);
        throw unknown;
      } finally {
        clearTimeout(timer);
      }
    },
    close: () => stop(new Error("computer-use was closed")),
  };
}

/**
 * Windows of exactly this app, front first, from lines like `w12 Notes: “All” (720×592 at 120,-8)`.
 * Minimized and hidden ones are left out: a click there does nothing.
 */
export function parseAppWindows(text: string, appName: string): AppWindow[] {
  return text.split("\n").flatMap((line) => {
    const id = /^w\d+(?= )/.exec(line)?.[0];
    if (!id || !line.startsWith(`${id} ${appName}: “`)) return [];
    const place = /” \((\d+)×(\d+) at (-?\d+),(-?\d+)[^()]*\)$/.exec(line);
    if (!place || /, (?:minimized|hidden)[^()]*\)$/.test(line)) return [];
    const [width = 0, height = 0, x = 0, y = 0] = place.slice(1).map(Number);
    return [{ id, x, y, width, height }];
  });
}

/** `Delete` removes backward, as with the `jxa` engine; the tool's own removes forward. It has no " ". */
function toolKey(key: string): string {
  return key === " " ? "Space" : key.replace(/(^|\+)delete$/i, "$1Backspace");
}

/** Pointer and keys sent to one app's windows. The person's own pointer and front app are left alone. */
export function createBackgroundInput(client: ComputerUseClient, appName: string) {
  let lastUsed: string | undefined;
  let seen = new Set<string>();

  const windows = async (): Promise<AppWindow[]> => {
    const found = parseAppWindows(await client.call("windows", {}), appName);
    if (found.length === 0) throw new Error(`${appName} has no open window`);
    return found;
  };

  const use = (window: AppWindow, open: AppWindow[]) => {
    lastUsed = window.id;
    seen = new Set(open.map((one) => one.id));
  };

  /** The window a step just opened, else the one last used, else the front one. */
  const windowInUse = async (): Promise<AppWindow> => {
    const open = await windows();
    const opened = lastUsed === undefined ? undefined : open.find((one) => !seen.has(one.id));
    const window = opened ?? open.find((one) => one.id === lastUsed) ?? open[0];
    if (!window) throw new Error(`${appName} has no open window`);
    use(window, open);
    return window;
  };

  const act = async (window: AppWindow, step: Record<string, unknown>): Promise<void> => {
    const reply = await client.call("act", { window: window.id, steps: [step] });
    if (!reply.startsWith("1. ")) {
      client.close();
      throw new Error(`computer-use gave an unexpected reply to a step: ${reply.slice(0, 200)}`);
    }
  };

  /** Does a step at a place on the screen, which the tool wants counted from the window's corner. */
  const actAt = async (
    x: number,
    y: number,
    step: (local: (x: number, y: number) => [number, number]) => Record<string, unknown>,
  ): Promise<void> => {
    const open = await windows();
    const window = open.find(
      (one) => x >= one.x && y >= one.y && x < one.x + one.width && y < one.y + one.height,
    );
    if (!window) throw new Error(`${appName} has no window at ${x},${y}`);
    use(window, open);
    await act(
      window,
      step((px, py) => [px - window.x, py - window.y]),
    );
  };

  return {
    windowInUse,
    tap: (x: number, y: number) => actAt(x, y, (local) => ({ do: "click", at: local(x, y) })),
    doubleTap: (x: number, y: number) =>
      actAt(x, y, (local) => ({ do: "double_click", at: local(x, y) })),
    drag: (sx: number, sy: number, ex: number, ey: number) =>
      actAt(sx, sy, (local) => ({ do: "drag", at: local(sx, sy), to: { at: local(ex, ey) } })),
    type: async (text: string) => act(await windowInUse(), { do: "type", text }),
    press: async (key: string) => act(await windowInUse(), { do: "press", key: toolKey(key) }),
    close: () => client.close(),
  };
}

export type BackgroundInput = ReturnType<typeof createBackgroundInput>;
