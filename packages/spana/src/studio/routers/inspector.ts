import * as z from "zod";
import { publicProcedure } from "../procedures.js";
import { connect, type Session, type ConnectOptions } from "../../agent/session.js";
import type { Platform } from "../../schemas/selector.js";
import type { ProvConfig } from "../../schemas/config.js";

function sessionKey(platform: string, deviceId?: string): string {
  return `${platform}:${deviceId ?? "default"}`;
}

function connectOptsFromConfig(
  platform: Platform,
  config: ProvConfig,
  deviceId?: string,
): ConnectOptions {
  const opts: ConnectOptions = { platform, device: deviceId };
  if (platform === "web") {
    const rawUrl = config.apps?.web?.url;
    opts.baseUrl =
      typeof rawUrl === "function"
        ? rawUrl({ workerIndex: 0, parallelIndex: 0 })
        : (rawUrl ?? "http://localhost:3000");
    opts.browser = config.execution?.web?.browser;
    opts.storageState = config.execution?.web?.storageState;
    opts.headless = false; // Studio needs visible browser for screenshots
  } else if (platform === "android") {
    opts.packageName = config.apps?.android?.packageName ?? "";
  } else if (platform === "ios") {
    opts.bundleId = config.apps?.ios?.bundleId ?? "";
  }
  return opts;
}

type ConnectSession = (opts: ConnectOptions) => Promise<Session>;

export class InspectorSessionManager {
  private readonly sessions = new Map<string, Session>();
  private readonly connectInFlight = new Map<string, Promise<Session>>();
  private readonly disconnectInFlight = new Map<string, Promise<void>>();

  constructor(private readonly connectSession: ConnectSession = connect) {}

  async getOrCreateSession(
    platform: Platform,
    config: ProvConfig,
    deviceId?: string,
  ): Promise<Session> {
    const key = sessionKey(platform, deviceId);
    const existing = this.sessions.get(key);
    if (existing) return existing;
    const pending = this.connectInFlight.get(key);
    if (pending) return pending;

    const connecting = (async () => {
      const opts = connectOptsFromConfig(platform, config, deviceId);
      const session = await this.connectSession(opts);
      this.sessions.set(key, session);
      return session;
    })();
    this.connectInFlight.set(key, connecting);
    try {
      return await connecting;
    } finally {
      if (this.connectInFlight.get(key) === connecting) this.connectInFlight.delete(key);
    }
  }

  async disconnectSessionIfCurrent(
    platform: Platform,
    deviceId: string | undefined,
    expectedSession: Session,
  ): Promise<void> {
    const key = sessionKey(platform, deviceId);
    const disconnecting = this.disconnectInFlight.get(key);
    if (disconnecting) await disconnecting.catch(() => undefined);
    const connecting = this.connectInFlight.get(key);
    if (connecting) {
      const connected = await connecting.catch(() => undefined);
      if (connected !== expectedSession) return;
    }
    if (this.sessions.get(key) !== expectedSession) return;
    await this.disconnectSession(platform, deviceId);
  }

  async disconnectSession(platform: Platform, deviceId?: string): Promise<void> {
    const key = sessionKey(platform, deviceId);
    const pending = this.disconnectInFlight.get(key);
    if (pending) {
      await pending;
      return;
    }

    const disconnecting = (async () => {
      const connecting = this.connectInFlight.get(key);
      if (connecting) await connecting.catch(() => undefined);
      const session = this.sessions.get(key);
      this.sessions.delete(key);
      if (session) await session.disconnect();
    })();
    this.disconnectInFlight.set(key, disconnecting);
    try {
      await disconnecting;
    } finally {
      if (this.disconnectInFlight.get(key) === disconnecting) this.disconnectInFlight.delete(key);
    }
    return;
  }
}

const defaultSessionManager = new InspectorSessionManager();

export async function getOrCreateSession(
  platform: Platform,
  config: ProvConfig,
  deviceId?: string,
): Promise<Session> {
  return defaultSessionManager.getOrCreateSession(platform, config, deviceId);
}

async function disconnectSession(platform: Platform, deviceId?: string): Promise<void> {
  await defaultSessionManager.disconnectSession(platform, deviceId);
}

async function disconnectSessionIfCurrent(
  platform: Platform,
  deviceId: string | undefined,
  session: Session,
): Promise<void> {
  await defaultSessionManager.disconnectSessionIfCurrent(platform, deviceId, session);
}

export async function runWithRecoveredSession<T>(
  action: () => Promise<T>,
  resetSession: () => Promise<void>,
): Promise<T> {
  try {
    return await action();
  } catch {
    await resetSession();
  }

  try {
    return await action();
  } catch (error) {
    await resetSession();
    throw error;
  }
}

async function runWithRecoveredInspectorSession<T>(
  platform: Platform,
  config: ProvConfig,
  deviceId: string | undefined,
  operation: (session: Session) => Promise<T>,
): Promise<T> {
  let attemptedSession: Session | undefined;
  return runWithRecoveredSession(
    async () => {
      const session = await getOrCreateSession(platform, config, deviceId);
      attemptedSession = session;
      return operation(session);
    },
    async () => {
      if (attemptedSession) await disconnectSessionIfCurrent(platform, deviceId, attemptedSession);
    },
  );
}

const inspectorInput = z.object({
  platform: z.enum(["web", "android", "ios"]),
  deviceId: z.string().optional(),
});

export const inspectorRouter = {
  screenshot: publicProcedure.input(inspectorInput).handler(async ({ input, context }) => {
    const data = await runWithRecoveredInspectorSession(
      input.platform,
      context.config,
      input.deviceId,
      (session) => session.screenshot(),
    );
    return { image: Buffer.from(data).toString("base64") };
  }),

  hierarchy: publicProcedure.input(inspectorInput).handler(async ({ input, context }) => {
    return runWithRecoveredInspectorSession(
      input.platform,
      context.config,
      input.deviceId,
      (session) => session.hierarchy(),
    );
  }),

  selectors: publicProcedure.input(inspectorInput).handler(async ({ input, context }) => {
    return runWithRecoveredInspectorSession(
      input.platform,
      context.config,
      input.deviceId,
      (session) => session.selectors(),
    );
  }),

  disconnect: publicProcedure.input(inspectorInput).handler(async ({ input }) => {
    await disconnectSession(input.platform, input.deviceId);
    return { disconnected: true };
  }),
};
