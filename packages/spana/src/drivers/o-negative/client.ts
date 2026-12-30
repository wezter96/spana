import { randomBytes } from "node:crypto";
import net from "node:net";
import { Option, Schema } from "effect";

/** Protocol version spoken by O-negative `packages/oneg/remote.blood`. */
export const O_NEGATIVE_PROTOCOL_VERSION = 1;

export interface ONegativeClientOptions {
  host?: string;
  port: number;
  token: string;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
}

const ONegativeLeafSchema = Schema.Struct({
  name: Schema.String,
  role: Schema.String,
  text: Schema.String,
  value: Schema.String,
  x: Schema.Finite,
  y: Schema.Finite,
  w: Schema.Finite,
  h: Schema.Finite,
  parent: Schema.Finite,
  seen: Schema.Boolean,
  on: Schema.Boolean,
  focused: Schema.Boolean,
  selected: Schema.Boolean,
  checked: Schema.Boolean,
});
export type ONegativeLeaf = typeof ONegativeLeafSchema.Type;

export const ONegativeTreeResponseSchema = Schema.Struct({
  ok: Schema.Boolean,
  frame: Schema.Finite,
  moves: Schema.Boolean,
  w: Schema.Finite,
  h: Schema.Finite,
  doubled: Schema.Array(Schema.String),
  nodes: Schema.Array(ONegativeLeafSchema),
});
export type ONegativeTreeResponse = typeof ONegativeTreeResponseSchema.Type;

const ONegativeFineResponseSchema = Schema.Struct({
  ok: Schema.Literal(true),
  v: Schema.Finite,
  frame: Schema.Finite,
  used: Schema.Boolean,
  x: Schema.Finite,
  y: Schema.Finite,
});
export type ONegativeFineResponse = typeof ONegativeFineResponseSchema.Type;

const ONegativeWrongResponseSchema = Schema.Struct({
  ok: Schema.Literal(false),
  why: Schema.String,
  names: Schema.Array(Schema.String),
});

const ONegativeEyeShotSchema = Schema.Struct({
  n: Schema.Finite,
  frame: Schema.Finite,
  at: Schema.Finite,
  kind: Schema.String,
  message: Schema.Finite,
  draw: Schema.Finite,
  layout: Schema.Finite,
  paint: Schema.Finite,
  hand: Schema.Finite,
  rest: Schema.Finite,
  all: Schema.Finite,
  messages: Schema.Finite,
  draws: Schema.Finite,
  steps: Schema.Finite,
  views: Schema.Finite,
  texts: Schema.Finite,
  measured: Schema.Finite,
  hits: Schema.Finite,
  misses: Schema.Finite,
  images: Schema.Finite,
  uploads: Schema.Finite,
  upload_bytes: Schema.Finite,
  new: Schema.Finite,
  gone: Schema.Finite,
  changed: Schema.Finite,
  moved: Schema.Finite,
  what: Schema.Array(Schema.String),
  why: Schema.Array(Schema.String),
});
export type ONegativeEyeShot = typeof ONegativeEyeShotSchema.Type;

const ONegativeEyeHeardSchema = Schema.Struct({
  n: Schema.Finite,
  at: Schema.Finite,
  what: Schema.String,
});

const ONegativeEyeHeldSchema = Schema.Struct({
  pictures: Schema.Finite,
  bytes: Schema.Finite,
  limit: Schema.Finite,
});

const ONegativeEyeSeenSchema = Schema.Struct({
  ok: Schema.Boolean,
  now: Schema.Finite,
  frame: Schema.Finite,
  since: Schema.Finite,
  more: Schema.Boolean,
  shots: Schema.Array(ONegativeEyeShotSchema),
  heard: Schema.Array(ONegativeEyeHeardSchema),
  held: ONegativeEyeHeldSchema,
  model: Schema.String,
});
export type ONegativeEyeSeen = typeof ONegativeEyeSeenSchema.Type;

