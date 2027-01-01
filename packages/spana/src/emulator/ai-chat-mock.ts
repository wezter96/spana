import { ifDefined } from "../core/compact.js";
import type { BrowserRouteHandler } from "../drivers/raw-driver.js";
import { isRecord } from "../core/type-guards.js";

export type AiChatWireFormat = "openai" | "anthropic" | "vercel-ai" | "raw-sse" | "ndjson";

export interface AiChatToolCall {
  id?: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface AiChatCitation {
  id: string;
  title: string;
  url?: string;
  snippet?: string;
}

export interface AiChatRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  /** Extracted plain text of the last user message (or full prompt string) for matching. */
  prompt: string;
}

export interface AiChatTurnSpec {
  /** Match against extracted prompt text (string substring, RegExp, or custom predicate). */
  match?: string | RegExp | ((req: AiChatRequest) => boolean);
  /** Full assistant text response (chunked according to `chunkSize`). */
  content?: string;
  /** Explicit ordered chunks to stream instead of splitting `content`. */
  chunks?: string[];
  /** Character count per streamed chunk when splitting `content` (default: 24). */
  chunkSize?: number;
  /** Optional delay in ms between streamed chunks (default: 0 for maximum test speed). */
  chunkDelayMs?: number;
  /** Tool calls emitted before/alongside completion. */
  toolCalls?: AiChatToolCall[];
  /** Citations/sources emitted as annotations or metadata events. */
  citations?: AiChatCitation[];
  /** HTTP error status (e.g. 429, 500) to return before streaming starts. */
  status?: number;
  /** Error message returned for HTTP errors or mid-stream error injection. */
  error?: string;
  /** Inject a stream error after emitting N chunks (0-based). */
  failAfterChunk?: number;
  /** Model label echoed in OpenAI/Anthropic envelopes. */
  model?: string;
}

export interface AiChatEmulatorOptions {
  /** Wire format for SSE/NDJSON output (default: `"openai"`). */
  format?: AiChatWireFormat;
  /** Ordered turn matchers evaluated first-match-wins. */
  turns: AiChatTurnSpec[];
  /** Fallback turn when no rule matches. */
  fallback?: AiChatTurnSpec;
}

export interface AiChatHistoryEntry {
  timestampMs: number;
  request: AiChatRequest;
  turnMatched: boolean;
  status: number;
}

export interface AiChatEmulator {
  readonly format: AiChatWireFormat;
  /** Resolve the matching turn and build a standard Web `Response` (with real `ReadableStream` SSE). */
  handleRequest(req: {
    method: string;
    url: string;
    headers: Record<string, string>;
    bodyText?: string;
  }): Response;
  /** Direct `BrowserRouteHandler` for `app.route("**\/api/chat", mock.toRouteHandler())`. */
  toRouteHandler(): BrowserRouteHandler;
  /** Recorded requests sent to this mock. */
  history(): readonly AiChatHistoryEntry[];
  /** Clear recorded request history. */
  reset(): void;
}

function snapshotAiChatRequest(req: AiChatRequest): AiChatRequest {
  return {
    ...req,
    headers: Object.fromEntries(Object.entries(req.headers)),
    body: typeof req.body === "object" && req.body !== null ? structuredClone(req.body) : req.body,
  };
}

function snapshotAiChatHistoryEntry(entry: AiChatHistoryEntry): AiChatHistoryEntry {
  return { ...entry, request: snapshotAiChatRequest(entry.request) };
}

function extractPromptFromBody(body: unknown): string {
  if (typeof body === "string") return body;
  if (!isRecord(body)) return "";
  if (typeof body["prompt"] === "string") return body["prompt"];
  if (typeof body["input"] === "string") return body["input"];
  const msgs = body["messages"];
  if (Array.isArray(msgs)) {
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (!isRecord(m)) continue;
      if (m["role"] !== "user") continue;
      if (typeof m["content"] === "string") return m["content"];
      if (Array.isArray(m["content"])) {
        const text = m["content"]
          .filter((p) => isRecord(p) && typeof p["text"] === "string")
          .map((p) => (isRecord(p) && typeof p["text"] === "string" ? p["text"] : ""))
          .join("");
        if (text) return text;
      }
    }
  }
  return "";
}

