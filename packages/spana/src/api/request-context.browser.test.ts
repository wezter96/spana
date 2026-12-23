import { afterAll, beforeAll, describe, expect as bunExpect, test } from "bun:test";
import {
  byRole,
  createCdpApp,
  launchDirectCdpBrowser,
  type DirectCdpBrowserHandle,
} from "../index.js";

function parseSessionCookie(header: string | null): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith("session=")) {
      return trimmed.slice("session=".length);
    }
  }
  return undefined;
}

describe("app.request shared browser auth (Direct CDP Chromium)", () => {
  let server: ReturnType<typeof Bun.serve>;
  let browser: DirectCdpBrowserHandle;
  let baseUrl = "";

  beforeAll(async () => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const session = parseSessionCookie(req.headers.get("cookie"));

        if (url.pathname === "/api/login" && req.method === "POST") {
          const body = await req.json();
          const user =
            body && typeof body === "object" && "user" in body && typeof body.user === "string"
              ? body.user
              : "unknown";
          const headers = new Headers({ "content-type": "application/json" });
          headers.append("set-cookie", `session=abc-${user}; HttpOnly; Path=/`);
          return new Response(JSON.stringify({ ok: true, user }), {
            status: 200,
            headers: [...headers],
          });
        }

        if (url.pathname === "/api/me") {
          if (!session) {
            return Response.json({ error: "unauthorized" }, { status: 401 });
          }
          const user = session.startsWith("abc-") ? session.slice(4) : session;
          return Response.json({ user });
        }

        if (url.pathname === "/protected") {
          if (!session) {
            return new Response("<!doctype html><body><h1>Please Sign In</h1></body>", {
              status: 401,
              headers: { "content-type": "text/html" },
            });
          }
          const user = session.startsWith("abc-") ? session.slice(4) : session;
          return new Response(`<!doctype html><body><h1>Welcome ${user}</h1></body>`, {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        }

        if (url.pathname === "/login-page") {
          return new Response(
            `<!doctype html><body>
              <button id="login-btn">Sign in as alice</button>
              <div id="status">signed-out</div>
              <script>
                document.getElementById("login-btn").addEventListener("click", async () => {
                  const res = await fetch("/api/login", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ user: "alice" }),
                  });
                  if (res.ok) document.getElementById("status").textContent = "signed-in";
                });
              </script>
            </body>`,
            { status: 200, headers: { "content-type": "text/html" } },
          );
        }

        return new Response("not found", { status: 404 });
      },
    });
    baseUrl = server.url.origin;
    browser = await launchDirectCdpBrowser({ headless: true });
  });

  afterAll(async () => {
    await browser.close();
    await server.stop(true);
  });

  test("Test A: API login Set-Cookie authenticates subsequent browser navigation without UI login", async () => {
    const session = await createCdpApp({ browser, baseUrl });
    try {
      const loginRes = await session.app.request.post<{ ok: boolean; user: string }>("/api/login", {
        data: { user: "alice" },
      });
      bunExpect(loginRes.ok).toBe(true);
      bunExpect(loginRes.status).toBe(200);
      bunExpect(loginRes.headers()["set-cookie"]).toContain("session=abc-alice");
      bunExpect(await loginRes.json()).toEqual({ ok: true, user: "alice" });

      await session.app.openLink("/protected");
      await session.expect(byRole("heading", { name: "Welcome alice" })).toBeVisible();
    } finally {
      await session.close();
    }
  });

  test("Test B: Browser login cookie is automatically sent by app.request.get('/api/me')", async () => {
    const session = await createCdpApp({ browser, baseUrl });
    try {
      await session.app.openLink("/login-page");
      await session.app.tap(byRole("button", { name: "Sign in as alice" }));
      await session.app.waitForFunction(
        "document.getElementById('status')?.textContent === 'signed-in'",
      );

      const meRes = await session.app.request.get<{ user: string }>("/api/me");
      bunExpect(meRes.ok).toBe(true);
      bunExpect(meRes.status).toBe(200);
      bunExpect(await meRes.json()).toEqual({ user: "alice" });

      const state = await session.app.request.storageState();
      bunExpect(state.cookies.some((c) => c.name === "session" && c.value === "abc-alice")).toBe(
        true,
      );
    } finally {
      await session.close();
    }
  });
});
