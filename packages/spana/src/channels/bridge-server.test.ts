import { describe, expect, it } from "bun:test";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { createCompositeDomChannel, createSpanaBridgeChannel } from "./bridge-server.js";
import type { DomChannel } from "./dom-channel.js";
import type { DomChannelKind } from "./dom-channel.js";

function controllableChannel(
  kind: DomChannelKind,
  events: string[],
  initiallyConnected = false,
  onConnect?: () => void,
): DomChannel {
  let connected = initiallyConnected;
  return {
    kind,
    isConnected: () => connected,
    connect: async () => {
      events.push(`${kind}:connect`);
      if (onConnect) onConnect();
      else connected = true;
    },
    disconnect: async () => {
      events.push(`${kind}:disconnect`);
      connected = false;
    },
    evaluate: async <T>() => {
      events.push(`${kind}:evaluate`);
      return uncheckedCast<T>(null);
    },
    query: async () => {
      events.push(`${kind}:query`);
      return [];
    },
    tapDom: async () => {
      events.push(`${kind}:tap`);
      return false;
    },
  };
}

describe("createSpanaBridgeChannel construction", () => {
  it("accepts only loopback hosts and lowercase hex 32-byte tokens", () => {
    expect(() => createSpanaBridgeChannel({ host: "0.0.0.0" })).toThrow(
      "spana-bridge must listen on localhost (127.0.0.1 or ::1)",
    );
    expect(() => createSpanaBridgeChannel({ token: "short" })).toThrow(
      "spana-bridge token must be 32 random bytes encoded as lowercase hex",
    );
    expect(() => createSpanaBridgeChannel({ token: "A".repeat(64) })).toThrow(
      "spana-bridge token must be 32 random bytes encoded as lowercase hex",
    );

    const token = "abcdef0123456789".repeat(4);
    const channel = createSpanaBridgeChannel({ host: "localhost", port: 0, token });
    expect(channel.kind).toBe("bridge");
    expect(channel.token).toBe(token);
    expect(channel.url).toBeNull();
    expect(channel.port).toBeNull();
    expect(channel.clientMetadata).toBeNull();
    expect(channel.isConnected()).toBe(false);
  });
});

