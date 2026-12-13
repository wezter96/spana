// Static pages for the micro-benchmark (run.ts). No network beyond this server, no app code.
import http, { type IncomingMessage, type ServerResponse } from "node:http";

const rows = (n: number) =>
  Array.from(
    { length: n },
    (_, i) =>
      `<li><a href="#r${i}">Row ${i}</a> <span class="meta">meta ${i}</span> <button aria-label="Pin row ${i}">*</button></li>`,
  ).join("");

const page = (title: string, body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>
<style>body{font-family:sans-serif;margin:16px} li{padding:2px 0}</style></head>
<body><header><nav><a href="/p/0">Home</a></nav></header><main>${body}</main></body></html>`;

function renderBusyPage(): string {
  // A page that keeps the network busy: polling every 250 ms and an open event stream.
  return page(
    "Busy",
    `<h1>Busy</h1><button id="inc">Add one</button><output id="out">0</output><ul>${rows(300)}</ul>
<script>new EventSource("/api/stream");setInterval(()=>fetch("/api/poll"),250);
let n=0;document.getElementById("inc").addEventListener("click",()=>{fetch("/api/poll").then(()=>{document.getElementById("out").textContent=String(++n)})});</script>`,
  );
}

function renderRolesPage(): string {
  // A large app page: 300 rows of named buttons in styled, nested markup.
  const items = Array.from(
    { length: 300 },
    (_, i) =>
      `<li class="row"><div style="display:flex;gap:4px"><span><b>Item</b> ${i}</span><button data-n="${i}"><span class="icon">+</span> Add <span class="sr">item ${i}</span></button><a href="#e${i}" role="button">Edit ${i}</a></div></li>`,
  ).join("");
  return page(
    "Roles",
    `<h1>Roles</h1><output id="last">-</output><ul>${items}</ul>
<script>document.addEventListener("click",(e)=>{const b=e.target.closest("button");if(b)document.getElementById("last").textContent=b.dataset.n});</script>`,
  );
}

function renderEditorPage(hostPort: string | undefined): string {
  // An editor page with a cross-site iframe (localhost vs 127.0.0.1: an out-of-process frame).
  return page(
    "Editor",
    `<h1 id="title">Editor</h1><button id="save">Save</button><output id="saved">0</output>
<iframe id="ed" src="http://localhost:${hostPort}/editor-frame" style="width:600px;height:300px"></iframe>
<script>let s=0;document.getElementById("save").addEventListener("click",()=>{document.getElementById("saved").textContent=String(++s)});</script>`,
  );
}

function renderSiblingPage(hostPort: string | undefined): string {
  // The 0.22 report's editor setup: an iframe from a sibling origin of the same site
  // (host.app.localhost -> frame.app.localhost), kept in the page's process by Chrome.
  return page(
    "Sibling",
    `<h1 id="title">Editor</h1><button id="save">Save</button><output id="saved">0</output>
<iframe id="ed" src="http://frame.app.localhost:${hostPort}/editor-frame" style="width:600px;height:300px"></iframe>
<script>let s=0;document.getElementById("save").addEventListener("click",()=>{document.getElementById("saved").textContent=String(++s)});</script>`,
  );
}

function renderHelpersPage(): string {
  // The 0.25 report's slow group: an editor with same-site iframes and a live push stream.
  return page(
    "Helpers",
    `<h1 id="title">Editor</h1><button id="save" data-state="idle">Save</button><output id="saved">0</output>
<ul>${rows(200)}</ul>
${Array.from({ length: 8 }, (_, i) => `<iframe id="ed${i + 1}" src="/editor-frame" style="width:300px;height:120px"></iframe>`).join("")}
<script>new EventSource("/api/stream");let s=0;document.getElementById("save").addEventListener("click",()=>{document.getElementById("saved").textContent=String(++s)});</script>`,
  );
}

function renderOriginsPage(hostPort: string | undefined): string {
  // A product that calls an API, auth, assets... on 12 origins of one site.
  return page(
    "Origins",
    `<h1 id="title">Origins</h1><button id="save">Save</button><output id="saved">0</output>
<script>Promise.all(Array.from({length:12},(_, i)=>fetch("http://o"+i+".app.localhost:${hostPort}/api/poll"))).then(()=>{document.getElementById("title").dataset.ready="1"});
let s=0;document.getElementById("save").addEventListener("click",()=>{document.getElementById("saved").textContent=String(++s)});</script>`,
  );
}

function renderManyFramesPage(): string {
  return page(
    "Frames",
    `<h1 id="title">Frames</h1>${Array.from({ length: 30 }, (_, i) => `<iframe id="f${i}" src="/editor-frame" style="width:200px;height:80px"></iframe>`).join("")}`,
  );
}

function renderNoisyPage(): string {
  // A busy app: 20 requests/s, 50 console lines/s, a push stream, DOM churn.
  return page(
    "Noisy",
    `<h1 id="title">Noisy</h1><div id="churn"></div>
<script>new EventSource("/api/stream");setInterval(()=>fetch("/api/poll"),50);
setInterval(()=>{console.log("tick", {a: Math.random(), list: Array.from({length: 20}, (_, i) => i)});},20);
setInterval(()=>{document.getElementById("churn").textContent=String(Math.random())},16);</script>`,
  );
}

function renderEditorFramePage(): string {
  return page(
    "Frame",
    `<input id="name"><button id="apply">Apply</button><output id="applied">0</output>
<script>let a=0;document.getElementById("apply").addEventListener("click",()=>{document.getElementById("applied").textContent=String(++a)});</script>`,
  );
}

function renderClickPage(): string {
  return page(
    "Click",
    `<h1>Counter</h1><button id="inc">Add one</button><output id="out">0</output><ul>${rows(300)}</ul>
<script>let n=0;document.getElementById("inc").addEventListener("click",()=>{setTimeout(()=>{document.getElementById("out").textContent=String(++n)},10)});</script>`,
  );
}

const STATIC_HTML_ROUTES = new Map<string, () => string>([
  ["/busy", renderBusyPage],
  ["/roles", renderRolesPage],
  ["/helpers", renderHelpersPage],
  ["/manyframes", renderManyFramesPage],
  ["/noisy", renderNoisyPage],
  ["/editor-frame", renderEditorFramePage],
  ["/click", renderClickPage],
]);

const HOST_PORT_ROUTES = new Map<string, (hostPort: string | undefined) => string>([
  ["/editor", renderEditorPage],
  ["/sibling", renderSiblingPage],
  ["/origins", renderOriginsPage],
]);

function handleApiRoute(pathname: string, req: IncomingMessage, res: ServerResponse): boolean {
  if (pathname === "/api/poll") {
    setTimeout(() => {
      res.writeHead(200, {
        "content-type": "application/json",
        "access-control-allow-origin": "*",
      });
      res.end('{"ok":true}');
    }, 40);
    return true;
  }
  if (pathname === "/api/stream") {
    // Server-sent events that never end, like a live-update channel.
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const timer = setInterval(() => res.write("data: tick\n\n"), 500);
    req.on("close", () => clearInterval(timer));
    return true;
  }
  return false;
}

function renderHtmlRoute(pathname: string, hostPort: string | undefined): string {
  if (pathname.startsWith("/p/")) {
    const n = pathname.slice(3);
    return page(`Page ${n}`, `<h1>Page ${n}</h1><ul>${rows(200)}</ul>`);
  }
  const staticHandler = STATIC_HTML_ROUTES.get(pathname);
  if (staticHandler) return staticHandler();
  const hostPortHandler = HOST_PORT_ROUTES.get(pathname);
  if (hostPortHandler) return hostPortHandler(hostPort);
  return page("Home", `<h1>Home</h1><ul>${rows(500)}</ul>`);
}

function handleRequest(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? "/", "http://x");
  if (handleApiRoute(url.pathname, req, res)) return;
  const hostPort = (req.headers.host ?? "").split(":")[1];
  const html = renderHtmlRoute(url.pathname, hostPort);
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(html);
}

export function startMicroServer(port = 0) {
  const server = http.createServer(handleRequest);
  return new Promise<{ url: string; close: () => void }>((resolve, reject) =>
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Micro benchmark server failed to bind a TCP port"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => server.close(),
      });
    }),
  );
}
