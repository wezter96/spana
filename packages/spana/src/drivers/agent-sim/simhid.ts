import { ifTruthy } from "../../core/compact.js";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export type AgentSimOrientation =
  | "portrait"
  | "landscapeLeft"
  | "landscapeRight"
  | "portraitUpsideDown";

const EDGE_MARGIN = 0.04;
const DEFAULT_TAP_HOLD_MS = 40;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function edgeTag(x: number, y: number): "top" | "bottom" | "left" | "right" | "none" {
  if (y >= 1 - EDGE_MARGIN) return "bottom";
  if (y <= EDGE_MARGIN) return "top";
  if (x <= EDGE_MARGIN) return "left";
  if (x >= 1 - EDGE_MARGIN) return "right";
  return "none";
}

/** Map upright logical screen points into physical panel normalized `[0..1, 0..1]` coordinates. */
export function uprightToPanelRatio(
  x: number,
  y: number,
  screenWidth: number,
  screenHeight: number,
  orientation: AgentSimOrientation = "portrait",
): [number, number] {
  const w = Math.max(1, screenWidth);
  const h = Math.max(1, screenHeight);
  switch (orientation) {
    case "landscapeLeft": {
      const u = x / h;
      const v = y / w;
      return [clamp01(1 - v), clamp01(u)];
    }
    case "landscapeRight": {
      const u = x / h;
      const v = y / w;
      return [clamp01(v), clamp01(1 - u)];
    }
    case "portraitUpsideDown": {
      const u = x / w;
      const v = y / h;
      return [clamp01(1 - u), clamp01(1 - v)];
    }
    case "portrait":
    default:
      return [clamp01(x / w), clamp01(y / h)];
  }
}

/** Resolve x86Sim's data directory (`$X86SIM_DATA`, `$XDG_DATA_HOME/x86sim`, or `~/.local/share/x86sim`). */
function resolveX86SimDataDir(): string {
  if (process.env["X86SIM_DATA"]) return process.env["X86SIM_DATA"];
  if (process.env["XDG_DATA_HOME"]) return join(process.env["XDG_DATA_HOME"], "x86sim");
  return join(homedir(), ".local", "share", "x86sim");
}

/** Resolve the x86Sim device directory for a named phone (defaults to `$AGENT_SIM_DEVICE` or `"p"`). */
function resolveAgentSimDeviceDir(deviceName?: string, dataDir?: string): string {
  const name = deviceName ?? process.env["AGENT_SIM_DEVICE"] ?? "p";
  return isAbsolute(name) || name.includes("/")
    ? name
    : join(dataDir ?? resolveX86SimDataDir(), "var", name ? `device-a64-${name}` : "device-a64");
}

export interface AgentSimScreenInfo {
  width: number;
  height: number;
  scale: number;
  deviceName?: string;
}

/**
 * Read exact logical screen dimensions (in points) and device name from x86Sim's `sim.env`.
 * Returns `null` if `sim.env` is absent or missing screen keys.
 */
export function readAgentSimScreenInfo(
  deviceName?: string,
  dataDir?: string,
): AgentSimScreenInfo | null {
  const envPath = join(resolveAgentSimDeviceDir(deviceName, dataDir), "sim.env");
  if (!existsSync(envPath)) return null;
  try {
    const raw = readFileSync(envPath, "utf8");
    const map = new Map<string, string>();
    for (const line of raw.split(/\r?\n/)) {
      const idx = line.indexOf("=");
      if (idx <= 0) continue;
      map.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim());
    }
    const pxW = Number(map.get("SIMULATOR_MAINSCREEN_WIDTH"));
    const pxH = Number(map.get("SIMULATOR_MAINSCREEN_HEIGHT"));
    const scale = Math.max(1, Number(map.get("SIMULATOR_MAINSCREEN_SCALE")) || 1);
    if (!Number.isFinite(pxW) || !Number.isFinite(pxH) || pxW <= 0 || pxH <= 0) {
      return null;
    }
    const modelName = map.get("SIMULATOR_DEVICE_NAME");
    return {
      width: Math.round(pxW / scale),
      height: Math.round(pxH / scale),
      scale,
      ...ifTruthy(modelName, (val) => ({ deviceName: val })),
    };
  } catch {
    return null;
  }
}

/**
 * Resolve the `simhid.sock` Unix domain socket path for a named `agent-sim` / `x86Sim` phone.
 * Returns `null` if the socket does not currently exist on disk.
 */
export function resolveSimHidSocketPath(deviceName?: string, dataDir?: string): string | null {
  const linkPath = join(resolveAgentSimDeviceDir(deviceName, dataDir), "data", "simhid.sock");
  if (!existsSync(linkPath)) return null;
  try {
    return realpathSync(linkPath);
  } catch {
    return linkPath;
  }
}

/**
 * Persistent Unix-socket client for `x86Sim`'s `simhid` input daemon (text-line protocol).
 *
 * Eliminates per-step `agent-sim` CLI process spawn overhead for taps, swipes, long-presses,
 * pinches, and hardware buttons on Linux iOS Simulators.
 */
function finiteSimHidValue(value: number): number {
  if (!Number.isFinite(value)) {
    throw new Error("simhid gesture coordinates and durations must be finite");
  }
  return value;
}

function finitePositiveSimHidValue(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error("simhid screen dimensions must be finite positive values");
  }
  return value;
}

export class SimHidSocketClient {
  private socketPath: string;
  private sock: Socket | null = null;

  constructor(socketPath: string) {
    this.socketPath = socketPath;
  }

