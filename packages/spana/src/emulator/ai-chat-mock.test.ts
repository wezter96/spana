import { describe, expect, jest, test } from "bun:test";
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

function promptForBody(bodyText: string): string {
  let prompt = "<unset>";
  const mock = createAiChatEmulator({
    turns: [
      {
        match: (req) => {
          prompt = req.prompt;
          return true;
        },
        content: "",
      },
    ],
  });
  mock.handleRequest(request(bodyText));
  return prompt;
}

function ndjsonDeltas(text: string): unknown[] {
  return text
    .trim()
    .split("\n")
    .map((line) => uncheckedCast<Record<string, unknown>>(JSON.parse(line)))
    .filter((frame) => frame["type"] === "delta")
    .map((frame) => frame["text"]);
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

  test("history snapshots isolate input objects and caller mutation", () => {
    const headers = { "x-evolving": "before" };
    const mock = createAiChatEmulator({ turns: [{ content: "ok" }] });
    mock.handleRequest({ ...request("body"), headers });

    headers["x-evolving"] = "after";
    const entries = uncheckedCast<
      Array<{ status: number; request: { headers: Record<string, string> } }>
    >(mock.history());
    entries[0]!.status = 599;
    entries[0]!.request.headers["x-evolving"] = "corrupted";
    entries.push({ status: 200, request: { headers: {} } });

    const fresh = mock.history();
    expect(fresh).toHaveLength(1);
    expect(fresh[0]?.status).toBe(200);
    expect(fresh[0]?.request.headers["x-evolving"]).toBe("before");
  });

  test("matching cannot corrupt the recorded request snapshot", () => {
    const mock = createAiChatEmulator({
      turns: [
        {
          match: (req) => {
            req.prompt = "corrupted";
            uncheckedCast<Record<string, unknown>>(req.body)["prompt"] = "corrupted";
            return true;
          },
          content: "ok",
        },
      ],
    });
    mock.handleRequest(request(JSON.stringify({ prompt: "original" })));
    expect(mock.history()[0]?.request.prompt).toBe("original");
    expect(mock.history()[0]?.request.body).toEqual({ prompt: "original" });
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

  test.each([
    ["plain prompt", "plain prompt"],
    [JSON.stringify({ prompt: "prompt", input: "input" }), "prompt"],
    [JSON.stringify({ input: "input" }), "input"],
    [
      JSON.stringify({
        messages: [
          { role: "user", content: "first" },
          { role: "assistant", content: "answer" },
          { role: "user", content: "last" },
        ],
      }),
      "last",
    ],
    [
      JSON.stringify({
        messages: [
          { role: "user", content: "last" },
          { role: "assistant", content: "answer" },
        ],
      }),
      "last",
    ],
    [
      JSON.stringify({
        messages: [
          {
            role: "user",
            content: ["bad", { text: "a" }, { type: "image" }, { text: "b" }],
          },
        ],
      }),
      "ab",
    ],
    [
      JSON.stringify({
        messages: [
          { role: "user", content: "earlier" },
          { role: "user", content: [{ type: "image" }] },
        ],
      }),
      "earlier",
    ],
    [JSON.stringify({ messages: [{ role: "assistant", content: "no user" }] }), ""],
    [JSON.stringify({ unrelated: true }), ""],
  ])("extracts prompt case %#", (bodyText, expected) => {
    expect(promptForBody(bodyText)).toBe(expected);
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
          failAfterChunk: 1,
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
    expect(text).toContain('"delta":{"type":"text_delta","text":"llo"}');
    expect(text).toContain(
      'event: error\ndata: {"type":"error","error":{"type":"api_error","message":"injected"}}',
    );
    expect(text).not.toContain("content_block_stop");
    expect(text).not.toContain("tool_use");
  });

  test("omits empty citation metadata from OpenAI chunks", async () => {
    const mock = createAiChatEmulator({
      format: "openai",
      turns: [{ chunks: ["x"], citations: [] }],
    });
    const payloads = openAiPayloads(await mock.handleRequest(request("x")).text());
    expect(Object.hasOwn(payloads[0] ?? {}, "citations")).toBe(false);
    expect(payloads.at(-1)?.["choices"]).toEqual([{ index: 0, delta: {}, finish_reason: "stop" }]);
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

describe("createAiChatEmulator protocol envelopes", () => {
  test("emits exact OpenAI chunk, citation, tool-call, completion, and sequence envelopes", async () => {
    const mock = createAiChatEmulator({
      format: "openai",
      turns: [
        {
          chunks: ["a", "b"],
          model: "custom-model",
          citations: [{ id: "c1", title: "Source", url: "https://example.com" }],
          toolCalls: [{ name: "lookup", arguments: { q: "x" } }],
        },
      ],
    });
    const response = mock.handleRequest(request(JSON.stringify({ prompt: "x" })));
    const payloads = openAiPayloads(await response.text());
    expect(payloads).toEqual([
      {
        id: "msg_spana_1",
        object: "chat.completion.chunk",
        created: expect.any(Number),
        model: "custom-model",
        choices: [{ index: 0, delta: { role: "assistant", content: "a" }, finish_reason: null }],
        citations: [{ id: "c1", title: "Source", url: "https://example.com" }],
      },
      {
        id: "msg_spana_1",
        object: "chat.completion.chunk",
        created: expect.any(Number),
        model: "custom-model",
        choices: [{ index: 0, delta: { content: "b" }, finish_reason: null }],
      },
      {
        id: "msg_spana_1",
        object: "chat.completion.chunk",
        created: expect.any(Number),
        model: "custom-model",
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_0",
                  type: "function",
                  function: { name: "lookup", arguments: '{"q":"x"}' },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      },
      {
        id: "msg_spana_1",
        object: "chat.completion.chunk",
        created: expect.any(Number),
        model: "custom-model",
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      },
    ]);

    const second = openAiPayloads(await mock.handleRequest(request("next")).text());
    expect(second[0]?.["id"]).toBe("msg_spana_2");
  });

  test("streams Anthropic tool input through input_json_delta events", async () => {
    const mock = createAiChatEmulator({
      format: "anthropic",
      turns: [
        {
          chunks: ["ok"],
          toolCalls: [{ name: "lookup", arguments: { q: "x" } }],
        },
      ],
    });
    const text = await mock.handleRequest(request(JSON.stringify({ prompt: "x" }))).text();
    expect(text).toContain(
      '"index":1,"content_block":{"type":"tool_use","id":"toolu_0","name":"lookup","input":{}}',
    );
    expect(text).toContain(
      '"delta":{"type":"input_json_delta","partial_json":"{\\"q\\":\\"x\\"}"}',
    );
    expect(text).toContain('"type":"content_block_stop","index":1');
    expect(text).toContain('"stop_reason":"tool_use"');
  });
});

describe("createAiChatEmulator stream edge cases", () => {
  test.each([
    ["openai", '3:{"error":{"message":"boom"}}'],
    ["vercel-ai", '0:"x"\n0:"ignored"\n3:"boom"\n'],
    [
      "raw-sse",
      'data: {"type":"chunk","text":"x"}\n\ndata: {"type":"chunk","text":"ignored"}\n\nevent: error\ndata: {"message":"boom"}\n\n',
    ],
  ])("injects %s stream errors at the exact requested chunk", async (format, expected) => {
    const mock = createAiChatEmulator({
      format: uncheckedCast(format),
      turns: [{ chunks: ["x", "ignored"], failAfterChunk: 1, error: "boom" }],
    });
    const text = await mock.handleRequest(request("x")).text();
    const observed =
      format === "openai"
        ? `${openAiPayloads(text).length}:${JSON.stringify(openAiPayloads(text)[2])}`
        : text;
    expect(observed).toBe(expected);
  });

  test("zero-delay chunks are available without timer advancement", async () => {
    jest.useFakeTimers();
    try {
      const mock = createAiChatEmulator({
        format: "ndjson",
        turns: [{ chunks: ["a", "b"], chunkDelayMs: 0 }],
      });
      const reader = uncheckedCast<ReadableStream<Uint8Array>>(
        mock.handleRequest(request("x")).body,
      ).getReader();
      let firstSettled = false;
      let secondSettled = false;
      void reader.read().then(() => {
        firstSettled = true;
      });
      void reader.read().then(() => {
        secondSettled = true;
      });
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(firstSettled).toBe(true);
      expect(secondSettled).toBe(true);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test("paces delayed chunks without delaying the first frame", async () => {
    jest.useFakeTimers();
    try {
      const mock = createAiChatEmulator({
        format: "ndjson",
        turns: [{ chunks: ["a", "b"], chunkDelayMs: 10 }],
      });
      const response = mock.handleRequest(request("x"));
      const reader = uncheckedCast<ReadableStream<Uint8Array>>(response.body).getReader();
      const firstPromise = reader.read();
      for (let i = 0; i < 10; i++) await Promise.resolve();
      const first = await firstPromise;
      expect(new TextDecoder().decode(first.value)).toBe('{"type":"delta","text":"a"}\n');

      const secondPromise = reader.read();
      let secondSettled = false;
      void secondPromise.then(() => {
        secondSettled = true;
      });
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(secondSettled).toBe(false);
      jest.advanceTimersByTime(9);
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(secondSettled).toBe(false);
      jest.advanceTimersByTime(1);
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(secondSettled).toBe(true);
      expect(new TextDecoder().decode((await secondPromise).value)).toBe(
        '{"type":"delta","text":"b"}\n',
      );
    } finally {
      jest.useRealTimers();
    }
  });

  test("uses an empty implicit fallback and default HTTP error message", async () => {
    const fallbackless = createAiChatEmulator({ turns: [{ match: "miss", content: "wrong" }] });
    const response = fallbackless.handleRequest(request("no match"));
    expect(openAiPayloads(await response.text())).toEqual([
      {
        id: "msg_spana_1",
        object: "chat.completion.chunk",
        created: expect.any(Number),
        model: "spana-mock-gpt",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      },
    ]);
    expect(fallbackless.history()[0]).toMatchObject({ turnMatched: false, status: 200 });

    const failing = createAiChatEmulator({ turns: [{ status: 418 }] });
    const error = failing.handleRequest(request("x"));
    expect(error.status).toBe(418);
    expect(await error.json()).toEqual({ error: { message: "Mock AI error" } });
  });

  test("preserves boundary surrogate pairs without joining unpaired surrogates", async () => {
    const cases: Array<[string, unknown[]]> = [
      [String.fromCharCode(0xd800, 0xdfff) + "x", [String.fromCharCode(0xd800, 0xdfff), "x"]],
      [String.fromCharCode(0xdbff, 0xdc00) + "x", [String.fromCharCode(0xdbff, 0xdc00), "x"]],
      [String.fromCharCode(0xd800) + "x", [String.fromCharCode(0xd800), "x"]],
      [
        String.fromCharCode(0xd7ff, 0xdc00),
        [String.fromCharCode(0xd7ff), String.fromCharCode(0xdc00)],
      ],
    ];
    for (const [content, expected] of cases) {
      const mock = createAiChatEmulator({
        format: "ndjson",
        turns: [{ content, chunkSize: 1 }],
      });
      const text = await mock.handleRequest(request("x")).text();
      expect(ndjsonDeltas(text)).toEqual(expected);
      expect(ndjsonDeltas(text).join("")).toBe(content);
    }
  });

  test("emits the exact successful Anthropic event sequence", async () => {
    const mock = createAiChatEmulator({
      format: "anthropic",
      turns: [{ chunks: ["ok"] }],
    });
    expect(await mock.handleRequest(request("x")).text()).toBe(
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_spana_1","type":"message","role":"assistant","model":"spana-mock-claude","content":[]}}\n\n' +
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n' +
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n' +
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    );
  });
});

describe("createAiChatEmulator option validation", () => {
  test("rejects an unknown wire format instead of silently using raw SSE", () => {
    expect(() => createAiChatEmulator({ format: uncheckedCast("open-ai"), turns: [] })).toThrow(
      'unsupported AI chat wire format "open-ai"',
    );
  });

  test.each([400, 599])("accepts HTTP error boundary status %s", async (status) => {
    const mock = createAiChatEmulator({ turns: [{ status, error: "boundary" }] });
    const response = mock.handleRequest(request("x"));
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: { message: "boundary" } });
  });

  test.each([201, 399, 600, Number.NaN, Number.POSITIVE_INFINITY, 429.5])(
    "rejects non-error or malformed status %s before streaming",
    (status) => {
      const mock = createAiChatEmulator({ turns: [{ status, content: "x" }] });
      expect(() => mock.handleRequest(request("x"))).toThrow(
        "AI chat error status must be an integer between 400 and 599",
      );
    },
  );

  test.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects malformed failAfterChunk %s",
    (failAfterChunk) => {
      const mock = createAiChatEmulator({ turns: [{ chunks: ["x"], failAfterChunk }] });
      expect(() => mock.handleRequest(request("x"))).toThrow(
        "failAfterChunk must be a non-negative integer",
      );
    },
  );

  test.each([[{ chunks: ["x"], failAfterChunk: 1 }], [{ content: "", failAfterChunk: 0 }]])(
    "rejects failAfterChunk outside the emitted chunks %#",
    (turn) => {
      const mock = createAiChatEmulator({ turns: [uncheckedCast(turn)] });
      expect(() => mock.handleRequest(request("x"))).toThrow(
        "failAfterChunk must reference an emitted chunk",
      );
    },
  );

  test.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects malformed chunkDelayMs %s",
    (chunkDelayMs) => {
      const mock = createAiChatEmulator({ turns: [{ content: "x", chunkDelayMs }] });
      expect(() => mock.handleRequest(request("x"))).toThrow(
        "chunkDelayMs must be a finite non-negative number",
      );
    },
  );
});
