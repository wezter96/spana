import { Match, Predicate } from "effect";
import { describe, expect, test } from "bun:test";
import { isRecord } from "../core/type-guards.js";
import * as fc from "fast-check";
import { isBinaryPlist, parseBinaryPlist } from "./bplist.js";

/** Encodings the decoder reads but plain JS values do not pick: each decodes to `.v`. */
const SPECIAL_TAG = Symbol("bplist-special");

interface Uid {
  readonly [SPECIAL_TAG]: "uid";
  readonly v: number;
}
interface Utf8 {
  readonly [SPECIAL_TAG]: "utf8";
  readonly v: string;
}
interface Float32 {
  readonly [SPECIAL_TAG]: "float32";
  readonly v: number;
}
interface Int128 {
  readonly [SPECIAL_TAG]: "int128";
  readonly v: number;
}
type Special = Uid | Utf8 | Float32 | Int128;

const makeUid = (v: number): Uid => ({ [SPECIAL_TAG]: "uid", v });
const makeUtf8 = (v: string): Utf8 => ({ [SPECIAL_TAG]: "utf8", v });
const makeFloat32 = (v: number): Float32 => ({ [SPECIAL_TAG]: "float32", v });
const makeInt128 = (v: number): Int128 => ({ [SPECIAL_TAG]: "int128", v });

type Plist =
  | null
  | boolean
  | number
  | string
  | Buffer
  | Date
  | Special
  | Plist[]
  | { [k: string]: Plist };

type DecodedPlist =
  | null
  | boolean
  | number
  | string
  | Buffer
  | Date
  | DecodedPlist[]
  | { [k: string]: DecodedPlist };

const isSpecial = (v: Plist): v is Special =>
  v !== null && typeof v === "object" && SPECIAL_TAG in v;

