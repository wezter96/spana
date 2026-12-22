const AUTH_HEX = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();

export function isAuthHex(value: unknown): value is string {
  return typeof value === "string" && AUTH_HEX.test(value);
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function createBridgeNonce(): string {
  return toHex(crypto.getRandomValues(new Uint8Array(32)));
}

export function parseAuthMessage(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "string") return null;
  try {
    const message: unknown = JSON.parse(raw);
    return message !== null && typeof message === "object" && !Array.isArray(message)
      ? Object.fromEntries(Object.entries(message))
      : null;
  } catch {
    return null;
  }
}

export async function authenticateRunner(
  token: string,
  nonce: string,
  message: Record<string, unknown>,
): Promise<string | null> {
  const challenge = message["challenge"];
  const proof = message["proof"];
  if (message["type"] !== "auth-challenge" || !isAuthHex(challenge) || !isAuthHex(proof)) {
    return null;
  }
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(token),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify", "sign"],
  );
  const transcript = (role: "runner" | "app") =>
    encoder.encode(`spana-bridge:v1:${role}:${nonce}:${challenge}`);
  const signature = Uint8Array.from(proof.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
  if (!(await crypto.subtle.verify("HMAC", key, signature, transcript("runner")))) {
    return null;
  }
  return toHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, transcript("app"))));
}
