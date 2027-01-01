import { createServer } from "node:net";

const allocated = new Set<number>();

function isTcpPort(port: number): boolean {
  return Number.isInteger(port) && port > 0 && port < 65_536;
}

/** Probe the OS TCP stack to verify a port is genuinely bindable on `host`. */
export async function isPortAvailable(port: number, host = "127.0.0.1"): Promise<boolean> {
  if (!isTcpPort(port)) return false;
  return new Promise<boolean>((resolve) => {
    const server = createServer();
    server.unref();
    server.once("error", () => {
      resolve(false);
    });
    server.once("listening", () => {
      server.close(() => resolve(true));
    });
    server.listen(port, host);
  });
}

/** Fail loudly if an explicitly requested port is already bound by another process. */
export async function assertPortAvailable(
  port: number,
  label = "daemon",
  host = "127.0.0.1",
): Promise<void> {
  const free = await isPortAvailable(port, host);
  if (!free) {
    throw new Error(
      `Port clash: ${host}:${port} is already in use (cannot start ${label}). ` +
        `Stop the conflicting process or let Spana auto-assign a free port.`,
    );
  }
}

/**
 * Allocate a genuinely free OS TCP port (safe across concurrent OS processes!),
 * starting near `preferredBase` and falling back to an OS ephemeral port (`0`).
 */
export async function allocateFreePort(
  preferredBase = 9322,
  maxAttempts = 128,
  host = "127.0.0.1",
): Promise<number> {
  for (let offset = 0; offset < maxAttempts; offset++) {
    const candidate = preferredBase + offset;
    if (!isTcpPort(candidate) || allocated.has(candidate)) continue;
    // Reserve before the probe so parallel callers in this process never share a port.
    allocated.add(candidate);
    const available = await isPortAvailable(candidate, host).catch(() => false);
    if (available) return candidate;
    allocated.delete(candidate);
  }

  // Fallback: ask the OS kernel for any free ephemeral port
  const ephemeral = await new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.once("listening", () => {
      const addr = server.address();
      const port = addr && typeof addr !== "string" ? addr.port : 0;
      server.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error("OS failed to allocate an ephemeral TCP port"));
      });
    });
    server.listen(0, host);
  });
  allocated.add(ephemeral);
  return ephemeral;
}

/** Release a port back to the pool */
export function releasePort(port: number): void {
  allocated.delete(port);
}

/** Reset all state (for testing) */
export function resetAllocator(): void {
  allocated.clear();
}
