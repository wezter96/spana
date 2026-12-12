// A small app with the costs of a real one: a 1.5 MB script bundle, slow API calls and a
// login. Used by run.ts to measure 0.22's speed features end to end through the CLI.
import http from "node:http";

const API_DELAY_MS = Number(process.env["BENCH_API_DELAY_MS"] ?? 150);
const LOGIN_DELAY_MS = Number(process.env["BENCH_LOGIN_DELAY_MS"] ?? 200);

// ~1.5 MB of real functions, so parse and compile cost something (and the V8 code cache helps).
const filler = Array.from(
  { length: 6000 },
  (_, i) =>
    `function f${i}(a){let s=0;for(let k=0;k<a.length;k++){s+=a.charCodeAt(k)*${i % 97};}return s.toString(36)+"${"x".repeat(150)}";}`,
).join("\n");

const APP_JS = `${filler}
const root = document.getElementById("root");
const loggedIn = () => document.cookie.includes("sid=") || localStorage.getItem("profile");
async function renderDashboard() {
  root.innerHTML = '<h1>Loading</h1>';
  const items = await (await fetch("/api/items")).json();
  root.innerHTML = '<h1 data-testid="dash">Dashboard</h1><ul>' +
    items.map((it) => '<li><button data-testid="item-' + it.id + '">' + it.name + '</button></li>').join("") +
    '</ul><p data-testid="detail"></p>';
  for (const b of root.querySelectorAll("button")) {
    b.addEventListener("click", async () => {
      const d = await (await fetch("/api/items/" + b.dataset.testid.slice(5))).json();
      document.querySelector('[data-testid="detail"]').textContent = "Detail " + d.name;
    });
  }
}
function renderLogin() {
  root.innerHTML = '<h1>Sign in</h1><input data-testid="user" placeholder="User">' +
    '<input data-testid="pass" type="password" placeholder="Password">' +
    '<button data-testid="signin">Sign in</button>';
  root.querySelector('[data-testid="signin"]').addEventListener("click", async () => {
    const r = await fetch("/api/login", { method: "POST", body: JSON.stringify({
      user: root.querySelector('[data-testid="user"]').value,
      pass: root.querySelector('[data-testid="pass"]').value }) });
    if (r.ok) { localStorage.setItem("profile", JSON.stringify(await r.json())); renderDashboard(); }
  });
}
loggedIn() ? renderDashboard() : renderLogin();
`;

const items = Array.from({ length: 50 }, (_, i) => ({ id: i, name: `Item ${i}` }));

export function startBenchServer(port = 0): Promise<{ url: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const later = (ms: number, fn: () => void) => setTimeout(fn, ms);
    if (path === "/app.js") {
      res.writeHead(200, { "content-type": "text/javascript", "cache-control": "max-age=3600" });
      res.end(APP_JS);
      return;
    }
    if (path === "/api/login" && req.method === "POST") {
      later(LOGIN_DELAY_MS, () => {
        res.writeHead(200, { "content-type": "application/json", "set-cookie": "sid=abc; Path=/" });
        res.end(JSON.stringify({ name: "Ada" }));
      });
      return;
    }
    if (path === "/api/items") {
      later(API_DELAY_MS, () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(items));
      });
      return;
    }
    if (path.startsWith("/api/items/")) {
      later(API_DELAY_MS, () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(items[Number(path.slice(11))] ?? {}));
      });
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      '<!doctype html><html><body><div id="root"></div><script src="/app.js"></script></body></html>',
    );
  });
  return new Promise((resolve) =>
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");
      resolve({ url: `http://127.0.0.1:${addr.port}`, close: () => server.close() });
    }),
  );
}
