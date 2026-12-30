import { createConnection, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { isRecord } from "../../core/type-guards.js";
import { uncheckedCast } from "../../core/unchecked-generic.js";

export interface NativeBridgeClientOptions {
  host?: string;
  port: number;
  token: string;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
}

/**
 * Persistent NDJSON TCP client for Spana's optional in-app iOS (SwiftUI/UIKit) and
 * Android (Jetpack Compose/View) debug bridge — sub-millisecond hierarchy walks,
 * direct action dispatch, and 1-RTT native `batch`.
 */
export class NativeBridgeClient {
  private readonly host: string;
  private readonly port: number;
  private readonly token: string;
  private readonly connectTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private socket: Socket | null = null;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    {
      resolve: (val: Record<string, unknown>) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(options: NativeBridgeClientOptions) {
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port;
    this.token = options.token;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
  }

  private rejectAll(err: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  async connect(): Promise<void> {
    if (this.socket && !this.socket.destroyed) return;
    await new Promise<void>((resolve, reject) => {
      const sock = createConnection({ host: this.host, port: this.port });
      sock.setNoDelay(true);
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          sock.destroy();
          reject(
            new Error(
              `NativeBridge connect to ${this.host}:${this.port} timed out after ${this.connectTimeoutMs}ms`,
            ),
          );
        }
      }, this.connectTimeoutMs);

      sock.once("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
          return;
        }
        this.rejectAll(err);
      });

      sock.once("connect", () => {
        settled = true;
        clearTimeout(timer);
        this.socket = sock;
        const rl = createInterface({ input: sock });
        rl.on("line", (line) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          let parsed: unknown;
          try {
            parsed = JSON.parse(trimmed);
          } catch {
            return;
          }
          if (!isRecord(parsed)) return;
          const id = typeof parsed["id"] === "number" ? parsed["id"] : -1;
          const entry = this.pending.get(id);
          if (!entry) return;
          this.pending.delete(id);
          clearTimeout(entry.timer);
          if (parsed["ok"] === false) {
            entry.reject(
              new Error(
                typeof parsed["error"] === "string" ? parsed["error"] : "native-bridge error",
              ),
            );
          } else {
            entry.resolve(parsed);
          }
        });
        sock.once("close", () => {
          this.socket = null;
          this.rejectAll(new Error("NativeBridge connection closed"));
        });
        resolve();
      });
    });
    try {
      await this.request({ op: "hello", v: 1, token: this.token });
    } catch (err) {
      this.close();
      throw err;
    }
  }

  async request<T extends Record<string, unknown>>(
    payload: Record<string, unknown>,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<T> {
    if (!this.socket || this.socket.destroyed) {
      throw new Error("NativeBridge client is not connected");
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`NativeBridge "${String(payload["op"])}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (val) => resolve(uncheckedCast<T>(val)),
        reject,
        timer,
      });
      this.socket!.write(`${JSON.stringify({ ...payload, id })}\n`);
    });
  }

  close(): void {
    const sock = this.socket;
    this.socket = null;
    this.rejectAll(new Error("NativeBridge client closed"));
    sock?.destroy();
  }
}
