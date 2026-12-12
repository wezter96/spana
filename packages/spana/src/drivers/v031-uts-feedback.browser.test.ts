import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { Effect } from "effect";
import {
  launchDirectCdpBrowser,
  makeLightweightCdpDriver,
  type DirectCdpBrowserHandle,
} from "./cdp-browser.js";

/**
 * Regression test for uts-one 0.31.0 feedback:
 * `newTab()` attached a virtual WebAuthn authenticator without recording its ID, leaving
 * `activeAuthenticatorId` / `slot.authenticatorId` pointing at tab 0's authenticator.
 * After `newTab -> switchToTab(0) -> closeTab`, credential calls hit a stale ID, hot-cache
 * `beginFlow` failed `clearCredentials` and attached a second authenticator beside the unseen
 * one, causing passkeys from earlier flows to accumulate and leak into later discoverable sign-ins.
 */

let server: Server;
let baseUrl: string;
let browser: DirectCdpBrowserHandle;

const WEBAUTHN_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>WebAuthn Discoverable Passkey Test</title></head>
  <body>
    <h1 data-testid="heading">Passkey Page</h1>
    <script>
      window.registerDiscoverablePasskey = async (username) => {
        const enc = new TextEncoder();
        const cred = await navigator.credentials.create({
          publicKey: {
            challenge: enc.encode("reg-" + username),
            rp: { name: "Spana Test", id: "localhost" },
            user: {
              id: enc.encode(username),
              name: username,
              displayName: username,
            },
            pubKeyCredParams: [{ type: "public-key", alg: -7 }],
            authenticatorSelection: {
              authenticatorAttachment: "platform",
              residentKey: "required",
              requireResidentKey: true,
              userVerification: "required",
            },
          },
        });
        return Boolean(cred && cred.id);
      };

      window.signInDiscoverable = async () => {
        const enc = new TextEncoder();
        const assertion = await navigator.credentials.get({
          publicKey: {
            challenge: enc.encode("auth-challenge"),
            rpId: "localhost",
            allowCredentials: [],
            userVerification: "required",
          },
        });
        if (!assertion || !assertion.response || !assertion.response.userHandle) {
          return null;
        }
        return new TextDecoder().decode(new Uint8Array(assertion.response.userHandle));
      };
    </script>
  </body>
</html>`;

beforeAll(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(WEBAUTHN_HTML);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
  baseUrl = `http://localhost:${addr.port}`;
  browser = await launchDirectCdpBrowser({ headless: true });
}, 30_000);

afterAll(async () => {
  await browser?.close().catch(() => {});
  await new Promise<void>((r) => server?.close(() => r()));
}, 20_000);

describe("v0.31.1 uts-one feedback — per-tab virtual authenticator tracking", () => {
  test("newTab -> switchToTab(0) -> closeTab tracks the surviving tab's authenticator and clears passkeys on next hot-cache flow", async () => {
    const driver = await Effect.runPromise(
      makeLightweightCdpDriver({
        cdpUrl: browser.browserWsUrl,
        baseUrl,
        useBrowserContexts: true,
        freshContextPerFlow: true,
        contextIsolation: "hot-cache",
        virtualAuthenticator: true,
      }),
    );

    try {
      // Flow 1: open a second tab, register Alice's passkey there, switch back to tab 0, close tab 0
      await Effect.runPromise(driver.beginFlow!("flow-1"));
      await Effect.runPromise(driver.openLink(`${baseUrl}/webauthn`));
      await Effect.runPromise(driver.newTab!(`${baseUrl}/webauthn`));
      // Wait for page script to load on the new tab
      await Effect.runPromise(driver.openLink(`${baseUrl}/webauthn`));

      const aliceRegistered = await Effect.runPromise(
        driver.evaluate<boolean>("window.registerDiscoverablePasskey('alice')"),
      );
      expect(aliceRegistered).toBe(true);

      const credsOnTab1 = await Effect.runPromise(driver.getVirtualCredentials!());
      expect(credsOnTab1).toHaveLength(1);
      expect(credsOnTab1[0]!.userName).toBe("alice");

      await Effect.runPromise(driver.switchToTab!(0));
      expect(await Effect.runPromise(driver.getVirtualCredentials!())).toHaveLength(0);

      // Closing tab 0 falls back to tab 1 and must re-point to tab 1's authenticator
      await Effect.runPromise(driver.closeTab!());
      const credsAfterClose = await Effect.runPromise(driver.getVirtualCredentials!());
      expect(credsAfterClose).toHaveLength(1);
      expect(credsAfterClose[0]!.userName).toBe("alice");

      // Flow 2 (hot-cache): must clear tab 1's authenticator (no unseen authenticator left behind!)
      await Effect.runPromise(driver.beginFlow!("flow-2"));
      expect(await Effect.runPromise(driver.getVirtualCredentials!())).toHaveLength(0);

      await Effect.runPromise(driver.openLink(`${baseUrl}/webauthn`));
      const bobRegistered = await Effect.runPromise(
        driver.evaluate<boolean>("window.registerDiscoverablePasskey('bob')"),
      );
      expect(bobRegistered).toBe(true);

      // Discoverable sign-in must pick Bob, never Alice
      const signedInUser = await Effect.runPromise(
        driver.evaluate<string | null>("window.signInDiscoverable()"),
      );
      expect(signedInUser).toBe("bob");
      const credsFlow2 = await Effect.runPromise(driver.getVirtualCredentials!());
      expect(credsFlow2).toHaveLength(1);
      expect(credsFlow2[0]!.userName).toBe("bob");

      // Flow 3: leaving an extra tab open at flow end must restore tab 0's authenticator on next beginFlow
      await Effect.runPromise(driver.beginFlow!("flow-3"));
      await Effect.runPromise(driver.openLink(`${baseUrl}/webauthn`));
      await Effect.runPromise(driver.newTab!(`${baseUrl}/webauthn`));
      await Effect.runPromise(driver.openLink(`${baseUrl}/webauthn`));
      expect(
        await Effect.runPromise(
          driver.evaluate<boolean>("window.registerDiscoverablePasskey('carol')"),
        ),
      ).toBe(true);
      expect(await Effect.runPromise(driver.getVirtualCredentials!())).toHaveLength(1);

      await Effect.runPromise(driver.beginFlow!("flow-4"));
      expect(await Effect.runPromise(driver.getVirtualCredentials!())).toHaveLength(0);
      await Effect.runPromise(driver.openLink(`${baseUrl}/webauthn`));
      expect(
        await Effect.runPromise(
          driver.evaluate<boolean>("window.registerDiscoverablePasskey('dave')"),
        ),
      ).toBe(true);
      expect(
        await Effect.runPromise(driver.evaluate<string | null>("window.signInDiscoverable()")),
      ).toBe("dave");
    } finally {
      await Effect.runPromise(driver.killApp(""));
    }
  });
});
