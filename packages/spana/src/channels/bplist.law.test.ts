import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { parseBinaryPlist } from "./bplist.js";

type Plist = null | boolean | number | string | Buffer | Date | Plist[] | { [k: string]: Plist };

/** Minimal bplist00 writer (no object sharing), enough to round-trip the decoder. */
function encode(root: Plist): Buffer {
  const objects: Buffer[] = [];
  const refSize = 2;
  const ref = (n: number) => Buffer.from([n >> 8, n & 0xff]);
  const intBytes = (n: number): Buffer => {
    if (n >= 0 && n < 0x100) return Buffer.from([0x10, n]);
    if (n >= 0 && n < 0x10000) return Buffer.from([0x11, n >> 8, n & 0xff]);
    if (n >= 0 && n < 0x100000000) {
      const b = Buffer.alloc(5);
      b[0] = 0x12;
      b.writeUInt32BE(n, 1);
      return b;
    }
    const b = Buffer.alloc(9);
    b[0] = 0x13;
    b.writeBigInt64BE(BigInt(n), 1);
    return b;
  };
  const head = (type: number, len: number) =>
    len < 15
      ? Buffer.from([type | len])
      : Buffer.concat([Buffer.from([type | 0x0f]), intBytes(len)]);

  function add(v: Plist): number {
    const idx = objects.length;
    objects.push(Buffer.alloc(0));
    let out: Buffer;
    if (v === null) out = Buffer.from([0x00]);
    else if (v === false) out = Buffer.from([0x08]);
    else if (v === true) out = Buffer.from([0x09]);
    else if (typeof v === "number" && Number.isInteger(v)) out = intBytes(v);
    else if (typeof v === "number") {
      out = Buffer.alloc(9);
      out[0] = 0x23;
      out.writeDoubleBE(v, 1);
    } else if (typeof v === "string") {
      if ([...v].every((c) => c.charCodeAt(0) < 0x80))
        out = Buffer.concat([head(0x50, v.length), Buffer.from(v, "latin1")]);
      else out = Buffer.concat([head(0x60, v.length), Buffer.from(v, "utf16le").swap16()]);
    } else if (Buffer.isBuffer(v)) out = Buffer.concat([head(0x40, v.length), v]);
    else if (v instanceof Date) {
      out = Buffer.alloc(9);
      out[0] = 0x33;
      out.writeDoubleBE((v.getTime() - Date.UTC(2001, 0, 1)) / 1000, 1);
    } else if (Array.isArray(v)) {
      const refs = v.map(add);
      out = Buffer.concat([head(0xa0, v.length), ...refs.map(ref)]);
    } else {
      const entries = Object.entries(v);
      const keys = entries.map(([k]) => add(k));
      const vals = entries.map(([, x]) => add(x));
      out = Buffer.concat([head(0xd0, entries.length), ...keys.map(ref), ...vals.map(ref)]);
    }
    objects[idx] = out;
    return idx;
  }

  add(root);
  const body: Buffer[] = [Buffer.from("bplist00", "latin1")];
  const offsets: number[] = [];
  let pos = 8;
  for (const o of objects) {
    offsets.push(pos);
    body.push(o);
    pos += o.length;
  }
  const table = Buffer.alloc(offsets.length * 4);
  offsets.forEach((o, i) => table.writeUInt32BE(o, i * 4));
  const trailer = Buffer.alloc(32);
  trailer[6] = 4;
  trailer[7] = refSize;
  trailer.writeBigUInt64BE(BigInt(objects.length), 8);
  trailer.writeBigUInt64BE(0n, 16);
  trailer.writeBigUInt64BE(BigInt(pos), 24);
  return Buffer.concat([...body, table, trailer]);
}

const leaf: fc.Arbitrary<Plist> = fc.oneof(
  fc.constant(null),
  fc.boolean(),
  fc.integer({ min: -(2 ** 31), max: 2 ** 32 }),
  fc.maxSafeInteger(),
  fc.double({ noNaN: true, noDefaultInfinity: true }).filter((d) => !Number.isInteger(d)),
  fc.string({ maxLength: 40 }),
  fc.string({ unit: "grapheme", maxLength: 40 }),
  fc.uint8Array({ maxLength: 40 }).map((a) => Buffer.from(a)),
  fc.date({ noInvalidDate: true, min: new Date(0), max: new Date(4e12) }),
);

const plist: fc.Arbitrary<Plist> = fc.letrec<{ v: Plist }>((tie) => ({
  v: fc.oneof(
    { depthSize: "small", withCrossShrink: true },
    leaf,
    fc.array(tie("v"), { maxLength: 20 }),
    fc.dictionary(fc.oneof(fc.string({ maxLength: 20 }), fc.constant("__proto__")), tie("v"), {
      maxKeys: 20,
    }),
  ),
})).v;

describe("parseBinaryPlist laws", () => {
  test("encode → parse gives back the same value", () => {
    fc.assert(
      fc.property(plist, (v) => {
        expect(parseBinaryPlist(encode(v))).toEqual(v);
      }),
    );
  });

  test("corrupt bytes give an Error or a value, never a crash", () => {
    fc.assert(
      fc.property(
        plist,
        fc.array(fc.tuple(fc.nat(), fc.integer({ min: 0, max: 255 })), {
          minLength: 1,
          maxLength: 4,
        }),
        (v, flips) => {
          const buf = encode(v);
          for (const [at, byte] of flips) buf[8 + (at % (buf.length - 8))] = byte;
          // A hang here times the test out.
          let error: unknown;
          try {
            parseBinaryPlist(buf);
          } catch (e) {
            error = e;
          }
          expect(error === undefined || error instanceof Error).toBe(true);
        },
      ),
      { numRuns: 500 },
    );
  });
});