/** What the decoder should return for `v`. */
function decoded(v: Plist): DecodedPlist {
  if (isSpecial(v)) return v.v;
  if (Array.isArray(v)) return v.map(decoded);
  if (v && typeof v === "object" && !Buffer.isBuffer(v) && !Predicate.isDate(v)) {
    const out: { [k: string]: DecodedPlist } = {};
    for (const [k, x] of Object.entries(v)) {
      Object.defineProperty(out, k, {
        value: decoded(x),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return v;
}

const uintBE = (n: number, size: number): Buffer => {
  const b = Buffer.alloc(size);
  for (let i = size - 1; i >= 0; i--) {
    b[i] = n % 256;
    n = Math.floor(n / 256);
  }
  return b;
};

const intBytes = (n: number): Buffer => {
  if (n >= 0 && n < 0x100) return Buffer.from([0x10, n]);
  if (n >= 0 && n < 0x10000) return Buffer.concat([Buffer.from([0x11]), uintBE(n, 2)]);
  if (n >= 0 && n < 0x100000000) return Buffer.concat([Buffer.from([0x12]), uintBE(n, 4)]);
  const b = Buffer.alloc(9);
  b[0] = 0x13;
  b.writeBigInt64BE(BigInt(n), 1);
  return b;
};

const head = (type: number, len: number): Buffer =>
  len < 15 ? Buffer.from([type | len]) : Buffer.concat([Buffer.from([type | 0x0f]), intBytes(len)]);

/** A one-object plist whose object bytes are `obj`. */
function single(obj: number[]): Buffer {
  const b = Buffer.concat([Buffer.from("bplist00", "latin1"), Buffer.from(obj)]);
  const trailer = Buffer.alloc(32);
  trailer[6] = 1;
  trailer[7] = 1;
  trailer.writeBigUInt64BE(1n, 8);
  trailer.writeBigUInt64BE(BigInt(b.length), 24);
  return Buffer.concat([b, Buffer.from([8]), trailer]);
}

/** A plist whose object bytes are exactly `objects`, with one-byte object references and offsets. */
function objectTable(objects: number[][]): Buffer {
  const body = [Buffer.from("bplist00", "latin1")];
  const offsets: number[] = [];
  let pos = 8;
  for (const obj of objects) {
    offsets.push(pos);
    body.push(Buffer.from(obj));
    pos += obj.length;
  }
  const trailer = Buffer.alloc(32);
  trailer[6] = 1;
  trailer[7] = 1;
  trailer.writeBigUInt64BE(BigInt(objects.length), 8);
  trailer.writeBigUInt64BE(BigInt(pos), 24);
  return Buffer.concat([...body, Buffer.from(offsets), trailer]);
}

interface Layout {
  refSize: number;
  offsetSize: number;
  /** Write the root object's bytes last (its offset is the highest). */
  rootLast: boolean;
  /** Write equal strings once and share the ref (as Apple's writer does). */
  share: boolean;
}

function specialLeafBytes(v: Special): Buffer {
  return Match.value(v).pipe(
    Match.when({ [SPECIAL_TAG]: "uid" }, ({ v: n }) => {
      const size = n < 0x100 ? 1 : n < 0x10000 ? 2 : 4;
      return Buffer.concat([Buffer.from([0x80 | (size - 1)]), uintBE(n, size)]);
    }),
    Match.when({ [SPECIAL_TAG]: "utf8" }, ({ v: str }) => {
      const bytes = Buffer.from(str, "utf-8");
      return Buffer.concat([head(0x70, bytes.length), bytes]);
    }),
    Match.when({ [SPECIAL_TAG]: "float32" }, ({ v: f }) => {
      const out = Buffer.alloc(5);
      out[0] = 0x22;
      out.writeFloatBE(f, 1);
      return out;
    }),
    Match.when({ [SPECIAL_TAG]: "int128" }, ({ v: n }) => {
      const out = Buffer.alloc(17);
      out[0] = 0x14;
      out.writeBigInt64BE(BigInt(n) >> 64n, 1);
      out.writeBigUInt64BE(BigInt.asUintN(64, BigInt(n)), 9);
      return out;
    }),
    Match.exhaustive,
  );
}

function leafBytes(v: Exclude<Plist, Plist[] | { [k: string]: Plist }>): Buffer {
  if (v === null) return Buffer.from([0x00]);
  if (v === false) return Buffer.from([0x08]);
  if (v === true) return Buffer.from([0x09]);
  if (typeof v === "number" && Number.isInteger(v)) return intBytes(v);
  if (typeof v === "number") {
    const out = Buffer.alloc(9);
    out[0] = 0x23;
    out.writeDoubleBE(v, 1);
    return out;
  }
  if (typeof v === "string") {
    return Array.from(v).every((c) => c.charCodeAt(0) < 0x80)
      ? Buffer.concat([head(0x50, v.length), Buffer.from(v, "latin1")])
      : Buffer.concat([head(0x60, v.length), Buffer.from(v, "utf16le").swap16()]);
  }
  if (Buffer.isBuffer(v)) return Buffer.concat([head(0x40, v.length), v]);
  if (Predicate.isDate(v)) {
    const out = Buffer.alloc(9);
    out[0] = 0x33;
    out.writeDoubleBE((v.getTime() - Date.UTC(2001, 0, 1)) / 1000, 1);
    return out;
  }
  return specialLeafBytes(v);
}

/** Minimal bplist00 writer, enough to round-trip the decoder across layouts. */
function encode(
  root: Plist,
  { refSize, offsetSize, rootLast, share }: Layout = {
    refSize: 2,
    offsetSize: 4,
    rootLast: false,
    share: false,
  },
): Buffer {
  const objects: Buffer[] = [];
  const shared = new Map<string, number>();

  function add(v: Plist): number {
    if (share && typeof v === "string") {
      const existing = shared.get(v);
      if (existing !== undefined) return existing;
    }
    const idx = objects.length;
    objects.push(Buffer.alloc(0));
    if (share && typeof v === "string") shared.set(v, idx);
    let out: Buffer;
    if (Array.isArray(v)) {
      const refs = v.map(add);
      out = Buffer.concat([head(0xa0, v.length), ...refs.map((r) => uintBE(r, refSize))]);
    } else if (
      v &&
      typeof v === "object" &&
      !Buffer.isBuffer(v) &&
      !Predicate.isDate(v) &&
      !isSpecial(v)
    ) {
      const entries = Object.entries(v);
      const keys = entries.map(([k]) => add(k));
      const vals = entries.map(([, x]) => add(x));
      out = Buffer.concat([
        head(0xd0, entries.length),
        ...keys.map((r) => uintBE(r, refSize)),
        ...vals.map((r) => uintBE(r, refSize)),
      ]);
    } else out = leafBytes(v);
    objects[idx] = out;
    return idx;
  }

  add(root);
  const order = rootLast ? [...objects.keys()].slice(1).concat(0) : [...objects.keys()];
  const body: Buffer[] = [Buffer.from("bplist00", "latin1")];
  const offsets: number[] = Array.from({ length: objects.length }, () => 0);
  let pos = 8;
  for (const i of order) {
    offsets[i] = pos;
    const obj = objects[i];
    if (!obj) throw new Error(`missing object at index ${i}`);
    body.push(obj);
    pos += obj.length;
  }
  const table = Buffer.concat(offsets.map((o) => uintBE(o, offsetSize)));
  const trailer = Buffer.alloc(32);
  trailer[6] = offsetSize;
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
  fc.integer({ min: 0, max: 2 ** 32 - 1 }).map((n) => makeUid(n)),
  fc.string({ unit: "grapheme", maxLength: 40 }).map((s) => makeUtf8(s)),
  fc.float({ noNaN: true }).map((f) => makeFloat32(f)),
  fc.integer({ min: -(2 ** 40), max: 2 ** 40 }).map((n) => makeInt128(n)),
);

const layout = fc.record({
  refSize: fc.constantFrom(1, 2, 3, 4, 8),
  offsetSize: fc.constantFrom(1, 2, 3, 4, 5, 8),
  rootLast: fc.boolean(),
  share: fc.boolean(),
});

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
      fc.property(plist, layout, (v, l) => {
        const encoded = encode(v, l);
        // One-byte reference/offset tables hold at most 256 objects and offsets through 255.
        fc.pre(l.refSize > 1 || encoded.readBigUInt64BE(encoded.length - 24) <= 256n);
        fc.pre(l.offsetSize > 1 || encoded.readBigUInt64BE(encoded.length - 8) <= 255n);
        expect(parseBinaryPlist(encoded)).toEqual(decoded(v));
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
          expect(error === undefined || Predicate.isError(error)).toBe(true);
        },
      ),
      { numRuns: 500 },
    );
  });
});

