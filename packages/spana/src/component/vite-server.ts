import http from "node:http";
import { rmSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import {
  dirname,
  extname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
  win32,
} from "node:path";
import { pathToFileURL } from "node:url";
import { Predicate } from "effect";
import { DriverError } from "../errors.js";

const HARNESS_PATH = "/@spana-ct/harness.html";
const MOUNT_PATH = "/@spana-ct/mount.js";
const INLINE_PREFIX = "/@spana-ct/inline/";

export const harnessPath = (id: string): string => `${HARNESS_PATH}?id=${id}`;
export const mountPath = (id: string): string => `${MOUNT_PATH}?id=${id}`;
export const inlinePath = (id: string, lang: string): string => `${INLINE_PREFIX}${id}.${lang}`;

/** What the server sends for one mount. */
export interface ComponentEntry {
  readonly html: string;
  readonly module: string;
  /** Inline component source, served at `inlinePath(id, lang)`. */
  readonly inline?: { readonly lang: string; readonly source: string };
}

export interface ComponentServerOptions {
  /** Project root: Vite and the framework packages are resolved from here. */
  readonly rootDir: string;
  /** Inline Vite config, a Vite config file path, or `false` to serve plain ESM without Vite. */
  readonly viteConfig?: Record<string, unknown> | string | false | undefined;
}

export interface ComponentServer {
  /** `http://127.0.0.1:<port>` */
  readonly origin: string;
  /** `vite` compiles TSX/Vue/Svelte; `static` serves files from `rootDir` as they are. */
  readonly mode: "vite" | "static";
  readonly rootDir: string;
  /** URL path the browser imports an absolute file path from. */
  fileUrl(absolutePath: string): string;
  register(id: string, entry: ComponentEntry): void;
  dispose(): Promise<void>;
}

type Next = () => void;

interface ViteDevServer {
  middlewares: (req: http.IncomingMessage, res: http.ServerResponse, next: Next) => void;
  transformIndexHtml(url: string, html: string): Promise<string>;
  close(): Promise<void>;
}

interface ViteModule {
  createServer(config: Record<string, unknown>): Promise<unknown>;
  mergeConfig(defaults: Record<string, unknown>, overrides: Record<string, unknown>): unknown;
}

function isViteModule(value: unknown): value is ViteModule {
  return (
    Predicate.hasProperty(value, "createServer") &&
    typeof value.createServer === "function" &&
    Predicate.hasProperty(value, "mergeConfig") &&
    typeof value.mergeConfig === "function"
  );
}

function isViteDevServer(value: unknown): value is ViteDevServer {
  return (
    Predicate.hasProperty(value, "middlewares") &&
    typeof value.middlewares === "function" &&
    Predicate.hasProperty(value, "transformIndexHtml") &&
    typeof value.transformIndexHtml === "function" &&
    Predicate.hasProperty(value, "close") &&
    typeof value.close === "function"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** `require.resolve` from `rootDir`, or `undefined` when the package is not installed there. */
function resolveFromRoot(rootDir: string, specifier: string): string | undefined {
  try {
    return createRequire(join(rootDir, "package.json")).resolve(specifier);
  } catch {
    return undefined;
  }
}

/** Major version of a package installed in `rootDir`, or `undefined`. */
export async function packageMajor(rootDir: string, name: string): Promise<number | undefined> {
  const path = resolveFromRoot(rootDir, `${name}/package.json`);
  if (!path) return undefined;
  const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
  const version = isRecord(parsed) && typeof parsed.version === "string" ? parsed.version : "";
  const major = Number.parseInt(version, 10);
  return Number.isFinite(major) ? major : undefined;
}

// Vite is the user's dependency, so it is resolved from their project, never from spana.
async function loadVite(rootDir: string): Promise<ViteModule | undefined> {
  const path = resolveFromRoot(rootDir, "vite");
  if (!path) return undefined;
  const mod: unknown = await import(pathToFileURL(path).href);
  return isViteModule(mod) ? mod : undefined;
}

const WINDOWS_PATH = /^(?:[a-z]:[\\/]|\\\\)/i;

/**
 * The URL Vite serves `filePath` at: root-relative inside `rootDir`, `/@fs/<absolute>` outside it.
 * Windows drive (`C:\repo\x.tsx`) and UNC (`\\host\share\x.tsx`) paths work on every OS.
 */
export function toViteImportPath(filePath: string, rootDir: string): string {
  const windows = WINDOWS_PATH.test(filePath) || WINDOWS_PATH.test(rootDir);
  const paths = windows ? win32 : posix;
  const slashed = (path: string) => (windows ? path.replaceAll("\\", "/") : path);
  const absolute = paths.resolve(rootDir, filePath);
  const rel = paths.relative(paths.resolve(rootDir), absolute);
  if (rel && !rel.startsWith("..") && !paths.isAbsolute(rel)) return `/${slashed(rel)}`;
  // `/@fs/` + `/abs` → `/@fs/abs`; a UNC `//host/share` keeps both slashes (Vite slices the prefix only).
  return `/@fs/${slashed(absolute).replace(/^\/(?!\/)/, "")}`;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Predicate.hasProperty(error, "code") && error.code === "EPERM";
  }
}

/**
 * Vite's dep optimizer cache is not safe to share between processes. The first process to lock
 * `node_modules/.vite-spana-ct` uses it (kept across runs); a parallel one gets a private
 * `.vite-spana-ct-<pid>`, removed on release.
 */
export async function claimViteCacheDir(
  rootDir: string,
): Promise<{ readonly cacheDir: string; release(): Promise<void> }> {
  const shared = join(rootDir, "node_modules/.vite-spana-ct");
  const lock = `${shared}.lock`;
  await mkdir(dirname(lock), { recursive: true });
  const claimed = await writeFile(lock, String(process.pid), { flag: "wx" }).then(
    () => true,
    () => false,
  );
  if (claimed) {
    const onExit = () => rmSync(lock, { force: true });
    process.once("exit", onExit);
    return {
      cacheDir: shared,
      release: async () => {
        process.off("exit", onExit);
        await rm(lock, { force: true });
      },
    };
  }
  const owner = Number.parseInt(await readFile(lock, "utf8").catch(() => ""), 10);
  // A crashed run's lock: clear it for the next run, but stay private now (no claim race).
  if (!isProcessAlive(owner)) await rm(lock, { force: true });
  const own = `${shared}-${process.pid}`;
  return { cacheDir: own, release: () => rm(own, { recursive: true, force: true }) };
}

// Pre-bundled up front: a dependency found mid-test makes Vite re-optimize and reload the page.
const OPTIMIZE_CANDIDATES = [
  "react",
  "react-dom",
  "react-dom/client",
  "react/jsx-runtime",
  "react/jsx-dev-runtime",
  "vue",
  "@angular/core",
  "@angular/platform-browser",
];

function spanaVitePlugin(entries: Map<string, ComponentEntry>) {
  const load = (id: string): string | undefined => {
    const url = new URL(id, "http://spana.local");
    if (url.pathname === MOUNT_PATH) return entries.get(url.searchParams.get("id") ?? "")?.module;
    if (!url.pathname.startsWith(INLINE_PREFIX)) return undefined;
    const name = url.pathname.slice(INLINE_PREFIX.length);
    return entries.get(name.slice(0, name.indexOf(".")))?.inline?.source;
  };
  return {
    name: "spana-component-testing",
    enforce: "pre",
    resolveId: (id: string) => (id.startsWith("/@spana-ct/") ? id : undefined),
    load,
  };
}

async function createViteServer(
  vite: ViteModule,
  options: ComponentServerOptions,
  entries: Map<string, ComponentEntry>,
  cacheDir: string,
): Promise<ViteDevServer> {
  const { rootDir, viteConfig } = options;
  const defaults: Record<string, unknown> = {
    root: rootDir,
    configFile: typeof viteConfig === "string" ? resolve(rootDir, viteConfig) : false,
    logLevel: "warn",
    appType: "custom",
    // Own cache: a different optimizeDeps set must not invalidate the project's dev server cache.
    cacheDir,
    // No HMR socket, no watcher: nothing reloads the page mid-test or keeps the process alive.
    // No CORS: other origins must not read project files through this server.
    server: { middlewareMode: true, hmr: false, ws: false, watch: null, cors: false },
    resolve: { dedupe: ["react", "react-dom", "vue", "svelte", "@angular/core"] },
    optimizeDeps: {
      entries: [],
      include: OPTIMIZE_CANDIDATES.filter((name) => resolveFromRoot(rootDir, name)),
    },
    plugins: [spanaVitePlugin(entries)],
  };
  const merged = isRecord(viteConfig) ? vite.mergeConfig(defaults, viteConfig) : defaults;
  const server = await vite.createServer(isRecord(merged) ? merged : defaults);
  if (!isViteDevServer(server)) {
    throw new DriverError({ message: "Vite createServer() returned an unexpected dev server." });
  }
  return server;
}

const CONTENT_TYPES: Record<string, string> = {
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".html": "text/html",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};

function send(res: http.ServerResponse, status: number, type: string, body: string | Buffer) {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
}

/** A file under `rootDir`, or `undefined` for anything outside it or missing. */
async function readRootFile(rootDir: string, pathname: string): Promise<Buffer | undefined> {
  let decodedPathname: string;
  try {
    decodedPathname = decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
  const path = resolve(rootDir, `.${decodedPathname}`);
  const rel = relative(rootDir, path);
  if (rel.startsWith("..") || isAbsolute(rel)) return undefined;
  const info = await stat(path).catch(() => undefined);
  return info?.isFile() ? readFile(path) : undefined;
}

function createHandler(
  options: ComponentServerOptions,
  entries: Map<string, ComponentEntry>,
  vite: ViteDevServer | undefined,
) {
  return async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const rawUrl = req.url ?? "/";
    const url = new URL(rawUrl, "http://spana.local");
    const entry = entries.get(url.searchParams.get("id") ?? "");
    if (url.pathname === HARNESS_PATH) {
      if (!entry) return send(res, 404, "text/plain", "unknown component");
      const html = vite ? await vite.transformIndexHtml(rawUrl, entry.html) : entry.html;
      return send(res, 200, "text/html", html);
    }
    if (vite) return vite.middlewares(req, res, () => send(res, 404, "text/plain", "not found"));
    if (url.pathname === MOUNT_PATH) {
      return entry
        ? send(res, 200, "text/javascript", entry.module)
        : send(res, 404, "text/plain", "unknown component");
    }
    if (url.pathname.startsWith(INLINE_PREFIX)) {
      const name = url.pathname.slice(INLINE_PREFIX.length);
      const source = entries.get(name.slice(0, name.indexOf(".")))?.inline?.source;
      return source === undefined
        ? send(res, 404, "text/plain", "unknown component")
        : send(res, 200, "text/javascript", source);
    }
    const body = await readRootFile(options.rootDir, url.pathname);
    if (!body) return send(res, 404, "text/plain", "not found");
    return send(res, 200, CONTENT_TYPES[extname(url.pathname)] ?? "application/octet-stream", body);
  };
}

/**
 * Start a component server on 127.0.0.1. With Vite installed in `rootDir` (and `viteConfig`
 * not `false`) Vite compiles the components; otherwise files under `rootDir` are served as
 * plain ESM. The caller owns it: call `dispose()` when done.
 */
export async function startComponentServer(
  options: ComponentServerOptions,
): Promise<ComponentServer> {
  const rootDir = resolve(options.rootDir);
  const resolved = { ...options, rootDir };
  const entries = new Map<string, ComponentEntry>();
  const viteModule = options.viteConfig === false ? undefined : await loadVite(rootDir);
  const cache = viteModule ? await claimViteCacheDir(rootDir) : undefined;
  const vite =
    viteModule && cache
      ? await createViteServer(viteModule, resolved, entries, cache.cacheDir).catch(
          async (error: unknown) => {
            await cache.release();
            throw error;
          },
        )
      : undefined;
  const closeVite = async () => {
    await vite?.close();
    await cache?.release();
  };
  const handler = createHandler(resolved, entries, vite);
  const server = http.createServer((req, res) => {
    // DNS rebinding guard: only loopback Host headers reach project files.
    const address = server.address();
    const port = address && typeof address !== "string" ? address.port : -1;
    const host = req.headers.host ?? "";
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      send(res, 403, "text/plain", "forbidden host");
    } else {
      handler(req, res).catch((error: unknown) => {
        if (!res.headersSent) send(res, 500, "text/plain", String(error));
      });
    }
  });
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => done());
  });
  // Shared servers must not keep a test process alive.
  server.unref();
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    await closeVite();
    throw new DriverError({ message: "Component server failed to bind a TCP port." });
  }
  return {
    origin: `http://127.0.0.1:${address.port}`,
    mode: vite ? "vite" : "static",
    rootDir,
    fileUrl: (absolutePath) => {
      if (vite) return toViteImportPath(absolutePath, rootDir);
      const rel = relative(rootDir, absolutePath);
      if (rel.startsWith("..") || isAbsolute(rel)) {
        throw new DriverError({
          message: `${absolutePath} is outside rootDir ${rootDir}; without Vite only files under rootDir are served.`,
        });
      }
      return `/${rel.split(sep).join("/")}`;
    },
    register: (id, entry) => {
      entries.set(id, entry);
    },
    dispose: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      await closeVite();
    },
  };
}

const shared = new Map<string, Promise<ComponentServer>>();

/** One server per `rootDir` + Vite config, shared by every mount in the process. */
export function sharedComponentServer(options: ComponentServerOptions): Promise<ComponentServer> {
  const key = `${resolve(options.rootDir)}\0${JSON.stringify(options.viteConfig ?? null)}`;
  const existing = shared.get(key);
  if (existing) return existing;
  const started = startComponentServer(options);
  shared.set(key, started);
  started.catch(() => shared.delete(key));
  return started;
}

/** Dispose every shared component server (e.g. in `hooks.afterWorker` or `afterAll`). */
export async function disposeComponentServers(): Promise<void> {
  const servers = [...shared.values()];
  shared.clear();
  await Promise.all(
    servers.map((started) =>
      started.then(
        (server) => server.dispose(),
        () => {},
      ),
    ),
  );
}
