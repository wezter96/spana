import { describe, expect, test } from "bun:test";
import { rejectionOf } from "../../testing/rejection-of.js";
import { AndroidAgentClient } from "./client.js";

describe("AndroidAgentClient gestures", () => {
  test("rejects non-finite input before opening a socket", async () => {
    const client = new AndroidAgentClient("127.0.0.1", 1, { timeoutMs: 10 });

    expect(await rejectionOf(client.tap(Number.NaN, 2))).toContain("finite");
    expect(await rejectionOf(client.doubleTap(1, Infinity))).toContain("finite");
    expect(await rejectionOf(client.longPress(1, 2, Number.NaN))).toContain("finite");
    expect(await rejectionOf(client.swipe(0, 0, Infinity, 2, 100))).toContain("finite");
    expect(
      await rejectionOf(
        client.multiTouch([{ id: 1, actions: [{ type: "move", x: Number.NaN, y: 20 }] }]),
      ),
    ).toContain("finite");
    expect(
      await rejectionOf(
        client.multiTouch([{ id: 1, actions: [{ type: "pause", duration: Infinity }] }]),
      ),
    ).toContain("finite");
  });
});