const JsonFromString = Schema.fromJsonString(Schema.Json);

/** Generate a CSPRNG hex token matching O-negative's minimum 16-char requirement. */
export function generateONegativeToken(): string {
  return randomBytes(16).toString("hex");
}

export class ONegativeProtocolError extends Error {
  readonly names: readonly string[];
  constructor(message: string, names: readonly string[] = []) {
    super(message);
    this.name = "ONegativeProtocolError";
    this.names = names;
  }
}

const KEY_ALIASES = new Map<string, string>([
  ["return", "enter"],
  ["enter", "enter"],
  ["tab", "tab"],
  ["escape", "escape"],
  ["esc", "escape"],
  ["space", "space"],
  [" ", "space"],
  ["backspace", "backspace"],
  ["delete", "delete"],
  ["del", "delete"],
  ["arrowup", "up"],
  ["up", "up"],
  ["arrowdown", "down"],
  ["down", "down"],
  ["arrowleft", "left"],
  ["left", "left"],
  ["arrowright", "right"],
  ["right", "right"],
  ["home", "home"],
  ["end", "end"],
  ["pageup", "pageup"],
  ["pagedown", "pagedown"],
]);

/**
 * Translate Playwright/Spana key chords (e.g. `"Control+k"`, `"Meta+n"`, `"Shift+Enter"`)
 * into O-negative protocol v1 `{ text, mods }`:
 * `mods` bitmask: `1 = Cmd (Ctrl on Linux), 2 = Shift, 4 = Alt, 8 = Ctrl`.
 */
export function mapKeyToONegative(
  rawKey: string,
  platform: "linux" | "macos" | "ios" | "android" = "linux",
): { text: string; mods: number } {
  const plusKey = rawKey.length > 1 && rawKey.endsWith("++");
  const parts = (plusKey ? rawKey.slice(0, -2) : rawKey).split("+").filter((p) => p.length > 0);
  if (plusKey) parts.push("+");
  if (rawKey === "+" || parts.length === 0) {
    return { text: "+", mods: 0 };
  }
  const keyPart = parts.at(-1) ?? rawKey;
  let mods = 0;
  for (let i = 0; i < parts.length - 1; i++) {
    const mod = (parts[i] ?? "").toLowerCase();
    if (mod === "meta" || mod === "cmd" || mod === "command") {
      mods |= 1;
    } else if (mod === "controlorcommand" || mod === "ctrlormeta") {
      mods |= 1;
    } else if (mod === "shift") {
      mods |= 2;
    } else if (mod === "alt" || mod === "option") {
      mods |= 4;
    } else if (mod === "control" || mod === "ctrl") {
      // On Linux O-negative shortcuts bind Cmd/primary shortcut bit (1) as Ctrl.
      mods |= platform === "linux" ? 1 : 8;
    }
  }
  const lower = keyPart.toLowerCase();
  const mapped = KEY_ALIASES.get(lower);
  if (mapped) return { text: mapped, mods };
  if (keyPart.length === 1) return { text: keyPart, mods };
  return { text: lower, mods };
}

interface PendingWaiter {
  resolve: (line: string) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Persistent loopback TCP JSON-lines client for O-negative protocol v1.
 * Serializes requests over one socket and reconnects transparently once on drop.
 */
export class ONegativeClient {
  private readonly host: string;
  private readonly port: number;
  private readonly token: string;
  private readonly connectTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private socket: net.Socket | null = null;
  private readBuffer = "";
  private waiter: PendingWaiter | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(options: ONegativeClientOptions) {
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port;
    this.token = options.token;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 15_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    if (this.token.length < 16) {
      throw new Error("O-negative protocol requires a token of at least 16 characters.");
    }
  }

  private rejectWaiter(err: Error): void {
    const w = this.waiter;
    if (!w) return;
    this.waiter = null;
    clearTimeout(w.timer);
    w.reject(err);
  }

