import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  INJECTED_RUNTIME_PARAMS,
  parseCdpTargetList,
  serializeCdpCommandPayload,
} from "./cdp-client-mux.js";

describe("cdp websocket multiplexer wire-format laws", () => {
  test("ordinary command serialization round-trips hostile ids, methods, and sessions", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: -1_000_000, max: 1_000_000 }),
        fc.string({ maxLength: 80 }),
        fc.string({ maxLength: 80 }),
        fc.boolean(),
        (id, method, sessionId, includeSession) => {
          const payload = {
            id,
            method,
            params: { values: [method, sessionId], nested: { includeSession } },
            ...(includeSession ? { sessionId } : {}),
          };
          const encoded = serializeCdpCommandPayload(
            payload,
            id,
            method,
            includeSession ? sessionId : undefined,
          );
          expect(JSON.parse(encoded)).toEqual(payload);
        },
      ),
    );
  });

  test("injected runtime commands encode the method and session exactly once", () => {
    const method = 'Runtime.evaluate"\\\nend';
    const sessionId = "session\u0000with\\escapes";
    const encoded = serializeCdpCommandPayload(
      { id: 3, method: "ignored", params: INJECTED_RUNTIME_PARAMS },
      7,
      method,
      sessionId,
    );
    expect(JSON.parse(encoded)).toEqual({
      id: 7,
      method,
      params: INJECTED_RUNTIME_PARAMS,
      sessionId,
    });
  });

  test("target lists preserve string fields exactly and skip malformed entries", () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 80 }),
        fc.string({ maxLength: 80 }),
        fc.string({ maxLength: 80 }),
        fc.string({ maxLength: 80 }),
        fc.string({ maxLength: 80 }),
        fc.string({ maxLength: 80 }),
        (id, type, title, url, description, webSocketDebuggerUrl) => {
          expect(
            parseCdpTargetList([
              null,
              "not-a-target",
              {},
              { id: 42 },
              { id, type, title, url, description, webSocketDebuggerUrl },
              { id: "wrong-field-types", type: 1, title: false, url: null },
            ]),
          ).toEqual([
            { id, type, title, url, description, webSocketDebuggerUrl },
            { id: "wrong-field-types" },
          ]);
        },
      ),
    );
  });

  test("non-array target lists and completely malformed arrays have exact fallbacks", () => {
    expect(parseCdpTargetList(null)).toBeNull();
    expect(parseCdpTargetList({})).toBeNull();
    expect(parseCdpTargetList([null, false, 1, "x", {}])).toEqual([]);
    expect(parseCdpTargetList([{ id: "" }])).toEqual([{ id: "" }]);
  });
});
