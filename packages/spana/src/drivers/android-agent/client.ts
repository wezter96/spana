import { Effect, Option, Schema } from "effect";
import { createConnection, type Socket } from "node:net";
import { ifDefined } from "../../core/compact.js";
import { uncheckedCast } from "../../core/unchecked-generic.js";
import { runEffectPromise } from "../../effect/runtime.js";
import { DriverError } from "../../errors.js";
import type { Element } from "../../schemas/element.js";
import type { TouchSequence } from "../raw-driver.js";

export interface AndroidAgentFindQuery {
  id?: string;
  text?: string;
  exact?: boolean;
  accessibilityLabel?: string;
  classNames?: string[];
}

export interface AndroidAgentClientOptions {
  timeoutMs?: number;
}

type AndroidAgentParamValue =
  | Schema.Json
  | ReadonlyArray<TouchSequence>
  | ReadonlyArray<Record<string, unknown>>
  | undefined;
type AndroidAgentParams = Record<string, AndroidAgentParamValue>;

function finiteGestureValue(value: number): number {
  if (!Number.isFinite(value)) {
    throw new Error("Android agent gesture coordinates and durations must be finite");
  }
  return value;
}

function validateTouchSequences(sequences: readonly TouchSequence[]): void {
  for (const sequence of sequences) {
    finiteGestureValue(sequence.id);
    for (const action of sequence.actions) {
      if (action.type === "move") {
        finiteGestureValue(action.x);
        finiteGestureValue(action.y);
        if (action.duration !== undefined) finiteGestureValue(action.duration);
      } else if (action.type === "pause") {
        finiteGestureValue(action.duration);
      }
    }
  }
}

const AgentResponseSchema = Schema.Struct({
  id: Schema.Finite,
  error: Schema.optional(Schema.NullOr(Schema.String)),
  result: Schema.optional(Schema.Json),
});
const AgentResponseFromJson = Schema.fromJsonString(AgentResponseSchema);

interface PendingRequest {
  resolve: (value: Schema.Json | undefined) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Persistent NDJSON-over-TCP client for Spana's lean on-device Android agent
 * (`com.spana.agent.SpanaAgent`).
 *
 * Uses a single TCP connection with `TCP_NODELAY` (no per-request HTTP overhead)
 * and correlates requests/responses by numeric `id`.
 */
export class AndroidAgentClient {
  private readonly host: string;
  private readonly port: number;
  private readonly timeoutMs: number;

  private socket: Socket | null = null;
  private connecting: Promise<void> | null = null;
  private readBuffer = "";
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();

  constructor(host: string, port: number, options: AndroidAgentClientOptions = {}) {
    this.host = host;
    this.port = port;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  private async ensureConnected(): Promise<Socket> {
    if (this.socket && !this.socket.destroyed) {
      return this.socket;
    }
    if (this.connecting) {
      await this.connecting;
      if (!this.socket) throw new Error("AndroidAgent socket unavailable after connect");
      return this.socket;
    }

    this.connecting = new Promise<void>((resolve, reject) => {
      const sock = createConnection({ host: this.host, port: this.port });
      let settled = false;

      const timer = setTimeout(
        () => {
          if (settled) return;
          settled = true;
          sock.destroy();
          reject(new Error(`AndroidAgent connect timed out (${this.host}:${this.port})`));
        },
        Math.min(this.timeoutMs, 5000),
      );

      sock.once("connect", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock.setNoDelay(true);
        this.socket = sock;
        resolve();
      });

      sock.once("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      sock.on("data", (chunk: Buffer) => {
        this.readBuffer += chunk.toString("utf-8");
        let nlIdx = this.readBuffer.indexOf("\n");
        while (nlIdx !== -1) {
          const line = this.readBuffer.slice(0, nlIdx).trim();
          this.readBuffer = this.readBuffer.slice(nlIdx + 1);
          if (line) this.handleLine(line);
          nlIdx = this.readBuffer.indexOf("\n");
        }
      });

      sock.on("close", () => {
        if (this.socket === sock) {
          this.socket = null;
        }
        this.readBuffer = "";
        for (const [, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(new Error("AndroidAgent socket closed"));
        }
        this.pending.clear();
      });
    });

    try {
      await this.connecting;
    } finally {
      this.connecting = null;
    }
    if (!this.socket) throw new Error("AndroidAgent socket unavailable after connect");
    return this.socket;
  }

  private handleLine(line: string): void {
    const decoded = Schema.decodeOption(AgentResponseFromJson)(line);
    if (Option.isNone(decoded)) return;
    const response = decoded.value;
    const entry = this.pending.get(response.id);
    if (!entry) return;
    this.pending.delete(response.id);
    clearTimeout(entry.timer);
    if (typeof response.error === "string") {
      entry.reject(new Error(`AndroidAgent error: ${response.error}`));
    } else {
      entry.resolve(response.result);
    }
  }