function splitContentChunks(content: string, chunkSize: number): string[] {
  if (!content) return [];
  const size = Number.isFinite(chunkSize) ? Math.max(1, Math.floor(chunkSize)) : content.length;
  const out: string[] = [];
  for (let i = 0; i < content.length;) {
    let end = Math.min(content.length, i + size);
    if (
      end < content.length &&
      content.charCodeAt(end - 1) >= 0xd800 &&
      content.charCodeAt(end - 1) <= 0xdbff &&
      content.charCodeAt(end) >= 0xdc00 &&
      content.charCodeAt(end) <= 0xdfff
    ) {
      end += 1;
    }
    out.push(content.slice(i, end));
    i = end;
  }
  return out;
}

function matchesTurn(turn: AiChatTurnSpec, req: AiChatRequest): boolean {
  const m = turn.match;
  if (m === undefined) return true;
  if (typeof m === "function") return m(req);
  if (typeof m === "string") return req.prompt.includes(m);
  return new RegExp(m.source, m.flags).test(req.prompt);
}

function encodeOpenAiFrames(turn: AiChatTurnSpec, chunks: string[], id: string): string[] {
  const model = turn.model ?? "spana-mock-gpt";
  const created = Math.floor(Date.now() / 1000);
  const frames: string[] = [];
  for (let i = 0; i < chunks.length; i++) {
    const delta = chunks[i] ?? "";
    frames.push(
      `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [
          {
            index: 0,
            delta: i === 0 ? { role: "assistant", content: delta } : { content: delta },
            finish_reason: null,
          },
        ],
        ...(i === 0 && turn.citations?.length ? { citations: turn.citations } : {}),
      })}\n\n`,
    );
    if (turn.failAfterChunk !== undefined && i === turn.failAfterChunk) {
      frames.push(
        `data: ${JSON.stringify({ error: { message: turn.error ?? "Mock stream error" } })}\n\n`,
      );
      return frames;
    }
  }
  if (turn.toolCalls?.length) {
    for (let i = 0; i < turn.toolCalls.length; i++) {
      const tc = turn.toolCalls[i];
      if (!tc) continue;
      frames.push(
        `data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: i,
                    id: tc.id ?? `call_${i}`,
                    type: "function",
                    function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      );
    }
  }
  frames.push(
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: turn.toolCalls?.length ? "tool_calls" : "stop",
        },
      ],
    })}\n\n`,
  );
  frames.push("data: [DONE]\n\n");
  return frames;
}

function encodeAnthropicFrames(turn: AiChatTurnSpec, chunks: string[], id: string): string[] {
  const model = turn.model ?? "spana-mock-claude";
  const frames: string[] = [
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: { id, type: "message", role: "assistant", model, content: [] },
    })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: {
        type: "text",
        text: "",
        ...(turn.citations?.length ? { citations: turn.citations } : {}),
      },
    })}\n\n`,
  ];
  for (let i = 0; i < chunks.length; i++) {
    const text = chunks[i] ?? "";
    frames.push(
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text },
      })}\n\n`,
    );
    if (turn.failAfterChunk !== undefined && i === turn.failAfterChunk) {
      frames.push(
        `event: error\ndata: ${JSON.stringify({
          type: "error",
          error: { type: "api_error", message: turn.error ?? "Mock stream error" },
        })}\n\n`,
      );
      return frames;
    }
  }
  frames.push(
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
  );
  if (turn.toolCalls?.length) {
    for (let i = 0; i < turn.toolCalls.length; i++) {
      const tc = turn.toolCalls[i];
      if (!tc) continue;
      frames.push(
        `event: content_block_start\ndata: ${JSON.stringify({
          type: "content_block_start",
          index: i + 1,
          content_block: {
            type: "tool_use",
            id: tc.id ?? `toolu_${i}`,
            name: tc.name,
            input: {},
          },
        })}\n\n`,
      );
      frames.push(
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: "content_block_delta",
          index: i + 1,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(tc.arguments) },
        })}\n\n`,
      );
      frames.push(
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: i + 1 })}\n\n`,
      );
    }
  }
  frames.push(
    `event: message_delta\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: turn.toolCalls?.length ? "tool_use" : "end_turn" },
    })}\n\n`,
  );
  frames.push(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
  return frames;
}

