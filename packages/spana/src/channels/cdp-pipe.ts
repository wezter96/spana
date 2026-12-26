import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import type { MinimalWebSocket, MinimalWebSocketEvent } from "./cdp-client.js";

// Chromium reads NUL-terminated UTF-8 commands on fd 3 and writes replies on fd 4.
export function chromiumPipe(child: ChildProcess): MinimalWebSocket {
  const input = child.stdio[3];
  const output = child.stdio[4];
  if (!input || !("write" in input) || !output || !("setEncoding" in output)) {
    throw new Error("Missing Chromium debugging pipes");
  }
  const events = new EventEmitter();
  let pending = "";
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    input?.destroy();
    output?.destroy();
    events.emit("close", {});
  }
  input.on("error", close);
  output.on("error", close);
  output.on("close", close);
  output.on("end", close);
  child.once("exit", close);
  child.once("error", close);
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => {
    const messages = chunk.split("\0");
    if (messages.length === 1) {
      pending += chunk;
      return;
    }
    const last = messages.pop() ?? "";
    messages[0] = pending + messages[0];
    pending = last;
    for (const data of messages) events.emit("message", { data });
  });
  return {
    get readyState() {
      return closed ? 3 : 1;
    },
    send(data) {
      if (closed) throw new Error("Chromium pipe closed");
      input.write(data + "\0");
    },
    close,
    addEventListener(type, listener: (event: MinimalWebSocketEvent) => void) {
      events.on(type, listener);
    },
    removeEventListener(type, listener) {
      events.off(type, listener);
    },
  };
}