describe("createCompositeDomChannel", () => {
  it("connects the first available channel and reports the last connect error", async () => {
    const events: string[] = [];
    const first = controllableChannel("bridge", events, false, () => {
      throw new Error("bridge unavailable");
    });
    const second = controllableChannel("cdp", events);
    const composite = createCompositeDomChannel([first, second]);

    await composite.connect();
    expect(events).toEqual(["bridge:connect", "cdp:connect"]);
    expect(composite.isConnected()).toBe(true);
    expect(composite.kind).toBe("cdp");

    const failingEvents: string[] = [];
    const failing = createCompositeDomChannel([
      controllableChannel("bridge", failingEvents, false, () => {
        throw new Error("first down");
      }),
      controllableChannel("webkit-inspector", failingEvents, false, () => {
        throw new Error("last down");
      }),
    ]);
    expect(await rejectionOf(failing.connect())).toBe("last down");
  });

  it("uses an already connected channel without reconnecting or probing fallbacks", async () => {
    const events: string[] = [];
    const first = controllableChannel("bridge", events, true);
    const second = controllableChannel("cdp", events, true);
    const composite = createCompositeDomChannel([first, second]);

    expect(await composite.evaluate("1 + 1")).toBeNull();
    expect(await composite.query({ testID: "ready" })).toEqual([]);
    expect(await composite.tapDom({ testID: "ready" })).toBe(false);
    expect(events).toEqual(["bridge:evaluate", "bridge:query", "bridge:tap"]);
    expect(composite.kind).toBe("bridge");
  });

  it("filters optional capabilities before choosing the active channel", async () => {
    const events: string[] = [];
    const first = controllableChannel("bridge", events, true);
    const batchEvents: string[] = [];
    const second = {
      ...controllableChannel("cdp", events, true),
      runBatch: async () => {
        batchEvents.push("runBatch");
        return { ok: true, steps: [] };
      },
    };
    const composite = createCompositeDomChannel([first, second]);

    expect(await composite.runBatch?.([{ op: "evaluate", expr: "1" }])).toEqual({
      ok: true,
      steps: [],
    });
    expect(batchEvents).toEqual(["runBatch"]);
    expect(events).toEqual([]);

    const noWait = createCompositeDomChannel([
      controllableChannel("bridge", [], true),
      controllableChannel("cdp", [], true),
    ]);
    expect(
      await rejectionOf(noWait.waitForSelector?.({ testID: "x" }) ?? Promise.resolve([])),
    ).toBe("No DOM channel supporting waitForSelector() is connected");
  });

  it("falls back to evaluate-based reload and exact optional-method errors", async () => {
    const events: string[] = [];
    const basic = controllableChannel("bridge", events, true);
    const composite = createCompositeDomChannel([basic]);

    await composite.reload?.();
    expect(events).toEqual(["bridge:evaluate"]);
    expect(
      await rejectionOf(composite.setStorage?.({ localStorage: { a: "b" } }) ?? Promise.resolve()),
    ).toBe('DOM channel "bridge" does not support setStorage()');
    expect(await rejectionOf(composite.clearStorage?.() ?? Promise.resolve())).toBe(
      'DOM channel "bridge" does not support clearStorage()',
    );
    expect(await composite.fillDom?.({ testID: "x" }, "value")).toBe(false);
    expect(await composite.focusDom?.({ testID: "x" })).toBe(false);
    expect(await composite.scrollIntoView?.({ testID: "x" })).toBeNull();
    expect(await composite.dispatch?.({ testID: "x" }, "click")).toBe(false);
    expect(await composite.getConsoleLogs?.()).toEqual([]);
    expect(await composite.getJSErrors?.()).toEqual([]);
  });

  it("delegates network interception only to supporting channels", async () => {
    const events: string[] = [];
    const unsupported = controllableChannel("bridge", events, true);
    const networkEvents: unknown[] = [];
    const supporting = {
      ...controllableChannel("cdp", events, true),
      mockNetwork: async (matcher: unknown, response: unknown) => {
        networkEvents.push(["mock", matcher, response]);
      },
      blockNetwork: async (matcher: unknown) => {
        networkEvents.push(["block", matcher]);
      },
    };
    const composite = createCompositeDomChannel([unsupported, supporting]);
    const response = { status: 200, body: "ok" };

    await composite.mockNetwork?.(/api\/ok/, response);
    await composite.blockNetwork?.("**/tracking.js");
    expect(networkEvents).toEqual([
      ["mock", /api\/ok/, response],
      ["block", "**/tracking.js"],
    ]);

    const noNetwork = createCompositeDomChannel([unsupported]);
    const message =
      "mockNetwork() requires a WebView with spana-bridge or Android WebView debugging enabled";
    expect(await rejectionOf(noNetwork.mockNetwork?.("x", response) ?? Promise.resolve())).toBe(
      message,
    );
  });

  it("cleans up every channel, tolerates disconnect failure, and detaches all pages", async () => {
    const events: string[] = [];
    const firstBase = controllableChannel("bridge", events, true);
    const first = {
      ...firstBase,
      disconnect: async () => {
        events.push("bridge:disconnect");
        throw new Error("bridge close failed");
      },
      detachPage: () => events.push("bridge:detach"),
      clearNetworkMocks: async () => {
        events.push("bridge:clearNetworkMocks");
      },
    };
    const second = {
      ...controllableChannel("cdp", events, false),
      detachPage: () => events.push("cdp:detach"),
      clearNetworkMocks: async () => {
        events.push("cdp:clearNetworkMocks");
      },
    };
    const composite = createCompositeDomChannel([first, second]);

    await composite.disconnect();
    composite.detachPage?.();
    await composite.clearNetworkMocks?.();
    expect(events).toEqual([
      "bridge:disconnect",
      "cdp:disconnect",
      "bridge:detach",
      "cdp:detach",
      "bridge:clearNetworkMocks",
      "cdp:clearNetworkMocks",
    ]);
  });

  it("listTargets skips failing channels while selectTarget uses the first implementation", async () => {
    const targets = [
      { id: "target-1", url: "https://example.test/", title: "Example", type: "page" },
    ];
    const selected: string[] = [];
    const first = {
      ...controllableChannel("bridge", [], true),
      listTargets: async () => {
        throw new Error("targets failed");
      },
    };
    const second = {
      ...controllableChannel("cdp", [], true),
      listTargets: async () => targets,
      selectTarget: async (targetId: string) => {
        selected.push(targetId);
      },
    };
    const composite = createCompositeDomChannel([first, second]);

    expect(await composite.listTargets?.()).toEqual(targets);
    await composite.selectTarget?.("target-1");
    expect(selected).toEqual(["target-1"]);
    expect(await createCompositeDomChannel([first]).listTargets?.()).toEqual([]);
  });
});
