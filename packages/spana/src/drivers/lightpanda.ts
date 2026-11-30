/**
 * Lightpanda launcher (experimental, `execution.web.engine: "lightpanda"`).
 *
 * Lightpanda (https://lightpanda.io) is a headless browser written in Zig with no layout or
 * rendering. It speaks CDP over a single WebSocket at `/`. Each CDP connection gets its own
 * isolated browser with at most ONE browser context at a time, so spana gives every worker
 * its own connection (and, by default, its own process).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DirectCdpBrowserHandle } from "./cdp-browser.js";

export interface LightpandaLaunchOptions {
  /** Binary path. Default: `$SPANA_LIGHTPANDA_PATH`, `~/.local/lightpanda/lightpanda`, `lightpanda` on PATH. */
  executablePath?: string;
  /** Extra `lightpanda serve` flags. */
  args?: string[];
  launchTimeout?: number;
}

export function resolveLightpandaExecutable(explicit?: string): string {
  if (explicit) return explicit;
  const fromEnv = process.env["SPANA_LIGHTPANDA_PATH"];
  if (fromEnv) return fromEnv;
  const local = join(homedir(), ".local", "lightpanda", "lightpanda");
  if (existsSync(local)) return local;
  return "lightpanda";
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

/** Start `lightpanda serve` on a free port and wait until `/json/version` answers. */
export async function launchLightpanda(
  options: LightpandaLaunchOptions = {},
): Promise<DirectCdpBrowserHandle & { startMs: number }> {
  const bin = resolveLightpandaExecutable(options.executablePath);
  const timeoutMs = options.launchTimeout ?? 15_000;
  const t0 = performance.now();
  // Retry on a port race (another process grabbed the free port between probe and bind).
  for (let attempt = 0; ; attempt++) {
    const port = await freePort();
    const child: ChildProcess = spawn(
      bin,
      [
        "serve",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        // spana's timezone emulation is per worker; one process per worker keeps it isolated.
        "--cdp-allow-timezone-override",
        "--cdp-max-message-size",
        String(16 * 1024 * 1024),
        // Chrome's `execution.web.args` never apply here: Lightpanda has its own flags.
        ...(options.args ??
          process.env["SPANA_LIGHTPANDA_ARGS"]?.split(/\s+/).filter(Boolean) ??
          []),
      ],
      {
        stdio: ["ignore", "ignore", "pipe"],
        env: { ...process.env, LIGHTPANDA_DISABLE_TELEMETRY: "true" },
      },
    );
    let stderr = "";
    const state = { exited: false };
    child.stderr?.on("data", (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-4000);
    });
    child.on("exit", () => {
      state.exited = true;
    });
    const httpEndpoint = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + timeoutMs;
    let wsUrl: string | undefined;
    while (Date.now() < deadline && !state.exited) {
      try {
        const res = await fetch(`${httpEndpoint}/json/version`, {
          signal: AbortSignal.timeout(500),
        });
        if (res.ok) {
          const data = (await res.json()) as { webSocketDebuggerUrl?: string };
          wsUrl = data.webSocketDebuggerUrl ?? `ws://127.0.0.1:${port}/`;
          break;
        }
      } catch {
        // booting
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    if (!wsUrl) {
      child.kill("SIGKILL");
      if (state.exited && attempt < 2 && /address|in use/i.test(stderr)) continue;
      throw new Error(
        `Lightpanda (${bin}) ${state.exited ? "exited before answering" : `did not answer within ${timeoutMs}ms`} on ${httpEndpoint}${stderr ? `\nstderr:\n${stderr.trim()}` : ""}\nInstall: https://github.com/lightpanda-io/browser/releases (set SPANA_LIGHTPANDA_PATH).`,
      );
    }
    const startMs = performance.now() - t0;
    return {
      httpEndpoint,
      browserWsUrl: wsUrl,
      reused: false,
      pid: child.pid,
      startMs,
      close: async () => {
        if (state.exited) return;
        child.kill("SIGTERM");
        await new Promise<void>((r) => {
          const t = setTimeout(() => {
            child.kill("SIGKILL");
            r();
          }, 1000);
          child.once("exit", () => {
            clearTimeout(t);
            r();
          });
        });
      },
    };
  }
}
