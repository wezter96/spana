/**
 * Zero-dependency Apple binary plist (`bplist00`) decoder.
 *
 * Apple's iOS Simulator `webinspectord` replies with binary plist frames
 * (`bplist00` header) rather than XML plists on modern Xcode / iOS versions.
 */

import { Predicate } from "effect";

const BPLIST_MAGIC = "bplist00";
const APPLE_EPOCH_MS = Date.UTC(2001, 0, 1, 0, 0, 0);

type PlistValue = null | boolean | number | string | Buffer | Date | PlistValue[] | PlistDict;

interface PlistDict {
  [key: string]: PlistValue;
}

interface PlistLength {
  readonly length: number;
  readonly nextOffset: number;
}

interface BplistTrailer {
  readonly offsetIntSize: number;
  readonly objectRefSize: number;
  readonly numObjects: number;
  readonly topObject: number;
  readonly offsetTableOffset: number;
}

interface BplistDecodeContext {
  readonly buf: Buffer;
  readonly trailer: BplistTrailer;
  readonly offsets: readonly number[];
  readonly cache: Map<number, PlistValue>;
}

/** Returns true if `buf` starts with the `bplist00` 8-byte magic header. */
export function isBinaryPlist(buf: Buffer | Uint8Array): boolean {
  if (buf.length < 40) return false;
  return (
    buf[0] === 0x62 && // b
    buf[1] === 0x70 && // p
    buf[2] === 0x6c && // l
    buf[3] === 0x69 && // i
    buf[4] === 0x73 && // s
    buf[5] === 0x74 && // t
    buf[6] === 0x30 && // 0
    buf[7] === 0x30 // 0
  );
}

function readUIntBE(buf: Buffer, offset: number, byteLength: number): number {
  if (byteLength === 1) return buf.readUInt8(offset);
  if (byteLength === 2) return buf.readUInt16BE(offset);
  if (byteLength === 4) return buf.readUInt32BE(offset);
  if (byteLength === 8) return Number(buf.readBigUInt64BE(offset));
  let value = 0;
  for (let i = 0; i < byteLength; i++) {
    value = value * 256 + buf.readUInt8(offset + i);
  }
  return value;
}

function readIntValue(buf: Buffer, offset: number, byteLength: number): number {
  if (byteLength === 1) return buf.readUInt8(offset);
  if (byteLength === 2) return buf.readUInt16BE(offset);
  if (byteLength === 4) return buf.readUInt32BE(offset);
  if (byteLength === 8) {
    // Apple bplist 8-byte integers are signed two's complement
    return Number(buf.readBigInt64BE(offset));
  }
  if (byteLength === 16) {
    const high = buf.readBigInt64BE(offset);
    const low = buf.readBigUInt64BE(offset + 8);
    return Number((high << 64n) | low);
  }
  throw new Error(`bplist: unsupported integer byte length ${byteLength}`);
}

function validateObjectPayload(
  offset: number,
  payloadStart: number,
  byteLength: number,
  objectTableOffset: number,
): void {
  if (
    !Number.isSafeInteger(byteLength) ||
    byteLength < 0 ||
    byteLength > objectTableOffset - payloadStart
  ) {
    throw new Error(`bplist: object payload at offset ${offset} exceeds the object table`);
  }
}

function readLength(
  buf: Buffer,
  offset: number,
  info: number,
  objectTableOffset: number,
): PlistLength {
  if (info !== 0x0f) {
    return { length: info, nextOffset: offset };
  }
  validateObjectPayload(offset - 1, offset, 1, objectTableOffset);
  const intMarker = buf.readUInt8(offset);
  if ((intMarker & 0xf0) !== 0x10) {
    throw new Error(
      `bplist: expected integer length marker at ${offset}, got 0x${intMarker.toString(16)}`,
    );
  }
  const intBytes = 1 << (intMarker & 0x0f);
  validateObjectPayload(offset - 1, offset + 1, intBytes, objectTableOffset);
  const length = readIntValue(buf, offset + 1, intBytes);
  return { length, nextOffset: offset + 1 + intBytes };
}

function decodeUtf16BE(buf: Buffer, start: number, charCount: number): string {
  const byteLength = charCount * 2;
  const swapped = Buffer.allocUnsafe(byteLength);
  for (let i = 0; i < byteLength; i += 2) {
    swapped[i] = buf.readUInt8(start + i + 1);
    swapped[i + 1] = buf.readUInt8(start + i);
  }
  return swapped.toString("utf16le");
}

