import { describe, expect, test } from "bun:test";
import {
  isAuthHex,
  createBridgeNonce,
  parseAuthMessage,
  authenticateRunner,
} from "./socket-auth.js";

const encoder = new TextEncoder();

async function hmacHex(token: string, transcript: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(token),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(transcript)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
}

const HEX64 = "a".repeat(64);

async function validProof(token: string, nonce: string, challenge: string): Promise<string> {
  return hmacHex(token, `spana-bridge:v1:runner:${nonce}:${challenge}`);
}

function authMessage(challenge: string, proof: string): Record<string, unknown> {
  return { type: "auth-challenge", challenge, proof };
}

describe("isAuthHex boundaries", () => {
  test("exactly 64 lowercase hex chars accepted", () => {
    expect(isAuthHex(HEX64)).toBe(true);
    expect(isAuthHex("0123456789abcdef".repeat(4))).toBe(true);
  });

  test("63, 65, uppercase, and non-hex rejected", () => {
    expect(isAuthHex("a".repeat(63))).toBe(false);
    expect(isAuthHex("a".repeat(65))).toBe(false);
    expect(isAuthHex("A".repeat(64))).toBe(false);
    expect(isAuthHex("g".repeat(64))).toBe(false);
  });

  test("non-strings rejected", () => {
    for (const input of [null, undefined, 42, {}, []]) {
      expect(isAuthHex(input)).toBe(false);
    }
  });
});

describe("createBridgeNonce boundaries", () => {
  test("produces 64-char lowercase hex", () => {
    expect(isAuthHex(createBridgeNonce())).toBe(true);
  });

  test("nonces are unique across draws", () => {
    const drawn = new Set(Array.from({ length: 50 }, () => createBridgeNonce()));
    expect(drawn.size).toBe(50);
  });
});

describe("parseAuthMessage boundaries", () => {
  test("valid JSON objects parse; arrays, scalars, malformed input rejected", () => {
    expect(parseAuthMessage('{"type":"auth-challenge"}')).toEqual({ type: "auth-challenge" });
    expect(parseAuthMessage("[1,2]")).toBeNull();
    expect(parseAuthMessage('"string"')).toBeNull();
    expect(parseAuthMessage("42")).toBeNull();
    expect(parseAuthMessage("null")).toBeNull();
    expect(parseAuthMessage("{broken")).toBeNull();
    expect(parseAuthMessage(42)).toBeNull();
  });

  test("never throws on hostile inputs", () => {
    const hostile = [
      "",
      " ",
      "\u0000\u0001",
      "{".repeat(500),
      '{"__proto__":{"x":1}}',
      "\ud800",
      "①",
      "[]",
      "[".repeat(500),
    ];
    for (const input of hostile) {
      parseAuthMessage(input);
    }
  });
});

describe("authenticateRunner cryptographic boundaries", () => {
  const token = "test-token";
  const nonce = "b".repeat(64);

  test("a valid proof is accepted and returns the app-transcript response hex", async () => {
    const proof = await validProof(token, nonce, HEX64);
    const result = await authenticateRunner(token, nonce, authMessage(HEX64, proof));
    expect(result).not.toBeNull();
    expect(isAuthHex(result)).toBe(true);
    const expectedResponse = await hmacHex(token, `spana-bridge:v1:app:${nonce}:${HEX64}`);
    expect(result).toBe(expectedResponse);
  });

  test("wrong token proof is rejected", async () => {
    const proof = await validProof("wrong-token", nonce, HEX64);
    expect(await authenticateRunner(token, nonce, authMessage(HEX64, proof))).toBeNull();
  });

  test("proof bound to a different nonce is rejected (replay binding)", async () => {
    const proof = await validProof(token, "c".repeat(64), HEX64);
    expect(await authenticateRunner(token, nonce, authMessage(HEX64, proof))).toBeNull();
  });

  test("proof bound to a different challenge is rejected", async () => {
    const proof = await validProof(token, nonce, "d".repeat(64));
    expect(await authenticateRunner(token, nonce, authMessage(HEX64, proof))).toBeNull();
  });

  test("proof over the app role transcript is rejected as the runner proof", async () => {
    const appProof = await hmacHex(token, `spana-bridge:v1:app:${nonce}:${HEX64}`);
    expect(await authenticateRunner(token, nonce, authMessage(HEX64, appProof))).toBeNull();
  });

  test("wrong message type, malformed challenge/proof rejected before crypto", async () => {
    const proof = await validProof(token, nonce, HEX64);
    expect(
      await authenticateRunner(token, nonce, { type: "other", challenge: HEX64, proof }),
    ).toBeNull();
    expect(await authenticateRunner(token, nonce, authMessage("short", proof))).toBeNull();
    expect(await authenticateRunner(token, nonce, authMessage(HEX64, "zz"))).toBeNull();
    expect(await authenticateRunner(token, nonce, {})).toBeNull();
  });

  test("truncated and bit-flipped proofs are rejected", async () => {
    const proof = await validProof(token, nonce, HEX64);
    expect(
      await authenticateRunner(token, nonce, authMessage(HEX64, proof.slice(0, 62))),
    ).toBeNull();
    const flipped = (Number.parseInt(proof[0] ?? "0", 16) ^ 1).toString(16) + proof.slice(1);
    expect(await authenticateRunner(token, nonce, authMessage(HEX64, flipped))).toBeNull();
  });
});