  private handleData(chunk: Buffer | string): void {
    this.readBuffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    const nl = this.readBuffer.indexOf("\n");
    if (nl < 0) return;
    const line = this.readBuffer.slice(0, nl);
    this.readBuffer = this.readBuffer.slice(nl + 1);
    const w = this.waiter;
    if (w) {
      this.waiter = null;
      clearTimeout(w.timer);
      w.resolve(line);
    }
  }

  private openSocket(): Promise<net.Socket> {
    return new Promise<net.Socket>((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port });
      sock.setNoDelay(true);
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        sock.destroy();
        reject(new Error(`Timed out connecting to O-negative at ${this.host}:${this.port}`));
      }, this.connectTimeoutMs);
      sock.once("connect", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.socket = sock;
        this.readBuffer = "";
        sock.on("data", (chunk) => this.handleData(chunk));
        sock.on("error", (err) => {
          this.rejectWaiter(err);
          if (this.socket === sock) this.socket = null;
        });
        sock.on("close", () => {
          this.rejectWaiter(new Error("O-negative test connection closed"));
          if (this.socket === sock) this.socket = null;
        });
        resolve(sock);
      });
      sock.once("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock.destroy();
        reject(err);
      });
    });
  }

  private async ensureSocket(): Promise<net.Socket> {
    if (this.closed) {
      throw new Error("O-negative client has been closed");
    }
    if (this.socket && !this.socket.destroyed) return this.socket;
    return this.openSocket();
  }

  private async sendOnce(
    payload: Record<string, Schema.Json>,
    timeoutMs: number,
  ): Promise<Schema.Json> {
    const sock = await this.ensureSocket();
    const wire = `${JSON.stringify({ v: O_NEGATIVE_PROTOCOL_VERSION, token: this.token, ...payload })}\n`;
    const rawLine = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiter) {
          this.waiter = null;
          sock.destroy();
          if (this.socket === sock) this.socket = null;
          reject(
            new Error(
              `O-negative request "${typeof payload["ask"] === "string" ? payload["ask"] : ""}" timed out after ${timeoutMs}ms`,
            ),
          );
        }
      }, timeoutMs);
      this.waiter = { resolve, reject, timer };
      sock.write(wire, "utf8", (err) => {
        if (err) this.rejectWaiter(err);
      });
    });
    const decoded = Schema.decodeOption(JsonFromString)(rawLine);
    if (Option.isNone(decoded)) {
      throw new Error(`Invalid JSON from O-negative: ${rawLine.slice(0, 200)}`);
    }
    const wrong = Schema.decodeUnknownOption(ONegativeWrongResponseSchema)(decoded.value);
    if (Option.isSome(wrong)) {
      throw new ONegativeProtocolError(wrong.value.why, wrong.value.names);
    }
    return decoded.value;
  }

  /** Wait until the app starts listening and responds to `hello`. */
  async waitUntilReady(timeoutMs = this.connectTimeoutMs): Promise<ONegativeFineResponse> {
    const deadline = Date.now() + timeoutMs;
    let delay = 15;
    let lastError: unknown;
    while (Date.now() < deadline && !this.closed) {
      try {
        return await this.hello();
      } catch (err) {
        lastError = err;
        this.destroySocket();
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await new Promise((r) => setTimeout(r, Math.min(delay, remaining)));
        delay = Math.min(100, Math.round(delay * 1.5));
      }
    }
    throw new Error(
      `O-negative app did not answer hello on ${this.host}:${this.port} within ${timeoutMs}ms: ${String(lastError)}`,
    );
  }

  request(
    payload: Record<string, Schema.Json>,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<Schema.Json> {
    const run = async (): Promise<Schema.Json> => {
      try {
        return await this.sendOnce(payload, timeoutMs);
      } catch (err) {
        if (err instanceof ONegativeProtocolError || this.closed) throw err;
        this.destroySocket();
        return this.sendOnce(payload, timeoutMs);
      }
    };
    const next = this.chain.then(run, run);
    this.chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async requestFine(
    payload: Record<string, Schema.Json>,
    timeoutMs?: number,
  ): Promise<ONegativeFineResponse> {
    const raw = await this.request(payload, timeoutMs);
    return Schema.decodeUnknownSync(ONegativeFineResponseSchema)(raw);
  }

  hello(): Promise<ONegativeFineResponse> {
    return this.requestFine({ ask: "hello" });
  }

  async treeRaw(): Promise<string> {
    const raw = await this.request({ ask: "tree" });
    return JSON.stringify(raw);
  }

  async tree(): Promise<ONegativeTreeResponse> {
    const raw = await this.request({ ask: "tree" });
    return Schema.decodeUnknownSync(ONegativeTreeResponseSchema)(raw);
  }

  tap(
    target: { name: string; times?: number } | { x: number; y: number; times?: number },
  ): Promise<ONegativeFineResponse> {
    return this.requestFine({ ask: "tap", ...target });
  }

  hold(
    target: { name: string; ms?: number } | { x: number; y: number; ms?: number },
  ): Promise<ONegativeFineResponse> {
    return this.requestFine({ ask: "hold", ...target });
  }

  swipe(opts: {
    x: number;
    y: number;
    to_x: number;
    to_y: number;
    ms?: number;
  }): Promise<ONegativeFineResponse> {
    return this.requestFine({ ask: "swipe", ...opts });
  }

  reach(name: string, limit = 10_000): Promise<ONegativeFineResponse> {
    return this.requestFine({ ask: "reach", name, limit }, limit + 5_000);
  }

  type(text: string): Promise<ONegativeFineResponse> {
    return this.requestFine({ ask: "type", text });
  }

  clear(): Promise<ONegativeFineResponse> {
    return this.requestFine({ ask: "clear" });
  }

  key(text: string, mods = 0): Promise<ONegativeFineResponse> {
    return this.requestFine({ ask: "key", text, mods });
  }

  back(): Promise<ONegativeFineResponse> {
    return this.requestFine({ ask: "back" });
  }

  link(url: string): Promise<ONegativeFineResponse> {
    return this.requestFine({ ask: "link", text: url });
  }

  dark(on: boolean): Promise<ONegativeFineResponse> {
    return this.requestFine({ ask: "dark", on });
  }

  sight(opts: { contrast?: boolean; bold?: boolean }): Promise<ONegativeFineResponse> {
    const tokens: string[] = [];
    if (opts.contrast) tokens.push("contrast");
    if (opts.bold) tokens.push("bold");
    return this.requestFine({ ask: "sight", text: tokens.join(" ") });
  }

  idle(limit = 10_000): Promise<ONegativeFineResponse> {
    return this.requestFine({ ask: "idle", limit }, limit + 5_000);
  }

  reset(limit = 10_000): Promise<ONegativeFineResponse> {
    return this.requestFine({ ask: "reset", limit }, limit + 5_000);
  }

  shot(filePath: string): Promise<ONegativeFineResponse> {
    return this.requestFine({ ask: "shot", text: filePath });
  }

  boxes(): Promise<Schema.Json> {
    return this.request({ ask: "boxes" });
  }

  async pictures(since = 0): Promise<ONegativeEyeSeen> {
    const raw = await this.request({ ask: "pictures", since });
    return Schema.decodeUnknownSync(ONegativeEyeSeenSchema)(raw);
  }

  unwatch(): Promise<ONegativeFineResponse> {
    return this.requestFine({ ask: "unwatch" });
  }

  private destroySocket(): void {
    const sock = this.socket;
    this.socket = null;
    if (sock && !sock.destroyed) {
      sock.destroy();
    }
  }

  close(): void {
    this.closed = true;
    this.rejectWaiter(new Error("O-negative client closed"));
    this.destroySocket();
  }
}