  private async ensureConnected(): Promise<Socket> {
    if (this.sock && !this.sock.destroyed && this.sock.writable) {
      return this.sock;
    }
    const sock = await new Promise<Socket>((resolve, reject) => {
      const s = createConnection(this.socketPath);
      const onError = (err: Error) => {
        s.off("connect", onConnect);
        reject(err);
      };
      const onConnect = () => {
        s.off("error", onError);
        resolve(s);
      };
      s.once("error", onError);
      s.once("connect", onConnect);
    });
    sock.on("close", () => {
      if (this.sock === sock) this.sock = null;
    });
    sock.on("error", () => {
      if (this.sock === sock) this.sock = null;
    });
    this.sock = sock;
    return sock;
  }

  private async sendLine(line: string): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const sock = await this.ensureConnected();
      try {
        await new Promise<void>((resolve, reject) => {
          sock.write(`${line}\n`, (err) => (err ? reject(err) : resolve()));
        });
        return;
      } catch (err) {
        this.close();
        if (attempt === 1) throw err;
      }
    }
  }

  async tap(
    x: number,
    y: number,
    screenWidth: number,
    screenHeight: number,
    opts?: { holdMs?: number; orientation?: AgentSimOrientation },
  ): Promise<void> {
    finiteSimHidValue(x);
    finiteSimHidValue(y);
    finitePositiveSimHidValue(screenWidth);
    finitePositiveSimHidValue(screenHeight);
    if (opts?.holdMs !== undefined) finiteSimHidValue(opts.holdMs);
    const [rx, ry] = uprightToPanelRatio(x, y, screenWidth, screenHeight, opts?.orientation);
    const holdMs = Math.max(15, opts?.holdMs ?? DEFAULT_TAP_HOLD_MS);
    await this.sendLine(`touch down ${rx.toFixed(5)} ${ry.toFixed(5)} ${edgeTag(rx, ry)}`);
    await sleep(holdMs);
    await this.sendLine(`touch up ${rx.toFixed(5)} ${ry.toFixed(5)}`);
  }

  async swipe(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    durationMs: number,
    screenWidth: number,
    screenHeight: number,
    orientation?: AgentSimOrientation,
  ): Promise<void> {
    finiteSimHidValue(fromX);
    finiteSimHidValue(fromY);
    finiteSimHidValue(toX);
    finiteSimHidValue(toY);
    finiteSimHidValue(durationMs);
    finitePositiveSimHidValue(screenWidth);
    finitePositiveSimHidValue(screenHeight);
    const dur = Math.max(50, durationMs);
    const steps = Math.max(4, Math.min(60, Math.round(dur / 16)));
    const stepDelay = dur / steps;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const cx = fromX + (toX - fromX) * t;
      const cy = fromY + (toY - fromY) * t;
      const [rx, ry] = uprightToPanelRatio(cx, cy, screenWidth, screenHeight, orientation);
      if (i === 0) {
        await this.sendLine(`touch down ${rx.toFixed(5)} ${ry.toFixed(5)} ${edgeTag(rx, ry)}`);
      } else {
        await this.sendLine(`touch move ${rx.toFixed(5)} ${ry.toFixed(5)}`);
      }
      if (i < steps) await sleep(stepDelay);
    }
    const [ex, ey] = uprightToPanelRatio(toX, toY, screenWidth, screenHeight, orientation);
    await this.sendLine(`touch up ${ex.toFixed(5)} ${ey.toFixed(5)}`);
  }

  async pinch(
    cx: number,
    cy: number,
    r1: number,
    r2: number,
    durationMs: number,
    screenWidth: number,
    screenHeight: number,
    orientation?: AgentSimOrientation,
  ): Promise<void> {
    finiteSimHidValue(cx);
    finiteSimHidValue(cy);
    finiteSimHidValue(r1);
    finiteSimHidValue(r2);
    finiteSimHidValue(durationMs);
    finitePositiveSimHidValue(screenWidth);
    finitePositiveSimHidValue(screenHeight);
    const dur = Math.max(50, durationMs);
    const steps = Math.max(4, Math.min(60, Math.round(dur / 16)));
    const stepDelay = dur / steps;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const dist = r1 + (r2 - r1) * t;
      const [x1, y1] = uprightToPanelRatio(cx - dist, cy, screenWidth, screenHeight, orientation);
      const [x2, y2] = uprightToPanelRatio(cx + dist, cy, screenWidth, screenHeight, orientation);
      const phase = i === 0 ? "down" : "move";
      await this.sendLine(
        `touch2 ${phase} ${x1.toFixed(5)} ${y1.toFixed(5)} ${x2.toFixed(5)} ${y2.toFixed(5)}`,
      );
      if (i < steps) await sleep(stepDelay);
    }
    const [ex1, ey1] = uprightToPanelRatio(cx - r2, cy, screenWidth, screenHeight, orientation);
    const [ex2, ey2] = uprightToPanelRatio(cx + r2, cy, screenWidth, screenHeight, orientation);
    await this.sendLine(
      `touch2 up ${ex1.toFixed(5)} ${ey1.toFixed(5)} ${ex2.toFixed(5)} ${ey2.toFixed(5)}`,
    );
  }

  async pressButton(name: "home" | "lock" | "volup" | "voldown"): Promise<void> {
    await this.sendLine(`button ${name} down`);
    await sleep(40);
    await this.sendLine(`button ${name} up`);
  }

  close(): void {
    if (this.sock) {
      try {
        this.sock.destroy();
      } catch {
        // already destroyed
      }
      this.sock = null;
    }
  }
}