describe("parseBinaryPlist edge cases", () => {
  test("isBinaryPlist checks all 8 magic bytes and the 40-byte minimum", () => {
    const ok = encode(null);
    expect(isBinaryPlist(ok)).toBe(true);
    expect(isBinaryPlist(new Uint8Array(ok))).toBe(true);
    for (let i = 0; i < 8; i++) {
      const bad = Buffer.from(ok);
      bad[i] = 0x21;
      expect(isBinaryPlist(bad)).toBe(false);
    }
    const forty = Buffer.concat([Buffer.from("bplist00", "latin1"), Buffer.alloc(32)]);
    expect(isBinaryPlist(forty)).toBe(true);
    expect(isBinaryPlist(forty.subarray(0, 39))).toBe(false);
    expect(() => parseBinaryPlist(Buffer.from("bplist01" + " ".repeat(40)))).toThrow(
      'bplist: invalid header (expected "bplist00")',
    );
  });

  test("the 0x0f fill byte decodes to null", () => {
    expect(parseBinaryPlist(single([0x0f]))).toBeNull();
  });

  test("bad markers give a clear error", () => {
    expect(() => parseBinaryPlist(single([0x01]))).toThrow("bplist: unknown simple marker 0x1");
    expect(() => parseBinaryPlist(single([0x32, 0, 0, 0, 0]))).toThrow(
      "bplist: unsupported date marker 0x32",
    );
    expect(() => parseBinaryPlist(single([0x21, 0, 0]))).toThrow(
      "bplist: unsupported real byte length 2",
    );
    expect(() => parseBinaryPlist(single([0x15, ...Array.from({ length: 32 }, () => 0)]))).toThrow(
      "bplist: unsupported integer byte length 32",
    );
    expect(() => parseBinaryPlist(single([0x90]))).toThrow(
      "bplist: unknown object type 0x90 at offset 8",
    );
    expect(() => parseBinaryPlist(single([0x5f, 0x20, 1]))).toThrow(
      "bplist: expected integer length marker at 9, got 0x20",
    );
  });

  test("an array that contains itself decodes to a cycle, not a stack overflow", () => {
    // object 0: array of one ref -> object 0
    const v = parseBinaryPlist(single([0xa1, 0x00]));
    if (!Array.isArray(v)) throw new Error("expected array");
    expect(v[0]).toBe(v);
  });

  test("a dict that contains itself decodes to a cycle", () => {
    // object 0: dict { obj1: obj0 }, object 1: "k"
    const b = Buffer.concat([
      Buffer.from("bplist00", "latin1"),
      Buffer.from([0xd1, 0x01, 0x00, 0x51, 0x6b]),
    ]);
    const trailer = Buffer.alloc(32);
    trailer[6] = 1;
    trailer[7] = 1;
    trailer.writeBigUInt64BE(2n, 8);
    trailer.writeBigUInt64BE(BigInt(b.length), 24);
    const v = parseBinaryPlist(Buffer.concat([b, Buffer.from([8, 11]), trailer]));
    if (!isRecord(v)) throw new Error("expected object");
    expect(v["k"]).toBe(v);
  });

  test("nesting deeper than 128 is refused, 128 is fine", () => {
    const nest = (n: number): Plist => (n === 0 ? null : [nest(n - 1)]);
    expect(() => parseBinaryPlist(encode(nest(128)))).not.toThrow();
    expect(() => parseBinaryPlist(encode(nest(130)))).toThrow(
      "bplist: maximum nesting depth exceeded",
    );
  });

  test("a shared object is decoded once and reused", () => {
    const v = parseBinaryPlist(
      encode([[1], "same", ["same"]], { refSize: 1, offsetSize: 1, rootLast: false, share: true }),
    );
    expect(v).toEqual([[1], "same", ["same"]]);
  });

  test("constructor, prototype and __proto__ dictionary keys stay ordinary data", () => {
    const input: Record<string, Plist> = { constructor: { prototype: 1 }, prototype: 2 };
    Object.defineProperty(input, "__proto__", {
      value: 3,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    const v = parseBinaryPlist(encode(input));
    if (!isRecord(v)) throw new Error("expected object");
    expect(v["constructor"]).toEqual({ prototype: 1 });
    expect(v["prototype"]).toBe(2);
    expect(v["__proto__"]).toBe(3);
    expect(Object.prototype.constructor).toBe(Object);
  });

  test("oversized data and string payloads cannot consume the offset table", () => {
    for (const obj of [
      [0x4f, 0x10, 100],
      [0x5f, 0x10, 100],
      [0x6f, 0x10, 100],
      [0x7f, 0x10, 100],
    ]) {
      expect(() => parseBinaryPlist(single(obj))).toThrow(
        "bplist: object payload at offset 8 exceeds the object table",
      );
    }
  });

  test("truncated scalar payloads and length headers cannot consume the offset table", () => {
    for (const obj of [
      [0x10],
      [0x12],
      [0x14, 0, 0, 0, 0],
      [0x22],
      [0x23],
      [0x33],
      [0x83],
      [0x4f],
      [0x4f, 0x10],
    ]) {
      expect(() => parseBinaryPlist(single(obj))).toThrow(
        "bplist: object payload at offset 8 exceeds the object table",
      );
    }
  });

  test("array and dictionary reference tables cannot consume the offset table", () => {
    for (const obj of [
      [0xaf, 0x10, 100],
      [0xdf, 0x10, 100],
    ]) {
      expect(() => parseBinaryPlist(single(obj))).toThrow(
        "bplist: object payload at offset 8 exceeds the object table",
      );
    }
  });

  test("exactly sized payloads are valid while one missing byte is corrupt", () => {
    expect(parseBinaryPlist(single([0x41, 7]))).toEqual(Buffer.from([7]));
    expect(parseBinaryPlist(single([0x10, 42]))).toBe(42);
    expect(() => parseBinaryPlist(single([0x41]))).toThrow(
      "bplist: object payload at offset 8 exceeds the object table",
    );
  });

  test("negative and unsafe extended lengths are rejected before allocation or slicing", () => {
    expect(() =>
      parseBinaryPlist(single([0x4f, 0x13, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])),
    ).toThrow("bplist: object payload at offset 8 exceeds the object table");
    expect(() =>
      parseBinaryPlist(single([0xaf, 0x13, 0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])),
    ).toThrow("bplist: object payload at offset 8 exceeds the object table");
  });

  test("object references and object offsets must stay inside their tables", () => {
    expect(() => parseBinaryPlist(single([0xa1, 0x01]))).toThrow(
      "bplist: object ref 1 out of range",
    );

    const zeroOffset = single([0x00]);
    zeroOffset[zeroOffset.length - 32 - 1] = 0;
    expect(() => parseBinaryPlist(zeroOffset)).toThrow("bplist: object offset 0 out of range");

    const tableOffset = single([0x00]);
    tableOffset[tableOffset.length - 32 - 1] = 9;
    expect(() => parseBinaryPlist(tableOffset)).toThrow("bplist: object offset 9 out of range");
  });

  test("corrupt trailer sizes and bounds are rejected", () => {
    const valid = encode(null);
    const mutateTrailer = (at: number, value: number) => {
      const copy = Buffer.from(valid);
      copy[copy.length - 32 + at] = value;
      return copy;
    };
    for (const bad of [
      mutateTrailer(6, 0),
      mutateTrailer(6, 9),
      mutateTrailer(7, 0),
      mutateTrailer(7, 9),
    ]) {
      expect(() => parseBinaryPlist(bad)).toThrow("bplist: corrupt trailer");
    }

    const noObjects = Buffer.from(valid);
    noObjects.writeBigUInt64BE(0n, noObjects.length - 24);
    expect(() => parseBinaryPlist(noObjects)).toThrow("bplist: corrupt trailer");

    const topOutOfRange = Buffer.from(valid);
    topOutOfRange.writeBigUInt64BE(1n, topOutOfRange.length - 16);
    expect(() => parseBinaryPlist(topOutOfRange)).toThrow("bplist: corrupt trailer");

    const tableInsideTrailer = Buffer.from(valid);
    tableInsideTrailer.writeBigUInt64BE(BigInt(valid.length - 31), tableInsideTrailer.length - 8);
    expect(() => parseBinaryPlist(tableInsideTrailer)).toThrow("bplist: corrupt trailer");
  });

  test("non-string dictionary keys use stable explicit string forms", () => {
    const value = [0x51, 0x76];
    const cases: Array<[number[], string]> = [
      [[0x10, 42], "42"],
      [[0x09], "true"],
      [[0x00], "null"],
      [[0x41, 0x61], "a"],
      [[0xa0], "[]"],
    ];
    for (const [key, expected] of cases) {
      const v = parseBinaryPlist(objectTable([[0xd1, 0x01, 0x02], key, value]));
      expect(isRecord(v) ? v[expected] : undefined).toBe("v");
    }

    const dateBytes = [0x33, 0, 0, 0, 0, 0, 0, 0, 0];
    const v = parseBinaryPlist(objectTable([[0xd1, 0x01, 0x02], dateBytes, value]));
    expect(isRecord(v) ? v[new Date(Date.UTC(2001, 0, 1)).toISOString()] : undefined).toBe("v");

    const nanKey = [0x23, 0x7f, 0xf8, 0, 0, 0, 0, 0, 0];
    const nanKeyed = parseBinaryPlist(objectTable([[0xd1, 0x01, 0x02], nanKey, value]));
    expect(isRecord(nanKeyed) ? nanKeyed["NaN"] : undefined).toBe("v");
  });

  test("dictionaries keep ordinary mutable and configurable data properties", () => {
    const parsed = parseBinaryPlist(encode({ value: 1 }));
    if (!isRecord(parsed)) throw new Error("expected object");
    const descriptor = Object.getOwnPropertyDescriptor(parsed, "value");
    expect(descriptor?.writable).toBe(true);
    expect(descriptor?.configurable).toBe(true);
    parsed["value"] = 2;
    expect(parsed["value"]).toBe(2);
  });

  test("shared scalar objects preserve object identity", () => {
    const parsed = parseBinaryPlist(
      objectTable([
        [0xa2, 0x01, 0x01],
        [0x41, 7],
      ]),
    );
    if (!Array.isArray(parsed)) throw new Error("expected array");
    expect(parsed[0]).toBe(parsed[1]);
  });

  test("ordered sets decode as arrays", () => {
    expect(parseBinaryPlist(objectTable([[0xc1, 0x01], [0x09]]))).toEqual([true]);
  });

  test("non-ascii strings decode at the exact utf16 boundary", () => {
    expect(parseBinaryPlist(encode("é😀"))).toBe("é😀");
  });

  test("dictionary nesting deeper than 128 is refused, 128 is fine", () => {
    const nest = (n: number): Plist => (n === 0 ? null : { k: nest(n - 1) });
    expect(() => parseBinaryPlist(encode(nest(128)))).not.toThrow();
    expect(() => parseBinaryPlist(encode(nest(130)))).toThrow(
      "bplist: maximum nesting depth exceeded",
    );
  });
});
