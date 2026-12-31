import { describe, expect, it } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { isRecord } from "../core/type-guards.js";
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

function connectAuthenticatedClient(
  server: ReturnType<typeof createSpanaBridgeChannel>,
  encodeAuthResponse: (proof: string) => string,
): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const url = server.url;
    if (!url) {
      reject(new Error("bridge server is not listening"));
      return;
    }
    const ws = new WebSocket(url);
    const nonce = randomBytes(32).toString("hex");
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ type: "auth-init", nonce }));
    });
    ws.addEventListener("close", () => reject(new Error("bridge client closed before auth-ready")));
    ws.addEventListener("message", (event) => {
      const message: unknown = JSON.parse(String(event.data));
      if (!isRecord(message)) return;
      if (message["type"] === "auth-challenge" && typeof message["challenge"] === "string") {
        const proof = createHmac("sha256", server.token)
          .update(`spana-bridge:v1:app:${nonce}:${message["challenge"]}`)
          .digest("hex");
        ws.send(encodeAuthResponse(proof));
      }
      if (message["type"] === "auth-ready") resolve(ws);
    });
  });
}

function connectRawWebSocket(
  server: ReturnType<typeof createSpanaBridgeChannel>,
): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const url = server.url;
    if (!url) {
      reject(new Error("bridge server is not listening"));
      return;
    }
    const ws = new WebSocket(url);
    ws.addEventListener("open", () => resolve(ws));
    ws.addEventListener("error", () => reject(new Error("bridge websocket failed")));
  });
}

function closeCode(ws: WebSocket): Promise<number> {
  return new Promise((resolve) => {
    ws.addEventListener("close", (event) => resolve(event.code));
  });
}

describe("SpanaBridgeChannel lifecycle", () => {
  it("shares one listener between concurrent start calls", async () => {
    const server = createSpanaBridgeChannel({ port: 0 });
    const [first, second] = await Promise.all([server.start(), server.start()]);
    try {
      expect(second).toEqual(first);
      expect(server.url).toBe(first.url);
      expect(server.port).toBe(first.port);
    } finally {
      await server.disconnect();
    }
  });

  it("does not leak a listener when disconnect races startup", async () => {
    const server = createSpanaBridgeChannel({ port: 0 });
    const starting = server.start();
    await server.disconnect();
    await starting;
    expect(server.url).toBeNull();
    expect(server.port).toBeNull();
    expect(server.isConnected()).toBe(false);
  });
});

