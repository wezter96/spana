import { ifDefined } from "../core/compact.js";
import { artifactResponse } from "./artifacts.js";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { serve } from "@hono/node-server";
import { onError } from "@orpc/server";
import { readFile, realpath, stat } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import { RPCHandler } from "@orpc/server/fetch";
import { ManagedRuntime, Layer } from "effect";
import { studioRouter } from "./api.js";
import { killActiveChildren } from "./routers/tests.js";
import type { StudioContext } from "./context.js";
import type { ProvConfig } from "../schemas/config.js";

export interface StudioOptions {
  port: number;
  open: boolean;
  config: ProvConfig;
  configPath?: string | undefined;
  runner?: boolean | undefined;

  staticDir?: string | undefined;
}

export function assertValidStudioPort(port: number): void {
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new RangeError(`Studio port must be an integer between 0 and 65535 (got ${port})`);
  }
}

export async function startStudio(options: StudioOptions) {
  const { port, open, config, staticDir } = options;
  assertValidStudioPort(port);
  let boundPort = port;
  const app = new Hono();

  const StudioLayer = Layer.empty;
  const runtime = ManagedRuntime.make(StudioLayer);

  const rpcHandler = new RPCHandler(studioRouter, {
    interceptors: [
      onError((error) => {
        console.error("[studio]", error);
      }),
    ],
  });

  app.use("/*", async (c, next) => {
    const host = c.req.header("host")?.toLowerCase();
    const origin = c.req.header("origin");
    if (host !== `localhost:${boundPort}` && host !== `127.0.0.1:${boundPort}`)
      return c.text("Forbidden", 403);
    if (origin && origin !== `http://${host}`) return c.text("Forbidden", 403);
    return next();
  });
  app.use(
    "/*",
    cors({
      origin: (origin) =>
        origin === `http://localhost:${boundPort}` || origin === `http://127.0.0.1:${boundPort}`
          ? origin
          : undefined,
      credentials: true,
    }),
  );

  // RPC handler must come BEFORE static files to handle /rpc/* paths
  const handleRpc = async (c: Context) => {
    const context: StudioContext = {
      runtime,
      config,
      ...ifDefined(options.configPath, (value) => ({ configPath: value })),
    };
    const result = await rpcHandler.handle(c.req.raw, {
      prefix: "/rpc",
      context,
    });
    if (result.matched) {
      return c.newResponse(result.response.body, result.response);
    }
    return c.notFound();
  };
  app.all("/rpc", handleRpc);
  app.all("/rpc/*", handleRpc);

  app.get("/artifacts/*", (c) =>
    artifactResponse(
      config.artifacts?.outputDir ?? "spana-output",
      c.req.path.slice("/artifacts/".length),
      c.req.header("range"),
    ),
  );

  if (staticDir) {
    const resolvedStaticDir = await realpath(resolve(staticDir));
    const mimeTypes: Record<string, string> = {
      ".html": "text/html",
      ".js": "application/javascript",
      ".css": "text/css",
      ".json": "application/json",
      ".png": "image/png",
      ".svg": "image/svg+xml",
      ".ico": "image/x-icon",
    };

    app.get("/*", async (c) => {
      const urlPath = c.req.path === "/" ? "/index.html" : c.req.path;
      const filePath = resolve(resolvedStaticDir, urlPath.replace(/^\/+/, ""));

      if (filePath === resolvedStaticDir || filePath.startsWith(resolvedStaticDir + sep)) {
        try {
          const resolvedFile = await realpath(filePath);
          if (
            resolvedFile !== resolvedStaticDir &&
            !resolvedFile.startsWith(resolvedStaticDir + sep)
          ) {
            throw new Error("outside static root");
          }
          const info = await stat(resolvedFile);
          if (info.isFile()) {
            const content = await readFile(resolvedFile);
            return c.body(content, 200, {
              "Content-Type": mimeTypes[extname(resolvedFile)] ?? "application/octet-stream",
            });
          }
        } catch {
          // Fall through to SPA fallback
        }
      }

      // SPA fallback: serve index.html for unmatched routes
      const indexPath = join(resolvedStaticDir, "index.html");
      const html = await readFile(indexPath);
      return c.body(html, 200, { "Content-Type": "text/html" });
    });
  }

  let resolveListening!: (port: number) => void;
  let rejectListening!: (error: Error) => void;
  const listening = new Promise<number>((resolvePromise, rejectPromise) => {
    resolveListening = resolvePromise;
    rejectListening = rejectPromise;
  });
  const server = serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, (info) => {
    resolveListening(info.port);
  });
  server.once("error", rejectListening);
  boundPort = await listening;

  const url = `http://127.0.0.1:${boundPort}/${options.runner ? "#runner" : ""}`;
  console.log(`\n  Spana Studio running at ${url}\n`);

  if (open) {
    const { execFile } = await import("node:child_process");

    let cmd = "xdg-open";
    let args = [url];
    if (process.platform === "darwin") {
      cmd = "open";
    } else if (process.platform === "win32") {
      cmd = "cmd";
      args = ["/c", "start", "", url];
    }
    execFile(cmd, args, (error) => {
      if (error) {
        console.warn(`[studio] Failed to open browser:`, error.message);
      }
    });
  }

  let shutdownStarted = false;
  const shutdown = async () => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    console.log("\n  Shutting down Spana Studio...\n");
    process.off("SIGTERM", exitAfterShutdown);
    process.off("SIGINT", exitAfterShutdown);
    killActiveChildren();
    if ("closeIdleConnections" in server) server.closeIdleConnections();
    await new Promise<void>((resolvePromise, rejectPromise) => {
      server.close((error) => (error ? rejectPromise(error) : resolvePromise()));
    });
    await runtime.dispose();
  };
  const exitAfterShutdown = () => {
    void shutdown().finally(() => process.exit(0));
  };

  process.on("SIGTERM", exitAfterShutdown);
  process.on("SIGINT", exitAfterShutdown);

  return { server, shutdown };
}