function encodeVercelAiFrames(turn: AiChatTurnSpec, chunks: string[]): string[] {
  const frames: string[] = [];
  for (let i = 0; i < chunks.length; i++) {
    frames.push(`0:${JSON.stringify(chunks[i] ?? "")}\n`);
    if (turn.failAfterChunk !== undefined && i === turn.failAfterChunk) {
      frames.push(`3:${JSON.stringify(turn.error ?? "Mock stream error")}\n`);
      return frames;
    }
  }
  if (turn.citations?.length) {
    frames.push(`8:${JSON.stringify(turn.citations.map((c) => ({ type: "citation", ...c })))}\n`);
  }
  if (turn.toolCalls?.length) {
    for (let i = 0; i < turn.toolCalls.length; i++) {
      const tc = turn.toolCalls[i];
      if (!tc) continue;
      frames.push(
        `9:${JSON.stringify({ toolCallId: tc.id ?? `call_${i}`, toolName: tc.name, args: tc.arguments })}\n`,
      );
    }
  }
  frames.push(
    `d:${JSON.stringify({ finishReason: turn.toolCalls?.length ? "tool-calls" : "stop" })}\n`,
  );
  return frames;
}

function encodeRawSseFrames(turn: AiChatTurnSpec, chunks: string[]): string[] {
  const frames: string[] = [];
  for (let i = 0; i < chunks.length; i++) {
    frames.push(`data: ${JSON.stringify({ type: "chunk", text: chunks[i] ?? "" })}\n\n`);
    if (turn.failAfterChunk !== undefined && i === turn.failAfterChunk) {
      frames.push(
        `event: error\ndata: ${JSON.stringify({ message: turn.error ?? "Mock stream error" })}\n\n`,
      );
      return frames;
    }
  }
  if (turn.toolCalls?.length) {
    frames.push(`event: tool_calls\ndata: ${JSON.stringify(turn.toolCalls)}\n\n`);
  }
  if (turn.citations?.length) {
    frames.push(`event: citations\ndata: ${JSON.stringify(turn.citations)}\n\n`);
  }
  frames.push("data: [DONE]\n\n");
  return frames;
}

function encodeNdjsonFrames(turn: AiChatTurnSpec, chunks: string[]): string[] {
  const frames: string[] = [];
  for (let i = 0; i < chunks.length; i++) {
    frames.push(`${JSON.stringify({ type: "delta", text: chunks[i] ?? "" })}\n`);
    if (turn.failAfterChunk !== undefined && i === turn.failAfterChunk) {
      frames.push(
        `${JSON.stringify({ type: "error", message: turn.error ?? "Mock stream error" })}\n`,
      );
      return frames;
    }
  }
  if (turn.toolCalls?.length) {
    frames.push(`${JSON.stringify({ type: "tool_calls", toolCalls: turn.toolCalls })}\n`);
  }
  if (turn.citations?.length) {
    frames.push(`${JSON.stringify({ type: "citations", citations: turn.citations })}\n`);
  }
  frames.push(`${JSON.stringify({ type: "done" })}\n`);
  return frames;
}

function chunksForTurn(turn: AiChatTurnSpec): string[] {
  return turn.chunks ?? splitContentChunks(turn.content ?? "", turn.chunkSize ?? 24);
}

function buildStreamFrames(format: AiChatWireFormat, turn: AiChatTurnSpec, seq: number): string[] {
  const chunks = chunksForTurn(turn);
  const id = `msg_spana_${seq}`;
  switch (format) {
    case "openai":
      return encodeOpenAiFrames(turn, chunks, id);
    case "anthropic":
      return encodeAnthropicFrames(turn, chunks, id);
    case "vercel-ai":
      return encodeVercelAiFrames(turn, chunks);
    case "ndjson":
      return encodeNdjsonFrames(turn, chunks);
    case "raw-sse":
    default:
      return encodeRawSseFrames(turn, chunks);
  }
}

function contentTypeForFormat(format: AiChatWireFormat): string {
  if (format === "ndjson") return "application/x-ndjson; charset=utf-8";
  if (format === "vercel-ai") return "text/plain; charset=utf-8";
  return "text/event-stream; charset=utf-8";
}

function createChunkedResponse(
  frames: string[],
  contentType: string,
  delayMs: number,
  extraHeaders: Record<string, string>,
): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      if (delayMs <= 0) {
        for (const frame of frames) {
          controller.enqueue(encoder.encode(frame));
        }
        controller.close();
        return;
      }
      // Sequential pacing is intentional for chunk-delay stream tests.
      await frames.reduce<Promise<void>>(
        (chain, frame, idx) =>
          chain.then(async () => {
            if (idx > 0) await new Promise((r) => setTimeout(r, delayMs));
            controller.enqueue(encoder.encode(frame));
          }),
        Promise.resolve(),
      );
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": contentType,
      "cache-control": "no-cache",
      connection: "keep-alive",
      ...extraHeaders,
    },
  });
}

