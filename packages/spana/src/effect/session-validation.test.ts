import { expect, test } from "bun:test";
import { Effect } from "effect";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { rejectionOf } from "../testing/rejection-of.js";
import type { CoordinatorConfig } from "../smart/coordinator.js";
import { scopedAppSession, validateReleaseTimeoutMs } from "./session.js";

test("release timeout validation accepts zero and positive finite millisecond values", () => {
  expect(validateReleaseTimeoutMs(undefined)).toBe(5_000);
  expect(validateReleaseTimeoutMs(0)).toBe(0);
  expect(validateReleaseTimeoutMs(2_147_483_647)).toBe(2_147_483_647);
});

test("release timeout validation rejects malformed millisecond values", () => {
  for (const value of [Number.NaN, Infinity, -Infinity, -1, 2_147_483_648]) {
    expect(() => validateReleaseTimeoutMs(value)).toThrow(RangeError);
  }
});

test("invalid release timeouts reject before acquiring the driver", async () => {
  let acquired = 0;
  const driver = uncheckedCast<RawDriverService>({});
  const session = scopedAppSession(
    Effect.sync(() => {
      acquired++;
      return { driver, close: Effect.void };
    }),
    {
      appId: "com.example.app",
      platform: "ios",
      coordinator: uncheckedCast<CoordinatorConfig>({}),
      releaseTimeoutMs: Number.NaN,
    },
  );
  const message = await rejectionOf(Effect.runPromise(Effect.scoped(session)));
  expect(message).toContain("releaseTimeoutMs");
  expect(acquired).toBe(0);
});
