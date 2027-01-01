import { afterEach, describe, expect, test } from "bun:test";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { DomChannel } from "../channels/dom-channel.js";
import {
  defineDomTransport,
  defineDriverAdapter,
  listDomTransports,
  listDriverAdapters,
  registerDomTransport,
  registerDriverAdapter,
  resolveDomTransport,
  resolveDriverAdapter,
  unregisterDomTransport,
  unregisterDriverAdapter,
  type DomTransportAdapter,
  type DriverAdapter,
} from "./adapter-registry.js";
import type { RawDriverService } from "./raw-driver.js";

function driverAdapter(
  name: string,
  platforms: readonly string[],
  engines?: readonly string[],
): DriverAdapter {
  const base: DriverAdapter = {
    name,
    platforms,
    create: async () => ({
      driver: uncheckedCast<RawDriverService>({}),
      cleanup: async () => {},
    }),
  };
  return engines ? { ...base, engines } : base;
}

function transport(name: string, kind: string): DomTransportAdapter {
  return {
    name,
    kind,
    create: async () => uncheckedCast<DomChannel>({ kind }),
  };
}

afterEach(() => {
  for (const adapter of listDriverAdapters()) unregisterDriverAdapter(adapter.name);
  for (const adapter of listDomTransports()) unregisterDomTransport(adapter.name);
});

describe("driver adapter registry", () => {
  test("defineDriverAdapter is the exact identity helper", () => {
    const adapter = driverAdapter("identity", ["web"]);
    expect(defineDriverAdapter(adapter)).toBe(adapter);
  });

  test("register, list, overwrite, and unregister use exact adapter identity", () => {
    const first = driverAdapter("custom", ["web"]);
    const replacement = driverAdapter("custom", ["ios"]);
    const unregisterFirst = registerDriverAdapter(first);
    expect(listDriverAdapters()).toEqual([first]);

    registerDriverAdapter(replacement);
    expect(listDriverAdapters()).toEqual([replacement]);
    unregisterFirst();
    expect(listDriverAdapters()).toEqual([replacement]);
    expect(unregisterDriverAdapter("custom")).toBe(true);
    expect(unregisterDriverAdapter("custom")).toBe(false);
    expect(listDriverAdapters()).toEqual([]);
  });

  test("resolves an engine first by exact adapter name when its platform matches", () => {
    const named = driverAdapter("bidi", ["web"]);
    const wrongPlatform = driverAdapter("other-bidi", ["ios"], ["bidi"]);
    registerDriverAdapter(named);
    registerDriverAdapter(wrongPlatform);

    expect(resolveDriverAdapter("web", "bidi")).toBe(named);
    expect(resolveDriverAdapter("ios", "bidi")).toBe(wrongPlatform);
    expect(resolveDriverAdapter("android", "bidi")).toBeUndefined();
  });

  test("exact engine registration beats platform fallback regardless of registration order", () => {
    const exact = driverAdapter("exact", ["web"], ["cdp"]);
    const fallback = driverAdapter("fallback", ["web"]);
    registerDriverAdapter(exact);
    registerDriverAdapter(fallback);

    expect(resolveDriverAdapter("web", "cdp")).toBe(exact);
    expect(resolveDriverAdapter("web")).toBe(fallback);
  });

  test("last registered platform fallback wins and engine adapters do not capture engineless resolution", () => {
    const first = driverAdapter("first", ["web"]);
    const last = driverAdapter("last", ["web"]);
    const engineOnly = driverAdapter("engine-only", ["web"], ["playwright"]);
    registerDriverAdapter(first);
    registerDriverAdapter(engineOnly);
    registerDriverAdapter(last);

    expect(resolveDriverAdapter("web")).toBe(last);
    expect(resolveDriverAdapter("web", "playwright")).toBe(engineOnly);
  });

  test("unregister callbacks remove the exact current registration when it was not overwritten", () => {
    const adapter = driverAdapter("unregister-current", ["web"]);
    const unregister = registerDriverAdapter(adapter);

    unregister();
    expect(listDriverAdapters()).toEqual([]);
    expect(resolveDriverAdapter("web")).toBeUndefined();
  });

  test("exact adapter names win even when the adapter declares a narrower engine list", () => {
    const named = driverAdapter("bidi", ["web"], ["unused-engine"]);
    const fallback = driverAdapter("fallback", ["web"]);
    registerDriverAdapter(named);
    registerDriverAdapter(fallback);

    expect(resolveDriverAdapter("web", "bidi")).toBe(named);
  });

  test("empty engine lists remain universal while nonempty lists restrict fallback matching", () => {
    const universal = driverAdapter("empty-universal", ["web"], []);
    registerDriverAdapter(universal);

    expect(resolveDriverAdapter("web", "anything")).toBe(universal);
    expect(resolveDriverAdapter("web")).toBe(universal);
  });

  test("wildcard platform adapters match exact engines and fallback resolution", () => {
    const wildcard = driverAdapter("wildcard", ["*"], ["special"]);
    registerDriverAdapter(wildcard);

    expect(resolveDriverAdapter("embedded", "special")).toBe(wildcard);
    expect(resolveDriverAdapter("embedded", "other")).toBeUndefined();
    expect(resolveDriverAdapter("embedded")).toBeUndefined();
  });
});

describe("DOM transport registry", () => {
  test("defineDomTransport is the exact identity helper", () => {
    const adapter = transport("transport", "cdp");
    expect(defineDomTransport(adapter)).toBe(adapter);
  });

  test("resolves direct names before kinds and last registered kind wins", () => {
    const direct = transport("direct", "shared");
    const first = transport("first", "shared");
    const last = transport("last", "shared");
    registerDomTransport(direct);
    registerDomTransport(first);
    registerDomTransport(last);

    expect(resolveDomTransport("direct")).toBe(direct);
    expect(resolveDomTransport("shared")).toBe(last);
    expect(listDomTransports()).toEqual([direct, first, last]);
  });

  test("unregister callbacks remove current DOM transport registrations", () => {
    const adapter = transport("current-transport", "kind");
    const unregister = registerDomTransport(adapter);

    unregister();
    expect(listDomTransports()).toEqual([]);
    expect(resolveDomTransport("current-transport")).toBeUndefined();
  });

  test("unregister callbacks only remove the exact overwritten adapter identity", () => {
    const first = transport("transport", "one");
    const replacement = transport("transport", "two");
    const unregisterFirst = registerDomTransport(first);
    registerDomTransport(replacement);

    unregisterFirst();
    expect(resolveDomTransport("transport")).toBe(replacement);
    expect(unregisterDomTransport("transport")).toBe(true);
    expect(resolveDomTransport("transport")).toBeUndefined();
  });
});
