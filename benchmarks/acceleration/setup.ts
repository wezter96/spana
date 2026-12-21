// Run with Bun after building packages/spana. No external accounts or application needed.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const dist = resolve(import.meta.dir, "../../packages/spana/dist");
const cwd = mkdtempSync(join(tmpdir(), "spana-setup-"));
let delay = 0;
let setups = 0;
let dirty = false;
let broken = false;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    const headers = { "Content-Type": "text/html", "Cache-Control": "no-store" };
    if (path === "/setup/a" || path === "/setup/b") {
      setups++;
      if (req.headers.has("cookie")) dirty = true;
      await Bun.sleep(delay);
      const id = path.slice(-1);
      return new Response(
        `<script>
        if (localStorage.length || sessionStorage.length) throw Error("Dirty setup storage");
        else {
          localStorage.id="${id}";
          sessionStorage.id="${id}";
          location.replace("/home");
        }
      </script>`,
        { headers: { ...headers, "Set-Cookie": `id=${id}; Path=/; HttpOnly` } },
      );
    }
    if (path !== "/home") return new Response("", { status: 404 });
    const id = /^id=([ab])$/.exec(req.headers.get("cookie") ?? "")?.[1] ?? "missing";
    return new Response(
      `<button data-testid="account" onclick="localStorage.dirty='1';sessionStorage.dirty='1';this.textContent='${broken ? "broken" : "saved"}'"></button>
    <script>document.querySelector("button").textContent = [ "${id}",localStorage.id,sessionStorage.id,localStorage.dirty || sessionStorage.dirty || "clean" ].join("-")</script>`,
      { headers },
    );
  },
});
const extended = process.argv.includes("--extended");
const names = Array.from({ length: extended ? 48 : 12 }, (_, i) => "account-" + i);
const rows: Array<{
  isolation: string;
  delay: number;
  reuse: boolean;
  negative: boolean;
  flows: number;
  setups: number;
  wallMs: number;
}> = [];
async function trial(isolation: string, reuse: boolean, negative = false) {
  setups = 0;
  dirty = false;
  broken = negative;
  const ids = negative ? names.slice(0, 4) : names;
  writeFileSync(
    join(cwd, "setup.flow.ts"),
    `
    import {flow} from ${JSON.stringify(join(dist, "index.js"))};
    export default ${JSON.stringify(ids)}.map((name,i)=>flow(name,{autoLaunch:false},async({app,expect})=>{
      const id=i%2?"b":"a";
      const check=()=>expect({testID:"account"}).toHaveText([id,id,id,"clean"].join("-"));
      const setup=async()=>{await app.openLink("${server.url}setup/"+id);await check()};
      if (${reuse}) await app.snapshot("account-"+id,setup,{validate:check});
      else await setup();
      await check();
      await app.tap({testID:"account"});
      await expect({testID:"account"}).toHaveText("saved");
    }));
  `,
  );
  const start = performance.now();
  const child = Bun.spawn(
    ["bun", join(dist, "cli.js"), "test", "--workers", "1", "--reporter", "json"],
    { cwd, stdout: "pipe", stderr: "pipe" },
  );
  const [out, err, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const wallMs = Math.round(performance.now() - start);
  const done = out
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l))
    .filter((e) => ["flowPass", "flowFail"].includes(e.event));
  if (
    dirty ||
    setups !== (reuse ? 2 : ids.length) ||
    exit !== (negative ? 1 : 0) ||
    done.length !== ids.length ||
    ids.some(
      (name) =>
        !done.some(
          (e) =>
            e.name === name &&
            (negative
              ? e.event === "flowFail" && JSON.stringify(e).includes("broken")
              : e.event === "flowPass"),
        ),
    )
  )
    throw Error(
      JSON.stringify({
        dirty,
        setups,
        exit,
        done: done.slice(0, 2),
        err: err.slice(-500),
        output: out.slice(-500),
      }),
    );
  const row = { isolation, delay, reuse, negative, flows: ids.length, setups, wallMs };
  console.error(row);
  rows.push(row);
}
try {
  for (const isolation of extended ? ["hot-cache"] : ["fresh", "hot-cache"]) {
    writeFileSync(
      join(cwd, "spana.config.ts"),
      `export default {apps:{web:{url:"${server.url}"}},platforms:["web"],flowDir:".",execution:{web:{engine:"cdp",warmBrowser:false,freshContextPerFlow:true,contextIsolation:"${isolation}"}},defaults:{retries:0,waitTimeout:500}}`,
    );
    delay = 0;
    for (const reuse of [false, true]) await trial(isolation, reuse, true);
    for (delay of extended ? [500] : [0, 250])
      for (const reuse of extended
        ? [false, true, true, false]
        : [false, true, true, false, false, true])
        await trial(isolation, reuse);
  }
  console.log(JSON.stringify(rows, null, 2));
} finally {
  await server.stop(true);
  rmSync(cwd, { recursive: true, force: true });
}
