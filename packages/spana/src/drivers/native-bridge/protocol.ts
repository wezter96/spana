import { randomBytes } from "node:crypto";

export const NATIVE_BRIDGE_PROTOCOL_VERSION = 1;

export interface NativeBridgeOptions {
  /** Loopback host for the in-app native bridge TCP socket (default: `"127.0.0.1"`). */
  host?: string;
  /** Listening TCP port of `SpanaNativeBridge` inside the iOS/Android app. */
  port?: number;
  /** Shared auth token (min 16 chars; auto-generated when launching if omitted). */
  token?: string;
  /** Reuse running app across flows and issue protocol `reset` between them (default: true). */
  reuseRunningApp?: boolean;
  /** Request timeout in ms (default: 10000). */
  timeoutMs?: number;
}

export type NativeBridgeBatchOp =
  | { readonly op: "tap"; readonly testID?: string; readonly x?: number; readonly y?: number }
  | { readonly op: "fill"; readonly testID?: string; readonly text: string }
  | { readonly op: "pressKey"; readonly key: string }
  | { readonly op: "expectVisible"; readonly testID: string; readonly timeoutMs?: number }
  | { readonly op: "expectHidden"; readonly testID: string; readonly timeoutMs?: number }
  | {
      readonly op: "expectText";
      readonly testID: string;
      readonly text: string;
      readonly exact?: boolean;
      readonly timeoutMs?: number;
    }
  | { readonly op: "expectEnabled"; readonly testID: string; readonly timeoutMs?: number }
  | { readonly op: "expectDisabled"; readonly testID: string; readonly timeoutMs?: number };

export function generateNativeBridgeToken(bytes = 16): string {
  return randomBytes(bytes).toString("hex");
}