  async call<T = Schema.Json | undefined>(
    method: string,
    params: AndroidAgentParams = {},
    timeoutOverrideMs?: number,
  ): Promise<T> {
    const sock = await this.ensureConnected();
    const id = this.nextId++;
    const timeout = timeoutOverrideMs ?? this.timeoutMs;
    const payload = `${JSON.stringify({ id, method, params })}\n`;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`AndroidAgent "${method}" timed out after ${timeout}ms`));
      }, timeout);

      this.pending.set(id, {
        resolve: (value) => resolve(uncheckedCast<T>(value)),
        reject,
        timer,
      });
      sock.write(payload, (err) => {
        if (err) {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  async ping(timeoutMs = 500): Promise<boolean> {
    const res = await runEffectPromise(
      Effect.tryPromise({
        try: () => this.call<{ ok?: boolean } | null | undefined>("ping", {}, timeoutMs),
        catch: (cause) => new DriverError({ message: String(cause) }),
      }).pipe(Effect.option),
    );
    return Option.isSome(res) && res.value?.ok === true;
  }

  async getWindowSize(): Promise<{ width: number; height: number }> {
    return this.call<{ width: number; height: number }>("windowSize");
  }

  async dumpHierarchy(): Promise<Element> {
    return this.call<Element>("dumpHierarchy");
  }

  async findElements(query: AndroidAgentFindQuery): Promise<Element[]> {
    const params = {
      ...ifDefined(query.id, (v) => ({ id: v })),
      ...ifDefined(query.text, (v) => ({ text: v })),
      ...ifDefined(query.exact, (v) => ({ exact: v })),
      ...ifDefined(query.accessibilityLabel, (v) => ({ accessibilityLabel: v })),
      ...ifDefined(query.classNames, (v) => ({ classNames: v })),
    };
    const res = await this.call<Element[]>("findElements", params);
    return Array.isArray(res) ? res : [];
  }

  async batch(
    ops: ReadonlyArray<Record<string, unknown>>,
    timeoutMs = 15_000,
  ): Promise<{
    ok: boolean;
    failedIndex?: number;
    error?: string;
    steps: Array<{
      command: string;
      status: "passed" | "failed";
      durationMs: number;
      error?: string;
    }>;
  }> {
    return this.call("batch", { ops }, timeoutMs);
  }

  async tap(x: number, y: number, sync = false): Promise<void> {
    await this.call("tap", { x: finiteGestureValue(x), y: finiteGestureValue(y), sync });
  }

  async doubleTap(x: number, y: number, sync = false): Promise<void> {
    await this.call("doubleTap", { x: finiteGestureValue(x), y: finiteGestureValue(y), sync });
  }

  async longPress(x: number, y: number, duration: number, sync = false): Promise<void> {
    await this.call("longPress", {
      x: finiteGestureValue(x),
      y: finiteGestureValue(y),
      duration: finiteGestureValue(duration),
      sync,
    });
  }

  async swipe(
    startX: number,
    startY: number,
    endX: number,
    endY: number,
    duration: number,
    sync = false,
  ): Promise<void> {
    await this.call("swipe", {
      startX: finiteGestureValue(startX),
      startY: finiteGestureValue(startY),
      endX: finiteGestureValue(endX),
      endY: finiteGestureValue(endY),
      duration: finiteGestureValue(duration),
      sync,
    });
  }

  async multiTouch(sequences: TouchSequence[]): Promise<void> {
    validateTouchSequences(sequences);
    await this.call("multiTouch", { sequences });
  }

  async replaceFocusedText(text: string): Promise<boolean> {
    return this.call<boolean>("replaceFocusedText", { text });
  }

  async inputText(text: string): Promise<boolean> {
    return this.call<boolean>("inputText", { text });
  }

  async pressKeyCode(keyCode: number): Promise<void> {
    await this.call("pressKeyCode", { keyCode });
  }

  async getScreenshot(opts?: { format?: "png" | "jpeg"; quality?: number }): Promise<Uint8Array> {
    const base64 = await this.call<string>("screenshot", {
      format: opts?.format ?? "png",
      quality: opts?.quality ?? 80,
    });
    return Buffer.from(base64, "base64");
  }

  async setOrientation(orientation: "PORTRAIT" | "LANDSCAPE"): Promise<void> {
    await this.call("setOrientation", { orientation });
  }

  async acceptSystemAlert(): Promise<boolean> {
    return this.call<boolean>("acceptSystemAlert");
  }

  async dismissSystemAlert(): Promise<boolean> {
    return this.call<boolean>("dismissSystemAlert");
  }

  async shutdown(): Promise<void> {
    try {
      await this.call("shutdown", {}, 1000);
    } catch {
      // Agent may close socket immediately on exit
    } finally {
      this.close();
    }
  }

  close(): void {
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
  }
}
