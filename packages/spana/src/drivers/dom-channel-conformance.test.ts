import { describe, expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import { createSpanaBridgeChannel, type SpanaBridgeChannel } from "../channels/bridge-server.js";
import {
  BidiDomChannel,
  WebDriverBidiClient,
  type BidiWebSocketLike,
} from "../channels/bidi-client.js";
import {
  createCdpDomChannel,
  type CdpDomChannel,
  type MinimalWebSocket,
} from "../channels/cdp-client.js";
import type { DomChannel } from "../channels/dom-channel.js";
import { byCss } from "../schemas/selector.js";
import { classifyError } from "../report/classify-error.js";
import { rejectionOf } from "../testing/rejection-of.js";
import {
  registerDomChannelConformanceTests,
  type DomChannelConformanceAdapter,
} from "./dom-channel-conformance.testkit.js";

type CdpListener = Parameters<MinimalWebSocket["addEventListener"]>[1];

const CdpCommandSchema = z.object({
  id: z.number(),
  method: z.string(),
  params: z.object({ expression: z.string().optional() }).optional(),
});

type ControllableConformanceAdapter = DomChannelConformanceAdapter & {
  readonly dropNextResponse: () => void;
  readonly errorNextResponse: (message: string) => void;
};

type ConformanceAdapterOptions<Channel extends DomChannel> = {
  readonly channel: Channel;
  readonly results: unknown[];
  readonly evaluations: string[];
  readonly outbound: string[];
  readonly close: () => Promise<void>;
};

function conformanceAdapter<Channel extends DomChannel>(
  options: ConformanceAdapterOptions<Channel>,
): DomChannelConformanceAdapter {
  return {
    channel: options.channel,
    queueResult(value) {
      options.results.push(value);
    },
    evaluations: () => options.evaluations,
    outboundText: () => options.outbound.join("\n"),
    close: options.close,
  };
}

function createCdpConformanceSocket(
  results: unknown[],
  evaluations: string[],
  outbound: string[],
  shouldDrop: () => boolean,
  takeError: () => string | undefined,
): MinimalWebSocket {
  const listeners = new Map<string, CdpListener[]>();
  const emit = (type: string, event: { data?: string } = {}) => {
    for (const listener of listeners.get(type) ?? []) listener(event);
  };
  return {
    readyState: 1,
    addEventListener(type, listener) {
      const existing = listeners.get(type) ?? [];
      existing.push(listener);
      listeners.set(type, existing);
    },
    removeEventListener(type, listener) {
      listeners.set(
        type,
        (listeners.get(type) ?? []).filter((candidate) => candidate !== listener),
      );
    },
    send(data: string) {
      outbound.push(data);
      const command = CdpCommandSchema.parse(JSON.parse(data));
      let result: object = {};
      if (command.method === "Runtime.evaluate") {
        const expression = command.params?.expression ?? "";
        evaluations.push(expression);
        result = { result: { value: results.shift() } };
      }
      const error = takeError();
      if (error !== undefined) {
        queueMicrotask(() =>
          emit("message", { data: JSON.stringify({ id: command.id, error: { message: error } }) }),
        );
      } else if (!shouldDrop()) {
        queueMicrotask(() => emit("message", { data: JSON.stringify({ id: command.id, result }) }));
      }
    },
    close() {
      emit("close");
    },
  };
}

async function createCdpAdapter(): Promise<ControllableConformanceAdapter> {
  const results: unknown[] = [];
  const evaluations: string[] = [];
  const outbound: string[] = [];
  let dropNext = false;
  let errorNext: string | undefined;
  const socket = createCdpConformanceSocket(
    results,
    evaluations,
    outbound,
    () => {
      const drop = dropNext;
      dropNext = false;
      return drop;
    },
    () => {
      const error = errorNext;
      errorNext = undefined;
      return error;
    },
  );
  const channel: CdpDomChannel = createCdpDomChannel({
    endpointUrl: "http://127.0.0.1:9222",
    webSocketUrl: "ws://127.0.0.1:9222/page/conformance",
    timeoutMs: 500,
    createWebSocket: () => socket,
  });
  await channel.connect();
  const adapter = conformanceAdapter({
    channel,
    results,
    evaluations,
    outbound,
    close: () => channel.disconnect(),
  });
  return {
    ...adapter,
    dropNextResponse: () => {
      dropNext = true;
    },
    errorNextResponse: (message) => {
      errorNext = message;
    },
  };
}

type BidiListener = (event: { data?: unknown; message?: unknown }) => void;

function createBidiConformanceSocket(
  results: unknown[],
  evaluations: string[],
  outbound: string[],
  shouldDrop: () => boolean,
  takeError: () => string | undefined,
): BidiWebSocketLike {
  const listeners = new Map<string, BidiListener[]>();
  const emit = (type: string, event: { data?: unknown; message?: unknown } = {}) => {
    for (const listener of listeners.get(type) ?? []) listener(event);
  };
  return {
    readyState: 1,
    addEventListener(type, listener) {
      const existing = listeners.get(type) ?? [];
      existing.push(listener);
      listeners.set(type, existing);
    },
    send(data: string) {
      outbound.push(data);
      const command: unknown = JSON.parse(data);
      const parsed = z
        .object({
          id: z.number(),
          method: z.string(),
          params: z.object({ expression: z.string().optional() }).optional(),
        })
        .parse(command);
      let result: unknown = {};
      if (parsed.method === "script.evaluate") {
        const expression = parsed.params?.expression ?? "";
        evaluations.push(expression);
        const isCrossOriginFrameProbe =
          expression.includes("iframeIndex") && expression.includes("sameOrigin");
        const value = isCrossOriginFrameProbe ? null : results.shift();
        result = { type: "success", result: bidiRemoteValue(value) };
      } else if (parsed.method === "browsingContext.getTree") {
        result = { contexts: [] };
      }
      const error = takeError();
      if (error !== undefined) {
        queueMicrotask(() =>
          emit("message", {
            data: JSON.stringify({
              id: parsed.id,
              type: "error",
              error: "unknown error",
              message: error,
            }),
          }),
        );
      } else if (!shouldDrop()) {
        queueMicrotask(() =>
          emit("message", {
            data: JSON.stringify({ id: parsed.id, type: "success", result }),
          }),
        );
      }
    },
    close() {
      emit("close");
    },
  };
}

function bidiRemoteValue(value: unknown): unknown {
  if (value === undefined) return { type: "undefined" };
  if (value === null) return { type: "null" };
  if (typeof value === "string") return { type: "string", value };
  if (typeof value === "number") return { type: "number", value };
  if (typeof value === "boolean") return { type: "boolean", value };
  if (Array.isArray(value)) {
    return { type: "array", value: value.map((item) => bidiRemoteValue(item)) };
  }
  if (typeof value === "object") {
    return {
      type: "object",
      value: Object.entries(value).map(([key, item]) => [key, bidiRemoteValue(item)]),
    };
  }
  return { type: "undefined" };
}

async function createBidiAdapter(): Promise<ControllableConformanceAdapter> {
  const results: unknown[] = [];
  const evaluations: string[] = [];
  const outbound: string[] = [];
  let dropNext = false;
  let errorNext: string | undefined;
  const socket = createBidiConformanceSocket(
    results,
    evaluations,
    outbound,
    () => {
      const drop = dropNext;
      dropNext = false;
      return drop;
    },
    () => {
      const error = errorNext;
      errorNext = undefined;
      return error;
    },
  );
  const client = new WebDriverBidiClient({
    webSocketUrl: "ws://127.0.0.1:9222/session/conformance",
    contextId: "context-1",
    commandTimeoutMs: 500,
    createWebSocket: () => socket,
  });
  const channel = new BidiDomChannel({
    webSocketUrl: "ws://127.0.0.1:9222/session/conformance",
    client,
  });
  await channel.connect();
  const adapter = conformanceAdapter({
    channel,
    results,
    evaluations,
    outbound,
    close: () => channel.disconnect(),
  });
  return {
    ...adapter,
    dropNextResponse: () => {
      dropNext = true;
    },
    errorNextResponse: (message) => {
      errorNext = message;
    },
  };
}

interface BridgeConformanceState {
  readonly server: SpanaBridgeChannel;
  readonly socket: WebSocket;
  readonly results: unknown[];
  readonly evaluations: string[];
  readonly outbound: string[];
  readonly dropNextResponse: () => void;
  readonly errorNextResponse: (message: string) => void;
}

async function createBridgeConformanceState(): Promise<BridgeConformanceState> {
  const server = createSpanaBridgeChannel({
    host: "127.0.0.1",
    port: 0,
    connectTimeoutMs: 1000,
    requestTimeoutMs: 500,
  });
  const started = await server.start();
  const socket = new WebSocket(started.url);
  const results: unknown[] = [];
  const evaluations: string[] = [];
  const outbound: string[] = [];
  let dropNext = false;
  let errorNext: string | undefined;
  const nonce = randomBytes(32).toString("hex");

  socket.addEventListener("open", () => {
    socket.send(JSON.stringify({ type: "auth-init", nonce }));
  });
  socket.addEventListener("message", (event) => {
    const rawText = String(event.data);
    outbound.push(rawText);
    const raw: unknown = JSON.parse(rawText);
    const auth = z
      .object({
        type: z.enum(["auth-challenge", "auth-ready"]),
        challenge: z.string().optional(),
      })
      .safeParse(raw);
    if (auth.success) {
      if (auth.data.type === "auth-challenge") {
        const proof = createHmac("sha256", server.token)
          .update(`spana-bridge:v1:app:${nonce}:${auth.data.challenge}`)
          .digest("hex");
        socket.send(JSON.stringify({ type: "auth-response", proof, meta: { shell: "test" } }));
      }
      return;
    }

    const request = z
      .object({
        id: z.number(),
        method: z.string(),
        params: z.record(z.string(), z.unknown()).optional(),
      })
      .parse(raw);
    if (request.method === "evaluate" && typeof request.params?.["script"] === "string") {
      evaluations.push(request.params["script"]);
    }
    if (dropNext) {
      dropNext = false;
      return;
    }
    if (errorNext !== undefined) {
      const error = errorNext;
      errorNext = undefined;
      socket.send(JSON.stringify({ id: request.id, error }));
      return;
    }
    const result = results.length > 0 ? results.shift() : null;
    socket.send(JSON.stringify({ id: request.id, result }));
  });

  await server.waitForClient(1000);
  return {
    server,
    socket,
    results,
    evaluations,
    outbound,
    dropNextResponse: () => {
      dropNext = true;
    },
    errorNextResponse: (message) => {
      errorNext = message;
    },
  };
}

async function createBridgeAdapter(): Promise<ControllableConformanceAdapter> {
  const state = await createBridgeConformanceState();
  const adapter = conformanceAdapter({
    channel: state.server,
    results: state.results,
    evaluations: state.evaluations,
    outbound: state.outbound,
    close: async () => {
      state.socket.close();
      await state.server.disconnect();
    },
  });
  return {
    ...adapter,
    dropNextResponse: state.dropNextResponse,
    errorNextResponse: state.errorNextResponse,
  };
}

describe("mocked DOM channel protocol conformance", () => {
  describe("Direct CDP", () => {
    registerDomChannelConformanceTests((name, fn) => test(name, fn), createCdpAdapter);
  });

  describe("WebDriver BiDi", () => {
    registerDomChannelConformanceTests((name, fn) => test(name, fn), createBidiAdapter);
  });

  describe("spana-bridge", () => {
    registerDomChannelConformanceTests((name, fn) => test(name, fn), createBridgeAdapter);
  });
});

describe("mocked DOM channel transport timeout conformance", () => {
  const adapters: ReadonlyArray<readonly [string, () => Promise<ControllableConformanceAdapter>]> =
    [
      ["Direct CDP", createCdpAdapter],
      ["WebDriver BiDi", createBidiAdapter],
      ["spana-bridge", createBridgeAdapter],
    ];

  for (const [name, makeAdapter] of adapters) {
    test(`${name} command timeouts classify as timeouts`, async () => {
      const adapter = await makeAdapter();
      try {
        adapter.dropNextResponse();
        const message = await rejectionOf(adapter.channel.query(byCss("button")));
        expect(message).toMatch(/timed out/i);
        expect(classifyError(new Error(message)).category).toBe("timeout");
      } finally {
        await adapter.close();
      }
    });

    test(`${name} protocol errors preserve their message and classification`, async () => {
      const adapter = await makeAdapter();
      try {
        adapter.errorNextResponse("synthetic protocol failure");
        const message = await rejectionOf(adapter.channel.query(byCss("button")));
        expect(message).toContain("synthetic protocol failure");
        expect(classifyError(new Error(message)).category).toBe("unknown");
      } finally {
        await adapter.close();
      }
    });

    test(`${name} disconnects reject pending commands as device disconnections`, async () => {
      const adapter = await makeAdapter();
      adapter.dropNextResponse();
      const pending = adapter.channel.query(byCss("button"));
      await new Promise<void>((resolve) => queueMicrotask(resolve));
      const outcome = rejectionOf(pending);
      await adapter.close();
      const message = await outcome;
      expect(message).toMatch(/disconnect|stopped/i);
      expect(classifyError(new Error(message)).category).toBe("device-disconnected");
    });
  }
});