function parseTrailer(buf: Buffer): BplistTrailer {
  const trailerOffset = buf.length - 32;
  const offsetIntSize = buf.readUInt8(trailerOffset + 6);
  const objectRefSize = buf.readUInt8(trailerOffset + 7);
  const numObjects = Number(buf.readBigUInt64BE(trailerOffset + 8));
  const topObject = Number(buf.readBigUInt64BE(trailerOffset + 16));
  const offsetTableOffset = Number(buf.readBigUInt64BE(trailerOffset + 24));

  const validSizes =
    offsetIntSize >= 1 && offsetIntSize <= 8 && objectRefSize >= 1 && objectRefSize <= 8;
  const validBounds =
    numObjects > 0 &&
    topObject < numObjects &&
    offsetTableOffset + numObjects * offsetIntSize <= trailerOffset;

  if (!validSizes || !validBounds) {
    throw new Error("bplist: corrupt trailer");
  }

  return { offsetIntSize, objectRefSize, numObjects, topObject, offsetTableOffset };
}

function readOffsetTable(buf: Buffer, trailer: BplistTrailer): number[] {
  const offsets: number[] = [];
  for (let i = 0; i < trailer.numObjects; i++) {
    offsets.push(
      readUIntBE(buf, trailer.offsetTableOffset + i * trailer.offsetIntSize, trailer.offsetIntSize),
    );
  }
  return offsets;
}

function decodeSimpleValue(info: number, marker: number): null | boolean {
  if (info === 0x00 || info === 0x0f) return null;
  if (info === 0x08) return false;
  if (info === 0x09) return true;
  throw new Error(`bplist: unknown simple marker 0x${marker.toString(16)}`);
}

function decodeRealValue(
  buf: Buffer,
  offset: number,
  info: number,
  objectTableOffset: number,
): number {
  const byteLength = 1 << info;
  validateObjectPayload(offset, offset + 1, byteLength, objectTableOffset);
  if (byteLength === 4) return buf.readFloatBE(offset + 1);
  if (byteLength === 8) return buf.readDoubleBE(offset + 1);
  throw new Error(`bplist: unsupported real byte length ${byteLength}`);
}

function decodeDateValue(
  buf: Buffer,
  offset: number,
  info: number,
  marker: number,
  objectTableOffset: number,
): Date {
  if (info !== 0x03) {
    throw new Error(`bplist: unsupported date marker 0x${marker.toString(16)}`);
  }
  validateObjectPayload(offset, offset + 1, 8, objectTableOffset);
  const seconds = buf.readDoubleBE(offset + 1);
  // Round: Date truncates, so a float like 1999.9999 s would lose 1 ms.
  return new Date(Math.round(APPLE_EPOCH_MS + seconds * 1000));
}

function decodeSizedBufferOrString(
  buf: Buffer,
  offset: number,
  type: number,
  info: number,
  objectTableOffset: number,
): PlistValue {
  const { length, nextOffset } = readLength(buf, offset + 1, info, objectTableOffset);
  const byteLength = type === 0x60 ? length * 2 : length;
  validateObjectPayload(offset, nextOffset, byteLength, objectTableOffset);
  if (type === 0x40) return Buffer.from(buf.subarray(nextOffset, nextOffset + length));
  if (type === 0x50) return buf.subarray(nextOffset, nextOffset + length).toString("latin1");
  if (type === 0x60) return decodeUtf16BE(buf, nextOffset, length);
  return buf.subarray(nextOffset, nextOffset + length).toString("utf-8");
}

function decodeScalarObject(
  buf: Buffer,
  offset: number,
  type: number,
  info: number,
  marker: number,
  objectTableOffset: number,
): PlistValue {
  switch (type) {
    case 0x00:
      return decodeSimpleValue(info, marker);
    case 0x10:
      validateObjectPayload(offset, offset + 1, 1 << info, objectTableOffset);
      return readIntValue(buf, offset + 1, 1 << info);
    case 0x20:
      return decodeRealValue(buf, offset, info, objectTableOffset);
    case 0x30:
      return decodeDateValue(buf, offset, info, marker, objectTableOffset);
    case 0x40:
    case 0x50:
    case 0x60:
    case 0x70:
      return decodeSizedBufferOrString(buf, offset, type, info, objectTableOffset);
    case 0x80:
      validateObjectPayload(offset, offset + 1, info + 1, objectTableOffset);
      return readUIntBE(buf, offset + 1, info + 1);
    default:
      throw new Error(`bplist: unknown object type 0x${type.toString(16)} at offset ${offset}`);
  }
}

