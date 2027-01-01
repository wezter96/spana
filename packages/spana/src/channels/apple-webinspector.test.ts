import { describe, expect, test } from "bun:test";
import { Socket } from "node:net";
import { isRecord } from "../core/type-guards.js";
import { rejectionOf } from "../testing/rejection-of.js";
import {
  AppleWebInspectorClient,
  decodeWebInspectorFrames,
  encodeWebInspectorPacket,
  parseLaunchdSimPid,
  parseWebInspectorFrame,
  parseWebInspectorSocketFromLsof,
  parseWebInspectorXmlFrame,
} from "./apple-webinspector.js";

class ControlledUnixSocket extends Socket {
  readonly written: Buffer[] = [];

  override write(chunk: Uint8Array | string): boolean {
    this.written.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk));
    return true;
  }

  override destroy(): this {
    return this;
  }

  feed(packet: Buffer): void {
    this.emit("data", packet);
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 10; index++) await Promise.resolve();
}

function controlledClient(targetAttachWaitMs = 0) {
  const socket = new ControlledUnixSocket();
  const client = new AppleWebInspectorClient({
    socketPath: "/tmp/controlled-webinspector.sock",
    targetAttachWaitMs,
    connectSocket: () => {
      queueMicrotask(() => socket.emit("connect"));
      return socket;
    },
  });
  return { client, socket };
}

function listingPacket() {
  return encodeWebInspectorPacket("_rpc_applicationSentListing:", {
    WIRApplicationIdentifierKey: "com.acme.app",
    WIRListingKey: {
      "1": {
        WIRPageIdentifierKey: 1,
        WIRURLKey: "capacitor://localhost/login",
        WIRTitleKey: "Acme Login",
      },
    },
  });
}

function applicationDataPacket(message: object) {
  return encodeWebInspectorPacket("_rpc_applicationSentData:", {
    WIRApplicationIdentifierKey: "com.acme.app",
    WIRMessageDataKey: Buffer.from(JSON.stringify(message)),
  });
}

function targetCreatedPacket(targetId: string, type: string) {
  return applicationDataPacket({
    method: "Target.targetCreated",
    params: { targetInfo: { targetId, type } },
  });
}

function writtenSocketPayloads(socket: ControlledUnixSocket): unknown[] {
  const { frames } = decodeWebInspectorFrames(Buffer.concat(socket.written));
  const payloads: unknown[] = [];
  for (const frame of frames) {
    const match = frame.match(/<key>WIRSocketDataKey<\/key>\s*<data>([\s\S]*?)<\/data>/);
    if (match?.[1]) {
      payloads.push(
        JSON.parse(Buffer.from(match[1].replaceAll(/\s+/g, ""), "base64").toString("utf-8")),
      );
    }
  }
  return payloads;
}

