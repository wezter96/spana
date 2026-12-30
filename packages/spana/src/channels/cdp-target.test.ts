import { expect, test } from "bun:test";
import { selectCdpTarget, type CdpTargetDescriptor } from "./cdp-client.js";

function target(overrides: Partial<CdpTargetDescriptor>): CdpTargetDescriptor {
  return {
    id: "target",
    webSocketDebuggerUrl: "ws://127.0.0.1/devtools/page/target",
    ...overrides,
  };
}

test("selectCdpTarget does not carry global regex lastIndex across calls", () => {
  const targets = [
    target({
      id: "worker",
      type: "service_worker",
      title: "app worker",
      url: "https://worker.test/",
    }),
    target({ id: "page", type: "page", title: "page", url: "https://page.test/" }),
  ];
  const filter = /app/g;

  expect(selectCdpTarget(targets, filter)?.id).toBe("worker");
  expect(selectCdpTarget(targets, filter)?.id).toBe("worker");
});