function formatPlistKey(rawKey: PlistValue): string {
  if (typeof rawKey === "string") return rawKey;
  if (typeof rawKey === "number" || typeof rawKey === "boolean") return String(rawKey);
  if (rawKey === null) return "null";
  if (Predicate.isDate(rawKey)) return rawKey.toISOString();
  if (Buffer.isBuffer(rawKey)) return rawKey.toString("utf-8");
  return JSON.stringify(rawKey);
}

function decodeArrayObject(
  ctx: BplistDecodeContext,
  objRef: number,
  offset: number,
  info: number,
  depth: number,
): PlistValue[] {
  const { length, nextOffset } = readLength(
    ctx.buf,
    offset + 1,
    info,
    ctx.trailer.offsetTableOffset,
  );
  const arr: PlistValue[] = [];
  ctx.cache.set(objRef, arr);
  const refSize = ctx.trailer.objectRefSize;
  validateObjectPayload(offset, nextOffset, length * refSize, ctx.trailer.offsetTableOffset);
  for (let i = 0; i < length; i++) {
    const itemRef = readUIntBE(ctx.buf, nextOffset + i * refSize, refSize);
    arr.push(parseObject(ctx, itemRef, depth + 1));
  }
  return arr;
}

function decodeDictObject(
  ctx: BplistDecodeContext,
  objRef: number,
  offset: number,
  info: number,
  depth: number,
): PlistDict {
  const { length, nextOffset } = readLength(
    ctx.buf,
    offset + 1,
    info,
    ctx.trailer.offsetTableOffset,
  );
  const dict: PlistDict = {};
  ctx.cache.set(objRef, dict);
  const refSize = ctx.trailer.objectRefSize;
  validateObjectPayload(offset, nextOffset, length * refSize * 2, ctx.trailer.offsetTableOffset);
  const valuesOffset = nextOffset + length * refSize;
  for (let i = 0; i < length; i++) {
    const keyRef = readUIntBE(ctx.buf, nextOffset + i * refSize, refSize);
    const valRef = readUIntBE(ctx.buf, valuesOffset + i * refSize, refSize);
    const key = formatPlistKey(parseObject(ctx, keyRef, depth + 1));
    // defineProperty: a "__proto__" key from the device must stay data, not set the prototype.
    Object.defineProperty(dict, key, {
      value: parseObject(ctx, valRef, depth + 1),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return dict;
}

function resolveObjectOffset(ctx: BplistDecodeContext, objRef: number): number {
  if (objRef < 0 || objRef >= ctx.trailer.numObjects) {
    throw new Error(`bplist: object ref ${objRef} out of range`);
  }
  const offset = ctx.offsets[objRef];
  if (offset === undefined || offset < 8 || offset >= ctx.trailer.offsetTableOffset) {
    throw new Error(`bplist: object offset ${String(offset)} out of range`);
  }
  return offset;
}

function parseObject(ctx: BplistDecodeContext, objRef: number, depth: number): PlistValue {
  if (depth > 128) {
    throw new Error("bplist: maximum nesting depth exceeded");
  }
  if (ctx.cache.has(objRef)) {
    return ctx.cache.get(objRef) ?? null;
  }

  const offset = resolveObjectOffset(ctx, objRef);
  const marker = ctx.buf.readUInt8(offset);
  const type = marker & 0xf0;
  const info = marker & 0x0f;

  if (type === 0xa0 || type === 0xc0) {
    return decodeArrayObject(ctx, objRef, offset, info, depth);
  }
  if (type === 0xd0) {
    return decodeDictObject(ctx, objRef, offset, info, depth);
  }

  const result = decodeScalarObject(
    ctx.buf,
    offset,
    type,
    info,
    marker,
    ctx.trailer.offsetTableOffset,
  );
  ctx.cache.set(objRef, result);
  return result;
}

/**
 * Decode an Apple binary plist (`bplist00`) buffer into plain JavaScript values
 * (strings, numbers, booleans, Buffers, Dates, arrays, and plain objects).
 */
export function parseBinaryPlist(input: Buffer | Uint8Array): unknown {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (!isBinaryPlist(buf)) {
    throw new Error(`bplist: invalid header (expected "${BPLIST_MAGIC}")`);
  }

  const trailer = parseTrailer(buf);
  const offsets = readOffsetTable(buf, trailer);
  const ctx: BplistDecodeContext = {
    buf,
    trailer,
    offsets,
    cache: new Map<number, PlistValue>(),
  };

  return parseObject(ctx, trailer.topObject, 0);
}
