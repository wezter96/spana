import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { createAiChatEmulator } from "./ai-chat-mock.js";

describe("ai chat emulator chunking laws", () => {
  test("NDJSON chunks round-trip arbitrary Unicode content at every boundary", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string({ minLength: 1, maxLength: 40 }),
        fc.integer({ min: 1, max: 7 }),
        async (content, chunkSize) => {
          const mock = createAiChatEmulator({
            format: "ndjson",
            turns: [{ content, chunkSize }],
          });
          const response = mock.handleRequest({
            method: "POST",
            url: "https://app.test/api/chat",
            headers: {},
            bodyText: JSON.stringify({ prompt: "x" }),
          });
          expect(response.status).toBe(200);
          const frames = (await response.text())
            .trim()
            .split("\n")
            .map((line) => uncheckedCast<Record<string, unknown>>(JSON.parse(line)));
          const deltas = frames.filter((frame) => frame["type"] === "delta");
          expect(deltas.length).toBeGreaterThan(0);
          expect(deltas.every((frame) => typeof frame["text"] === "string")).toBe(true);
          expect(deltas.map((frame) => frame["text"]).join("")).toBe(content);
        },
      ),
      { numRuns: 80 },
    );
  });
});
