import { describe, expect, test } from "bun:test";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { createAiChatEmulator, type AiChatRequest } from "./ai-chat-mock.js";

function request(bodyText?: string, promptUrl = "https://app.test/api/chat") {
  const base = {
    method: "POST",
    url: promptUrl,
    headers: { "content-type": "application/json", authorization: "Bearer test" },
  };
  return bodyText === undefined ? base : { ...base, bodyText };
}

function openAiPayloads(text: string): Array<Record<string, unknown>> {
  return text
    .split("\n\n")
    .filter((frame) => frame.startsWith("data: ") && !frame.includes("[DONE]"))
    .map((frame) => uncheckedCast<Record<string, unknown>>(JSON.parse(frame.slice(6))));
}

describe("createAiChatEmulator request matching", () => {
  test("extracts prompt forms, records exact requests, uses first-match precedence, and resets history", async () => {
    const seenByPredicate: AiChatRequest[] = [];
    const mock = createAiChatEmulator({
      turns: [
        { match: "never", content: "wrong" },
        {
          match: (req) => {
            seenByPredicate.push(req);
            return true;
          },
          content: "matched",
        },
      ],
      fallback: { content: "fallback" },
    });

    const response = mock.handleRequest(
      request(
        JSON.stringify({
          messages: [
            { role: "assistant", content: "old" },
            { role: "user", content: [{ type: "text", text: "hello " }, { text: "world" }] },
          ],
        }),
      ),
    );
    expect(response.status).toBe(200);
    expect(openAiPayloads(await response.text())[0]).toMatchObject({
      choices: [{ delta: { role: "assistant", content: "matched" } }],
    });
    expect(seenByPredicate).toHaveLength(1);
    expect(seenByPredicate[0]?.prompt).toBe("hello world");
    expect(mock.history()).toHaveLength(1);
    expect(mock.history()[0]).toMatchObject({
      turnMatched: true,
      status: 200,
      request: {
        method: "POST",
        url: "https://app.test/api/chat",
        prompt: "hello world",
      },
    });

    mock.reset();
    expect(mock.history()).toEqual([]);
    mock.handleRequest(request("plain prompt"));
    expect(mock.history()[0]?.request.body).toBe("plain prompt");
    expect(mock.history()[0]?.turnMatched).toBe(true);
  });

  test("uses the unmatched fallback and exact HTTP error envelopes", async () => {
    const mock = createAiChatEmulator({
      turns: [{ match: "specific", status: 429, error: "rate limited" }],
      fallback: { status: 500, error: "fallback broken" },
    });

    const response = mock.handleRequest(request(JSON.stringify({ prompt: "nothing matches" })));
    expect(response.status).toBe(500);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(await response.json()).toEqual({ error: { message: "fallback broken" } });
    expect(mock.history()[0]).toMatchObject({ turnMatched: false, status: 500 });
  });

  test("global regex matching is repeatable instead of mutating lastIndex", async () => {
    const mock = createAiChatEmulator({
      turns: [{ match: /hello/g, content: "yes" }],
      fallback: { status: 500, error: "wrong branch" },
    });
    for (let i = 0; i < 2; i++) {
      const response = mock.handleRequest(request(JSON.stringify({ prompt: "hello again" })));
      expect(response.status).toBe(200);
      expect(mock.history()[i]?.turnMatched).toBe(true);
    }
  });
});

