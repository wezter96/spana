import { describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import type { MinimalWebSocketEvent } from "./cdp-client-types.js";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { chromiumPipe } from "./cdp-pipe.js";

function harness() {
  const input = new PassThrough();
  const output = new PassThrough();
  const child = uncheckedCast<ChildProcess>(
    Object.assign(new EventEmitter(), { stdio: [null, null, null, input, output] }),
  );
  return { input, output, child, socket: chromiumPipe(child) };
}

describe("chromiumPipe", () => {
  test("requires debugging pipes on file descriptors 3 and 4", () => {
    const child = uncheckedCast<ChildProcess>(
      Object.assign(new EventEmitter(), { stdio: [null, null, null, null, null] }),
    );
    expect(() => chromiumPipe(child)).toThrow("Missing Chromium debugging pipes");
  });

  test("writes each outbound message as NUL-terminated UTF-8", () => {
    const { input, socket } = harness();
    socket.send('{"id":1,"method":"Runtime.evaluate"}');
    expect(input.read()?.toString("utf8")).toBe('{"id":1,"method":"Runtime.evaluate"}\0');
    expect(socket.readyState).toBe(1);
  });

  test("reassembles fragmented messages and splits coalesced messages", () => {
    const { output, socket } = harness();
    const messages: string[] = [];
    socket.addEventListener("message", (event) => {
      if (typeof event.data === "string") messages.push(event.data);
    });

    output.write('{"id":');
    expect(messages).toEqual([]);
    output.write('1}\0{"id":2}\0{"id"');
    expect(messages).toEqual(['{"id":1}', '{"id":2}']);
    output.write(":3}\0");
    expect(messages).toEqual(['{"id":1}', '{"id":2}', '{"id":3}']);
  });

  test("keeps split multibyte UTF-8 characters intact across pipe chunks", () => {
    const { output, socket } = harness();
    const messages: string[] = [];
    socket.addEventListener("message", (event) => {
      if (typeof event.data === "string") messages.push(event.data);
    });
    const bytes = Buffer.from('{"result":"é"}\0', "utf8");
    const split = bytes.indexOf(0xa9);

    output.write(bytes.subarray(0, split));
    output.write(bytes.subarray(split));

    expect(messages).toEqual(['{"result":"é"}']);
  });

  test("close is idempotent, destroys both pipe ends, and prevents later sends", () => {
    const { input, output, socket } = harness();
    let closeEvents = 0;
    socket.addEventListener("close", () => closeEvents++);

    socket.close();
    socket.close();

    expect(closeEvents).toBe(1);
    expect(socket.readyState).toBe(3);
    expect(input.destroyed).toBe(true);
    expect(output.destroyed).toBe(true);
    expect(() => socket.send("{}")).toThrow("Chromium pipe closed");
  });

  test("child exit closes the pipe exactly once without emitting a partial message", () => {
    const { child, output, socket } = harness();
    const messages: string[] = [];
    let closeEvents = 0;
    socket.addEventListener("message", (event) => {
      if (typeof event.data === "string") messages.push(event.data);
    });
    socket.addEventListener("close", () => closeEvents++);
    output.write('{"partial"');

    child.emit("exit", 0, null);
    socket.close();

    expect(messages).toEqual([]);
    expect(closeEvents).toBe(1);
    expect(socket.readyState).toBe(3);
  });

  test("rejects either missing debugging pipe end", () => {
    const inputOnly = uncheckedCast<ChildProcess>(
      Object.assign(new EventEmitter(), { stdio: [null, null, null, new PassThrough(), null] }),
    );
    const outputOnly = uncheckedCast<ChildProcess>(
      Object.assign(new EventEmitter(), { stdio: [null, null, null, null, new PassThrough()] }),
    );
    expect(() => chromiumPipe(inputOnly)).toThrow("Missing Chromium debugging pipes");
    expect(() => chromiumPipe(outputOnly)).toThrow("Missing Chromium debugging pipes");
  });

  test("pipe errors and output end close the socket exactly once", () => {
    for (const event of [
      "input-error",
      "output-error",
      "output-end",
      "output-close",
      "child-error",
    ] as const) {
      const { child, input, output, socket } = harness();
      let closeEvents = 0;
      socket.addEventListener("close", () => closeEvents++);
      if (event === "input-error") input.emit("error", new Error("input failed"));
      else if (event === "output-error") output.emit("error", new Error("output failed"));
      else if (event === "output-close") output.emit("close");
      else if (event === "child-error") child.emit("error", new Error("child failed"));
      else output.emit("end");
      socket.close();
      expect(closeEvents).toBe(1);
      expect(socket.readyState).toBe(3);
    }
  });

  test("removeEventListener removes only the registered listener", () => {
    const { output, socket } = harness();
    const messages: string[] = [];
    const listener = (event: MinimalWebSocketEvent) => {
      if (typeof event.data === "string") messages.push(event.data);
    };
    socket.addEventListener("message", listener);
    if (!socket.removeEventListener) throw new Error("missing removeEventListener");
    socket.removeEventListener("message", listener);
    output.write("{}\0");
    expect(messages).toEqual([]);
  });
});