describe("SpanaBridgeChannel hardening", () => {
  it("rejects invalid ports and timing options eagerly", () => {
    for (const options of [
      { port: -1 },
      { port: 65_536 },
      { port: 9222.5 },
      { connectTimeoutMs: Number.NaN },
      { requestTimeoutMs: Number.NaN },
    ]) {
      expect(() => createSpanaBridgeChannel(options)).toThrow(RangeError);
    }
  });

  it("handles cyclic selectors and invalid point coordinates without native scanning", async () => {
    const server = createSpanaBridgeChannel({ port: 0 });
    await server.start();
    const ws = await connectAuthenticatedClient(server, (proof) =>
      JSON.stringify({ type: "auth-response", proof, meta: {} }),
    );
    const methods: string[] = [];
    ws.addEventListener("message", (event) => {
      const message: unknown = JSON.parse(String(event.data));
      if (!isRecord(message) || typeof message["id"] !== "number") return;
      if (typeof message["method"] === "string") methods.push(message["method"]);
      ws.send(JSON.stringify({ id: message["id"], result: [] }));
    });

    try {
      const cyclic: Record<string, unknown> = { text: "ready" };
      cyclic["within"] = cyclic;
      cyclic["siblings"] = Array.from({ length: 200_000 }, () => null);
      expect(await rejectionOf(server.query(uncheckedCast(cyclic)))).toContain(
        "cyclic selector composition",
      );
      expect(await rejectionOf(server.query({ point: { x: Number.NaN, y: 0 } }))).toContain(
        "finite",
      );
      expect(
        await rejectionOf(server.query({ point: { x: 0, y: Number.POSITIVE_INFINITY } })),
      ).toContain("finite");
      expect(methods).toEqual([]);
    } finally {
      ws.close();
      await server.disconnect();
    }
  });

  it("routes only the exact native selector subset to bridge methods", async () => {
    const server = createSpanaBridgeChannel({ port: 0 });
    await server.start();
    const ws = await connectAuthenticatedClient(server, (proof) =>
      JSON.stringify({ type: "auth-response", proof, meta: {} }),
    );
    const calls: Array<{ method: string; script: unknown; selector: unknown }> = [];
    ws.addEventListener("message", (event) => {
      const message: unknown = JSON.parse(String(event.data));
      if (!isRecord(message) || typeof message["id"] !== "number") return;
      const params = isRecord(message["params"]) ? message["params"] : {};
      calls.push({
        method: String(message["method"]),
        script: params["script"],
        selector: params["selector"],
      });
      ws.send(JSON.stringify({ id: message["id"], result: [] }));
    });

    try {
      for (const selector of [
        "ready",
        { testID: "ready" },
        { text: "ready" },
        { accessibilityLabel: "ready" },
        { role: "button" },
        { role: "button", name: "Ready" },
        { point: { x: 1, y: 2 } },
      ]) {
        expect(await server.query(uncheckedCast(selector))).toEqual([]);
      }
      expect(calls.map((call) => call.method)).toEqual(Array.from({ length: 7 }, () => "query"));
      expect(calls[0]?.selector).toBe("ready");
      expect(calls[1]?.selector).toEqual({ testID: "ready" });
      expect(calls[6]?.selector).toEqual({ point: { x: 1, y: 2 } });

      calls.length = 0;
      for (const selector of [
        { css: "button" },
        { testID: "ready", exact: true },
        { text: /ready/ },
        { role: "button", name: /Ready/ },
      ]) {
        expect(await server.query(uncheckedCast(selector))).toEqual([]);
      }
      expect(calls.map((call) => call.method)).toEqual(Array.from({ length: 4 }, () => "evaluate"));
      expect(calls.every((call) => typeof call.script === "string")).toBe(true);
    } finally {
      ws.close();
      await server.disconnect();
    }
  });

  it("cleans pending calls when a websocket write throws and normalizes malformed match results", async () => {
    const server = createSpanaBridgeChannel({ port: 0 });
    await server.start();
    const ws = await connectAuthenticatedClient(server, (proof) =>
      JSON.stringify({ type: "auth-response", proof, meta: {} }),
    );
    ws.addEventListener("message", (event) => {
      const message: unknown = JSON.parse(String(event.data));
      if (!isRecord(message) || typeof message["id"] !== "number") return;
      ws.send(JSON.stringify({ id: message["id"], result: [] }));
    });

    try {
      expect(
        await server.waitForMatch({ testID: "ready" }, { kind: "text", expected: "ready" }),
      ).toEqual({
        matched: false,
      });

      const conn = await server.waitForClient();
      const internals = uncheckedCast<{ pending: Map<number, unknown> }>(server);
      uncheckedCast<{ send(text: string): void }>(conn).send = () => {
        throw new Error("socket exploded");
      };
      expect(await rejectionOf(server.query("ready"))).toBe("socket exploded");
      expect(internals.pending.size).toBe(0);
    } finally {
      ws.close();
      await server.disconnect();
    }
  });

  it("closes malformed or incorrect authentication handshakes with a policy violation", async () => {
    const server = createSpanaBridgeChannel({ port: 0 });
    await server.start();

    const badNonce = await connectRawWebSocket(server);
    const badNonceClosed = closeCode(badNonce);
    badNonce.send(JSON.stringify({ type: "auth-init", nonce: "not-hex" }));
    expect(await badNonceClosed).toBe(1008);

    const wrongProof = await connectRawWebSocket(server);
    const wrongProofClosed = closeCode(wrongProof);
    const nonce = randomBytes(32).toString("hex");
    wrongProof.addEventListener("message", (event) => {
      const message: unknown = JSON.parse(String(event.data));
      if (isRecord(message) && message["type"] === "auth-challenge") {
        wrongProof.send(JSON.stringify({ type: "auth-response", proof: "00".repeat(32) }));
      }
    });
    wrongProof.send(JSON.stringify({ type: "auth-init", nonce }));
    expect(await wrongProofClosed).toBe(1008);
    expect(server.isConnected()).toBe(false);

    await server.disconnect();
  });

  it("times out brand-new-client waiters and formats bridge error payloads exactly", async () => {
    const server = createSpanaBridgeChannel({ port: 0, requestTimeoutMs: 20 });
    expect(await rejectionOf(server.waitForNextClient(1))).toContain(
      "Timed out after 1ms waiting for spana-bridge client on 127.0.0.1:0",
    );
    expect(await rejectionOf(server.waitForNextClient(Number.NaN))).toContain(
      "finite non-negative number",
    );

    await server.start();
    const ws = await connectAuthenticatedClient(server, (proof) =>
      JSON.stringify({ type: "auth-response", proof, meta: {} }),
    );
    ws.addEventListener("message", (event) => {
      const message: unknown = JSON.parse(String(event.data));
      if (!isRecord(message) || typeof message["id"] !== "number") return;
      const errors: unknown[] = ["plain failure", { message: "object failure" }, true, {}];
      const error = errors[message["id"] - 1];
      ws.send(JSON.stringify({ id: message["id"], error }));
    });

    try {
      expect(await rejectionOf(server.call("probe"))).toBe("spana-bridge error: plain failure");
      expect(await rejectionOf(server.call("probe"))).toBe("spana-bridge error: object failure");
      expect(await rejectionOf(server.call("probe"))).toBe("spana-bridge error: true");
      expect(await rejectionOf(server.call("probe"))).toBe("spana-bridge error: {}");
    } finally {
      ws.close();
      await server.disconnect();
    }
  });

  it("keeps deep and hostile JSON metadata as data without recursive copying", async () => {
    const server = createSpanaBridgeChannel({ port: 0 });
    await server.start();
    const depth = 50_000;
    const deepMeta = `${'{"next":'.repeat(depth)}{}${"}".repeat(depth)}`;
    const ws = await connectAuthenticatedClient(
      server,
      (proof) =>
        `{"type":"auth-response","proof":"${proof}","meta":{"shell":"capacitor","deep":${deepMeta},"__proto__":{"polluted":true}}}`,
    );

    try {
      const metadata = server.clientMetadata;
      expect(metadata?.["shell"]).toBe("capacitor");
      expect(Object.getOwnPropertyDescriptor(metadata ?? {}, "__proto__")?.value).toEqual({
        polluted: true,
      });
      let current: unknown = metadata?.["deep"];
      let observedDepth = 0;
      while (isRecord(current) && isRecord(current["next"])) {
        observedDepth += 1;
        current = current["next"];
      }
      expect(observedDepth).toBe(depth);
    } finally {
      ws.close();
      await server.disconnect();
    }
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
