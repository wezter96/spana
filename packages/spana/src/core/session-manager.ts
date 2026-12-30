import { ifDefined } from "./compact.js";
import { runEffectPromise } from "../effect/runtime.js";
import { createFinalizerScope, type FinalizerScope } from "./finalizer-scope.js";
import { createPromiseApp } from "../api/app.js";
import type { PromiseApp } from "../api/app.js";
import { createPromiseExpect } from "../api/expect.js";
import type { FlowContext as ExpectFlowContext, PromiseExpectFn } from "../api/expect.js";
import { parseWebHierarchy } from "../drivers/playwright-parser.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import type { BrowserName, StorybookConfig } from "../schemas/config.js";
import type { CoordinatorConfig } from "../smart/coordinator.js";

export interface SecondarySessionOptions {
  name: string;
  platform: "web";
  baseUrl?: string;
  headless?: boolean;
  browser?: BrowserName;
  storageState?: string;
  verboseLogging?: boolean;
  storybook?: StorybookConfig;
}

export interface SecondarySession {
  readonly name: string;
  readonly platform: "web";
  readonly app: PromiseApp;
  readonly expect: PromiseExpectFn;
  disconnect(): Promise<void>;
}

export interface Sessions {
  open(opts: SecondarySessionOptions): Promise<SecondarySession>;
}

export type DriverFactory = (opts: SecondarySessionOptions) => Promise<RawDriverService>;

export function createSessions(
  manager: SessionManager,
  driverFactory: DriverFactory,
  coordinatorConfig?: CoordinatorConfig,
  flowContext?: ExpectFlowContext,
): Sessions {
  const coordConfig: CoordinatorConfig = coordinatorConfig ?? { parse: parseWebHierarchy };

  return {
    async open(opts: SecondarySessionOptions): Promise<SecondarySession> {
      const existing = manager.all().find((s) => s.name === opts.name);
      if (existing) {
        throw new Error(`Session "${opts.name}" already exists`);
      }

      const driver = await driverFactory(opts);
      const baseUrl = opts.baseUrl ?? "http://localhost:3000";

      try {
        await runEffectPromise(driver.launchApp(baseUrl));

        const app = createPromiseApp(driver, baseUrl, coordConfig, undefined, {
          platform: "web",
          ...ifDefined(flowContext, (defined) => ({ flowContext: defined })),
        });
        const expect = createPromiseExpect(driver, coordConfig, undefined, flowContext);

        const session: SecondarySession = {
          name: opts.name,
          platform: "web",
          app,
          expect,
          async disconnect() {
            await runEffectPromise(driver.killApp(baseUrl));
            manager.remove(opts.name);
          },
        };

        const cleanup = async () => {
          await runEffectPromise(driver.killApp(baseUrl));
        };

        manager.register(session, cleanup);
        return session;
      } catch (error) {
        await runEffectPromise(driver.killApp(baseUrl)).catch(() => undefined);
        throw error;
      }
    },
  };
}

export class SessionManager {
  private sessions = new Map<string, SecondarySession>();
  private scope: FinalizerScope = createFinalizerScope();
  private closed = false;

  all(): SecondarySession[] {
    return [...this.sessions.values()];
  }

  register(session: SecondarySession, cleanup: () => Promise<void>): void {
    if (this.closed) throw new Error("SessionManager is already closed");
    const { name } = session;
    this.sessions.set(name, session);
    this.scope.add(async () => {
      if (!this.sessions.delete(name)) return;
      await cleanup();
    });
  }

  remove(name: string): void {
    this.sessions.delete(name);
  }

  async disconnectAll(): Promise<void> {
    this.closed = true;
    await this.scope.close();
    this.sessions.clear();
  }
}