function validateTurnTiming(turn: AiChatTurnSpec): void {
  if (
    turn.status !== undefined &&
    (!Number.isInteger(turn.status) || turn.status < 400 || turn.status > 599)
  ) {
    throw new Error("AI chat error status must be an integer between 400 and 599");
  }
  if (
    turn.failAfterChunk !== undefined &&
    (!Number.isInteger(turn.failAfterChunk) || turn.failAfterChunk < 0)
  ) {
    throw new Error("failAfterChunk must be a non-negative integer");
  }
  if (turn.failAfterChunk !== undefined && turn.failAfterChunk >= chunksForTurn(turn).length) {
    throw new Error("failAfterChunk must reference an emitted chunk");
  }
  if (
    turn.chunkDelayMs !== undefined &&
    (!Number.isFinite(turn.chunkDelayMs) || turn.chunkDelayMs < 0)
  ) {
    throw new Error("chunkDelayMs must be a finite non-negative number");
  }
}

/**
 * Deterministic AI chat & SSE streaming mock supporting OpenAI, Anthropic, Vercel AI SDK,
 * raw SSE, and NDJSON formats — with tool calls, citations, chunk pacing, and error injection.
 */
export function createAiChatEmulator(options: AiChatEmulatorOptions): AiChatEmulator {
  const format: AiChatWireFormat = options.format ?? "openai";
  const validFormats: readonly string[] = ["openai", "anthropic", "vercel-ai", "raw-sse", "ndjson"];
  if (!validFormats.includes(format)) {
    throw new Error(`unsupported AI chat wire format ${JSON.stringify(format)}`);
  }
  const recorded: AiChatHistoryEntry[] = [];
  let seq = 0;

  const parseBody = (raw: string | undefined): unknown => {
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  };

  const resolveTurn = (req: AiChatRequest): { turn: AiChatTurnSpec; matched: boolean } => {
    for (const candidate of options.turns) {
      if (matchesTurn(candidate, req)) {
        return { turn: candidate, matched: true };
      }
    }
    if (options.fallback) return { turn: options.fallback, matched: false };
    return { turn: { content: "" }, matched: false };
  };

  const handleRequest: AiChatEmulator["handleRequest"] = (rawReq) => {
    const body = parseBody(rawReq.bodyText);
    const req: AiChatRequest = {
      method: rawReq.method,
      url: rawReq.url,
      headers: rawReq.headers,
      body,
      prompt: extractPromptFromBody(body),
    };
    const requestSnapshot = snapshotAiChatRequest(req);
    const { turn, matched } = resolveTurn(req);
    validateTurnTiming(turn);
    const status = turn.status ?? 200;
    recorded.push({
      timestampMs: Date.now(),
      request: requestSnapshot,
      turnMatched: matched,
      status,
    });

    if (status >= 400) {
      return new Response(JSON.stringify({ error: { message: turn.error ?? "Mock AI error" } }), {
        status,
        headers: {
          "content-type": "application/json",
          "access-control-allow-origin": "*",
        },
      });
    }

    const frames = buildStreamFrames(format, turn, ++seq);
    return createChunkedResponse(frames, contentTypeForFormat(format), turn.chunkDelayMs ?? 0, {
      "access-control-allow-origin": "*",
      ...(format === "vercel-ai" ? { "x-vercel-ai-data-stream": "v1" } : {}),
    });
  };

  return {
    format,
    handleRequest,
    toRouteHandler(): BrowserRouteHandler {
      return async (route) => {
        const req = route.request();
        const res = handleRequest({
          method: req.method,
          url: req.url,
          headers: req.headers,
          ...ifDefined(req.postData() ?? undefined, (value) => ({ bodyText: value })),
        });
        const body = await res.text();
        const headers: Record<string, string> = {};
        res.headers.forEach((value, key) => {
          headers[key] = value;
        });
        await route.fulfill({ status: res.status, headers, body });
      };
    },
    history: () => recorded.map(snapshotAiChatHistoryEntry),
    reset: () => {
      recorded.length = 0;
    },
  };
}