describe("createAiChatEmulator wire formats", () => {
  test("splits OpenAI chunks without corrupting surrogate pairs and handles non-finite chunk sizes", async () => {
    const split = createAiChatEmulator({
      format: "openai",
      turns: [{ match: "emoji", content: "😀a", chunkSize: 1 }],
    });
    const response = split.handleRequest(request(JSON.stringify({ prompt: "emoji" })));
    const chunks = openAiPayloads(await response.text())
      .map(
        (payload) =>
          uncheckedCast<Array<{ delta: { content?: string } }>>(payload["choices"])[0]?.delta
            .content,
      )
      .filter((value): value is string => typeof value === "string");
    expect(chunks).toEqual(["😀", "a"]);
    expect(chunks.join("")).toBe("😀a");

    const whole = createAiChatEmulator({
      format: "openai",
      turns: [{ content: "whole", chunkSize: Number.NaN }],
    });
    const wholePayloads = openAiPayloads(
      await whole.handleRequest(request(JSON.stringify({ prompt: "x" }))).text(),
    );
    expect(wholePayloads[0]).toMatchObject({
      choices: [{ delta: { role: "assistant", content: "whole" } }],
    });
  });

  test("emits exact Anthropic event order with tools, citations, and stream failure injection", async () => {
    const mock = createAiChatEmulator({
      format: "anthropic",
      turns: [
        {
          chunks: ["he", "llo"],
          failAfterChunk: 0,
          error: "injected",
          toolCalls: [{ name: "lookup", arguments: { q: "x" } }],
          citations: [{ id: "c1", title: "Source", url: "https://example.com" }],
        },
      ],
    });
    const text = await mock.handleRequest(request(JSON.stringify({ input: "go" }))).text();
    expect(text).toContain("event: message_start\n");
    expect(text).toContain(
      '"citations":[{"id":"c1","title":"Source","url":"https://example.com"}]',
    );
    expect(text).toContain('"delta":{"type":"text_delta","text":"he"}');
    expect(text).toContain(
      'event: error\ndata: {"type":"error","error":{"type":"api_error","message":"injected"}}',
    );
    expect(text).not.toContain("content_block_stop");
    expect(text).not.toContain("tool_use");
  });

  test("emits exact Vercel AI, raw SSE, and NDJSON protocol frames", async () => {
    const vercel = createAiChatEmulator({
      format: "vercel-ai",
      turns: [
        {
          chunks: ["a", "b"],
          citations: [{ id: "c", title: "Citation" }],
          toolCalls: [{ id: "tool-1", name: "search", arguments: { q: "x" } }],
        },
      ],
    });
    const vercelResponse = vercel.handleRequest(request(JSON.stringify({ prompt: "x" })));
    expect(vercelResponse.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(vercelResponse.headers.get("x-vercel-ai-data-stream")).toBe("v1");
    expect(await vercelResponse.text()).toBe(
      '0:"a"\n0:"b"\n8:[{"type":"citation","id":"c","title":"Citation"}]\n9:{"toolCallId":"tool-1","toolName":"search","args":{"q":"x"}}\nd:{"finishReason":"tool-calls"}\n',
    );

    const raw = createAiChatEmulator({
      format: "raw-sse",
      turns: [{ chunks: ["x"], citations: [{ id: "c", title: "Citation" }] }],
    });
    expect(await raw.handleRequest(request(JSON.stringify({ prompt: "x" }))).text()).toBe(
      'data: {"type":"chunk","text":"x"}\n\nevent: citations\ndata: [{"id":"c","title":"Citation"}]\n\ndata: [DONE]\n\n',
    );

    const ndjson = createAiChatEmulator({
      format: "ndjson",
      turns: [{ chunks: ["x", "y"], failAfterChunk: 1, error: "ndjson boom" }],
    });
    const ndjsonResponse = ndjson.handleRequest(request(JSON.stringify({ prompt: "x" })));
    expect(ndjsonResponse.headers.get("content-type")).toBe("application/x-ndjson; charset=utf-8");
    expect(await ndjsonResponse.text()).toBe(
      '{"type":"delta","text":"x"}\n{"type":"delta","text":"y"}\n{"type":"error","message":"ndjson boom"}\n',
    );
  });

  test("fulfills browser routes with the final status, headers, and buffered body", async () => {
    const mock = createAiChatEmulator({
      format: "ndjson",
      turns: [{ content: "abc", chunkSize: 2 }],
    });
    const fulfilled: Array<{ status?: number; headers?: Record<string, string>; body?: string }> =
      [];
    const route = {
      request: () => ({
        method: "POST",
        url: "https://app.test/api/chat",
        headers: { "content-type": "application/json" },
        postData: () => JSON.stringify({ prompt: "route" }),
      }),
      fulfill: async (value: {
        status?: number;
        headers?: Record<string, string>;
        body?: string;
      }) => {
        fulfilled.push(value);
      },
    };

    await mock.toRouteHandler()(uncheckedCast(route));
    expect(fulfilled).toHaveLength(1);
    expect(fulfilled[0]?.status).toBe(200);
    expect(fulfilled[0]?.headers?.["content-type"]).toBe("application/x-ndjson; charset=utf-8");
    expect(fulfilled[0]?.body).toBe(
      '{"type":"delta","text":"ab"}\n{"type":"delta","text":"c"}\n{"type":"done"}\n',
    );
    expect(mock.history()[0]?.request.prompt).toBe("route");
  });
});