describe("Apple webinspectord zero-dependency protocol", () => {
  test("encodes and decodes chunked 4-byte length-prefixed XML plist frames", () => {
    const p1 = encodeWebInspectorPacket("_rpc_reportIdentifier:", {
      WIRConnectionIdentifierKey: "CONN-1",
    });
    const p2 = encodeWebInspectorPacket("_rpc_forwardGetListing:", {
      WIRConnectionIdentifierKey: "CONN-1",
      WIRApplicationIdentifierKey: "com.acme.app",
    });

    // Split across arbitrary chunk boundaries to verify streaming reassembly
    const combined = Buffer.concat([p1, p2]);
    const partA = combined.subarray(0, p1.length + 10);
    const partB = combined.subarray(p1.length + 10);

    const first = decodeWebInspectorFrames(partA);
    expect(first.frames).toHaveLength(1);
    const firstFrame = first.frames[0];
    if (!firstFrame) throw new Error("expected first frame");
    expect(parseWebInspectorXmlFrame(firstFrame).selector).toBe("_rpc_reportIdentifier:");

    const second = decodeWebInspectorFrames(Buffer.concat([first.remaining, partB]));
    expect(second.frames).toHaveLength(1);
    expect(second.remaining.length).toBe(0);
    const secondFrame = second.frames[0];
    if (!secondFrame) throw new Error("expected second frame");
    const parsed2 = parseWebInspectorXmlFrame(secondFrame);
    expect(parsed2.selector).toBe("_rpc_forwardGetListing:");
    expect(parsed2.appId).toBe("com.acme.app");
  });

  test("completes handshake, page listing, socket setup, and Runtime.evaluate over Unix socket", async () => {
    const written: string[] = [];

    class FakeUnixSocket extends Socket {
      override write(chunk: Uint8Array | string): boolean {
        const data = typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk);
        const { frames } = decodeWebInspectorFrames(data);
        for (const frame of frames) {
          written.push(frame);
          const parsed = parseWebInspectorXmlFrame(frame);
          if (parsed.selector === "_rpc_forwardGetListing:") {
            const listing = encodeWebInspectorPacket("_rpc_applicationSentListing:", {
              WIRApplicationIdentifierKey: "com.acme.app",
              WIRListingKey: {
                "1": {
                  WIRPageIdentifierKey: 1,
                  WIRURLKey: "capacitor://localhost/login",
                  WIRTitleKey: "Acme Login",
                },
              },
            });
            queueMicrotask(() => this.emit("data", listing));
          } else if (parsed.selector === "_rpc_forwardSocketData:") {
            const rawMatch = frame.match(/<key>WIRSocketDataKey<\/key>\s*<data>([\s\S]*?)<\/data>/);
            const rawB64 = rawMatch?.[1];
            if (!rawB64) throw new Error("expected WIRSocketDataKey");
            const inner = JSON.parse(Buffer.from(rawB64, "base64").toString("utf-8"));
            const reply = encodeWebInspectorPacket("_rpc_applicationSentData:", {
              WIRApplicationIdentifierKey: "com.acme.app",
              WIRMessageDataKey: Buffer.from(
                JSON.stringify({
                  id: inner.id,
                  result: { result: { type: "number", value: 99 } },
                }),
              ),
            });
            queueMicrotask(() => this.emit("data", reply));
          }
        }
        return true;
      }
      override destroy(): this {
        this.emit("close");
        return this;
      }
    }

    const client = new AppleWebInspectorClient({
      socketPath: "/tmp/fake-webinspector.sock",
      bundleId: "com.acme.app",
      connectSocket: () => {
        const sock = new FakeUnixSocket();
        queueMicrotask(() => sock.emit("connect"));
        return sock;
      },
    });

    await client.connect();
    const res = await client.sendInspectorCommand<{ result: { value: number } }>(
      "Runtime.evaluate",
      { expression: "90 + 9", returnByValue: true },
    );

    expect(res.result.value).toBe(99);
    expect(written.some((f) => f.includes("_rpc_reportIdentifier:"))).toBe(true);
    expect(written.some((f) => f.includes("_rpc_forwardSocketSetup:"))).toBe(true);
    await client.disconnect();
  });

  test("decodes XML entities in listing URLs and titles", () => {
    const parsed = parseWebInspectorXmlFrame(`<?xml version="1.0"?>
<plist version="1.0"><dict>
<key>__selector</key><string>_rpc_applicationSentListing:</string>
<key>__argument</key><dict>
<key>WIRApplicationIdentifierKey</key><string>PID:42</string>
<key>WIRListingKey</key><dict>
<key>1</key><dict>
<key>WIRPageIdentifierKey</key><integer>1</integer>
<key>WIRURLKey</key><string>capacitor://localhost/login?a=1&amp;b=2</string>
<key>WIRTitleKey</key><string>Fish &amp; Chips &#38; &#x41;</string>
</dict>
</dict>
</dict>
</dict></plist>`);
    const page = parsed.pages?.[0];
    if (!page) throw new Error("expected parsed page");
    expect(page.url).toBe("capacitor://localhost/login?a=1&b=2");
    expect(page.title).toBe("Fish & Chips & A");
  });

  test("rejects non-finite plist numbers instead of emitting invalid XML", () => {
    for (const value of [Number.NaN, Infinity, -Infinity]) {
      expect(() => encodeWebInspectorPacket("_rpc_test:", { value })).toThrow(RangeError);
      expect(() => encodeWebInspectorPacket("_rpc_test:", { nested: [value] })).toThrow(RangeError);
    }
    expect(() => encodeWebInspectorPacket("_rpc_test:", { value: 1.5 })).not.toThrow();
  });

  test("parses launchd simulator and lsof socket boundaries exactly", () => {
    const ps = [
      "not-a-pid launchd_sim /bad",
      "101 /sbin/launchd_sim /Devices/UDID-OTHER/data",
      "102 /sbin/launchd_sim /Devices/UDID-TARGET/data",
      "103 /usr/bin/other",
    ].join("\n");
    expect(parseLaunchdSimPid(ps, "UDID-TARGET")).toBe(102);
    expect(parseLaunchdSimPid(ps, "UDID-MISSING")).toBeNull();
    expect(parseLaunchdSimPid(ps)).toBe(101);
    expect(parseLaunchdSimPid("plain output")).toBeNull();

    const lsof = [
      "p102",
      "n/tmp/other socket",
      "n/tmp/webinspector-generic.sock",
      "n/private/var/tmp/com.apple.launchd.x/com.apple.webinspectord_sim.socket",
    ].join("\n");
    expect(parseWebInspectorSocketFromLsof(lsof)).toBe(
      "/private/var/tmp/com.apple.launchd.x/com.apple.webinspectord_sim.socket",
    );
    expect(parseWebInspectorSocketFromLsof("n/tmp/webinspector-generic.sock")).toBe(
      "/tmp/webinspector-generic.sock",
    );
    expect(parseWebInspectorSocketFromLsof("p102\nn/tmp/other.sock")).toBeNull();
  });

  test("parses binary plist listings, connected applications, and message data", () => {
    const listing = parseWebInspectorFrame(
      Buffer.from(
        "YnBsaXN0MDDSAQIDBFpfX3NlbGVjdG9yWl9fYXJndW1lbnRfEBxfcnBjX2FwcGxpY2F0aW9uU2VudExpc3Rpbmc60wUGBwgJCl8QG1dJUkFwcGxpY2F0aW9uSWRlbnRpZmllcktleV8QIVdJUkFwcGxpY2F0aW9uQnVuZGxlSWRlbnRpZmllcktleV1XSVJMaXN0aW5nS2V5VlBJRDo0Mlxjb20uYWNtZS5hcHDRCwxRMdQNDg8QERITFF8QFFdJUlBhZ2VJZGVudGlmaWVyS2V5WVdJUlVSTEtleVtXSVJUaXRsZUtleVpXSVJUeXBlS2V5EAFfEBVjYXBhY2l0b3I6Ly9sb2NhbGhvc3RUQWNtZV5XSVJUeXBlV2ViUGFnZQAIAA0AGAAjAEIASQBnAIsAmQCgAK0AsACyALsA0gDcAOgA8wD1AQ0BEgAAAAAAAAIBAAAAAAAAABUAAAAAAAAAAAAAAAAAAAEh",
        "base64",
      ),
    );
    expect(listing).toMatchObject({
      selector: "_rpc_applicationSentListing:",
      appId: "PID:42",
      bundleId: "com.acme.app",
      pages: [
        {
          appId: "PID:42",
          pageId: 1,
          url: "capacitor://localhost",
          title: "Acme",
          type: "WIRTypeWebPage",
        },
      ],
    });

    const connected = parseWebInspectorFrame(
      Buffer.from(
        "YnBsaXN0MDDSAQIDBFpfX3NlbGVjdG9yWl9fYXJndW1lbnRfECRfcnBjX3JlcG9ydENvbm5lY3RlZEFwcGxpY2F0aW9uTGlzdDrRBQZfEBtXSVJBcHBsaWNhdGlvbkRpY3Rpb25hcnlLZXnRBwhWUElEOjQy0wkKCwwNDl8QIVdJUkFwcGxpY2F0aW9uQnVuZGxlSWRlbnRpZmllcktleV8QFVdJUkFwcGxpY2F0aW9uTmFtZUtleV8QGFdJUklzQXBwbGljYXRpb25Qcm94eUtleVxjb20uYWNtZS5hcHBUQWNtZQgIDRgjSk1rbnV8oLjT4OUAAAAAAAABAQAAAAAAAAAPAAAAAAAAAAAAAAAAAAAA5g==",
        "base64",
      ),
    );
    expect(connected.connectedApps).toEqual([
      {
        appId: "PID:42",
        bundleId: "com.acme.app",
        name: "Acme",
        isProxy: false,
      },
    ]);

    const message = parseWebInspectorFrame(
      Buffer.from(
        "YnBsaXN0MDDSAQIDBFpfX3NlbGVjdG9yWl9fYXJndW1lbnRfEBlfcnBjX2FwcGxpY2F0aW9uU2VudERhdGE60gUGBwhfEBtXSVJBcHBsaWNhdGlvbklkZW50aWZpZXJLZXlfEBFXSVJNZXNzYWdlRGF0YUtleVZQSUQ6NDJPECF7ImlkIjogNywgInJlc3VsdCI6IHsidmFsdWUiOiAzfX0IDRgjP0Ridn0AAAAAAAABAQAAAAAAAAAJAAAAAAAAAAAAAAAAAAAAoQ==",
        "base64",
      ),
    );
    expect(message.messageDataJson).toEqual({ id: 7, result: { value: 3 } });
  });

  test("disconnect rejects pending commands even before a close event", async () => {
    const { client, socket } = controlledClient();
    await client.connect();
    const pagesPromise = client.listPages();
    socket.feed(listingPacket());
    expect((await pagesPromise)[0]?.pageId).toBe(1);
    await client.ensurePageAttached();

    const pending = client.sendInspectorCommand("Runtime.evaluate", { expression: "1" });
    await flushMicrotasks();
    await client.disconnect();
    expect(await rejectionOf(pending)).toBe("Apple webinspectord socket closed");
  });

  test("page targets wrap commands and route target responses back to callers", async () => {
    const { client, socket } = controlledClient(50);
    await client.connect();
    const pagesPromise = client.listPages();
    socket.feed(listingPacket());
    await pagesPromise;

    const attach = client.ensurePageAttached();
    await flushMicrotasks();
    socket.feed(targetCreatedPacket("page-target-1", "page"));
    await attach;

    const command = client.sendInspectorCommand<{ value: number }>("Runtime.evaluate", {
      expression: "40 + 2",
    });
    await flushMicrotasks();
    const outer = writtenSocketPayloads(socket).at(-1);
    expect(outer).toMatchObject({
      id: 2,
      method: "Target.sendMessageToTarget",
      params: { targetId: "page-target-1" },
    });
    const outerParams = isRecord(outer) && isRecord(outer["params"]) ? outer["params"] : {};
    const inner: { id: number; method: string; params: object } = JSON.parse(
      String(outerParams["message"]),
    );
    expect(inner).toEqual({
      id: 1,
      method: "Runtime.evaluate",
      params: { expression: "40 + 2" },
    });

    socket.feed(applicationDataPacket({ id: 2, result: {} }));
    socket.feed(
      applicationDataPacket({
        method: "Target.dispatchMessageFromTarget",
        params: { message: JSON.stringify({ id: 1, result: { value: 42 } }) },
      }),
    );
    expect(await command).toEqual({ value: 42 });
    await client.disconnect();
  });

  test("worker targets are not accepted as page attach targets", async () => {
    const { client, socket } = controlledClient(5);
    await client.connect();
    const pagesPromise = client.listPages();
    socket.feed(listingPacket());
    await pagesPromise;

    const attach = client.ensurePageAttached();
    await flushMicrotasks();
    socket.feed(targetCreatedPacket("worker-1", "worker"));
    await attach;

    const command = client.sendInspectorCommand("Runtime.evaluate", { expression: "1" });
    await flushMicrotasks();
    const payloads = writtenSocketPayloads(socket);
    const wire = payloads.at(-1);
    expect(wire).toMatchObject({ method: "Runtime.evaluate" });
    socket.feed(
      encodeWebInspectorPacket("_rpc_applicationSentData:", {
        WIRApplicationIdentifierKey: "com.acme.app",
        WIRMessageDataKey: Buffer.from(JSON.stringify({ id: 1, result: {} })),
      }),
    );
    await command;
    await client.disconnect();
  });
});
