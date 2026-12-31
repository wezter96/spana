import { describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import fc from "fast-check";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { chromiumPipe } from "./cdp-pipe.js";

describe("chromium pipe framing laws", () => {
  test("any NUL-terminated sequence reconstructs across any single split point", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc
            .string({ maxLength: 30 })
            .filter((value) => /^[\x20-\x7e]*$/.test(value) && !value.includes("\0")),
          { maxLength: 8 },
        ),
        fc.nat(),
        (messages, splitSeed) => {
          const input = new PassThrough();
          const output = new PassThrough();
          const child = uncheckedCast<ChildProcess>(
            Object.assign(new EventEmitter(), { stdio: [null, null, null, input, output] }),
          );
          const socket = chromiumPipe(child);
          const received: string[] = [];
          socket.addEventListener("message", (event) => {
            if (typeof event.data === "string") received.push(event.data);
          });

          const wire = messages.map((message) => `${message}\0`).join("");
          const splitAt = splitSeed % (wire.length + 1);
          output.write(wire.slice(0, splitAt));
          output.write(wire.slice(splitAt));
          expect(received).toEqual(messages);
          socket.close();
        },
      ),
    );
  });
});
