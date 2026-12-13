/**
 * Zero-dependency Apple binary plist (`bplist00`) decoder.
 *
 * Apple's iOS Simulator `webinspectord` replies with binary plist frames
 * (`bplist00` header) rather than XML plists on modern Xcode / iOS versions.
 */

const BPLIST_MAGIC = "bplist00";
const APPLE_EPOCH_MS = Date.UTC(2001, 0, 1, 0, 0, 0);

type PlistValue = null | boolean | number | string | Buffer | Date | PlistValue[] | PlistDict;

interface PlistDict {
  [key: string]: PlistValue;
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

function readLength(
  buf: Buffer,
  offset: number,
  info: number,
): { length: number; nextOffset: number } {
  if (info !== 0x0f) {
    return { length: info, nextOffset: offset };
  }
  const intMarker = buf.readUInt8(offset);
  if ((intMarker & 0xf0) !== 0x10) {
    throw new Error(
      `bplist: expected integer length marker at ${offset}, got 0x${intMarker.toString(16)}`,
    );
  }
  const intBytes = 1 << (intMarker & 0x0f);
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

/**
 * Decode an Apple binary plist (`bplist00`) buffer into plain JavaScript values
 * (strings, numbers, booleans, Buffers, Dates, arrays, and plain objects).
 */
export function parseBinaryPlist(input: Buffer | Uint8Array): unknown {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (!isBinaryPlist(buf)) {
    throw new Error(`bplist: invalid header (expected "${BPLIST_MAGIC}")`);
  }

  const trailerOffset = buf.length - 32;
  const offsetIntSize = buf.readUInt8(trailerOffset + 6);
  const objectRefSize = buf.readUInt8(trailerOffset + 7);
  const numObjects = Number(buf.readBigUInt64BE(trailerOffset + 8));
  const topObject = Number(buf.readBigUInt64BE(trailerOffset + 16));
  const offsetTableOffset = Number(buf.readBigUInt64BE(trailerOffset + 24));

  if (
    offsetIntSize < 1 ||
    offsetIntSize > 8 ||
    objectRefSize < 1 ||
    objectRefSize > 8 ||
    numObjects <= 0 ||
    topObject >= numObjects ||
    offsetTableOffset + numObjects * offsetIntSize > trailerOffset
  ) {
    throw new Error("bplist: corrupt trailer");
  }

  const offsets: number[] = [];
  for (let i = 0; i < numObjects; i++) {
    offsets.push(readUIntBE(buf, offsetTableOffset + i * offsetIntSize, offsetIntSize));
  }

  const cache = new Map<number, PlistValue>();

  function parseObject(objRef: number, depth: number): PlistValue {
    if (depth > 128) {
      throw new Error("bplist: maximum nesting depth exceeded");
    }
    const cached = cache.get(objRef);
    if (cached !== undefined || cache.has(objRef)) {
      return cached ?? null;
    }
    if (objRef < 0 || objRef >= numObjects) {
      throw new Error(`bplist: object ref ${objRef} out of range`);
    }

    const offset = offsets[objRef];
    if (offset === undefined || offset < 8 || offset >= offsetTableOffset) {
      throw new Error(`bplist: object offset ${String(offset)} out of range`);
    }

    const marker = buf.readUInt8(offset);
    const type = marker & 0xf0;
    const info = marker & 0x0f;

    let result: PlistValue;

    switch (type) {
      case 0x00: {
        if (info === 0x00) result = null;
        else if (info === 0x08) result = false;
        else if (info === 0x09) result = true;
        else if (info === 0x0f) result = null;
        else throw new Error(`bplist: unknown simple marker 0x${marker.toString(16)}`);
        break;
      }
      case 0x10: {
        const byteLength = 1 << info;
        result = readIntValue(buf, offset + 1, byteLength);
        break;
      }
      case 0x20: {
        const byteLength = 1 << info;
        if (byteLength === 4) result = buf.readFloatBE(offset + 1);
        else if (byteLength === 8) result = buf.readDoubleBE(offset + 1);
        else throw new Error(`bplist: unsupported real byte length ${byteLength}`);
        break;
      }
      case 0x30: {
        if (info !== 0x03) {
          throw new Error(`bplist: unsupported date marker 0x${marker.toString(16)}`);
        }
        const seconds = buf.readDoubleBE(offset + 1);
        // Round: Date truncates, so a float like 1999.9999 s would lose 1 ms.
        result = new Date(Math.round(APPLE_EPOCH_MS + seconds * 1000));
        break;
      }
      case 0x40: {
        const { length, nextOffset } = readLength(buf, offset + 1, info);
        result = Buffer.from(buf.subarray(nextOffset, nextOffset + length));
        break;
      }
      case 0x50: {
        const { length, nextOffset } = readLength(buf, offset + 1, info);
        result = buf.subarray(nextOffset, nextOffset + length).toString("latin1");
        break;
      }
      case 0x60: {
        const { length, nextOffset } = readLength(buf, offset + 1, info);
        result = decodeUtf16BE(buf, nextOffset, length);
        break;
      }
      case 0x70: {
        const { length, nextOffset } = readLength(buf, offset + 1, info);
        result = buf.subarray(nextOffset, nextOffset + length).toString("utf-8");
        break;
      }
      case 0x80: {
        const byteLength = info + 1;
        result = readUIntBE(buf, offset + 1, byteLength);
        break;
      }
      case 0xa0:
      case 0xc0: {
        const { length, nextOffset } = readLength(buf, offset + 1, info);
        const arr: PlistValue[] = [];
        cache.set(objRef, arr);
        for (let i = 0; i < length; i++) {
          const itemRef = readUIntBE(buf, nextOffset + i * objectRefSize, objectRefSize);
          arr.push(parseObject(itemRef, depth + 1));
        }
        return arr;
      }
      case 0xd0: {
        const { length, nextOffset } = readLength(buf, offset + 1, info);
        const dict: PlistDict = {};
        cache.set(objRef, dict);
        const valuesOffset = nextOffset + length * objectRefSize;
        for (let i = 0; i < length; i++) {
          const keyRef = readUIntBE(buf, nextOffset + i * objectRefSize, objectRefSize);
          const valRef = readUIntBE(buf, valuesOffset + i * objectRefSize, objectRefSize);
          const rawKey = parseObject(keyRef, depth + 1);
          const key =
            typeof rawKey === "string"
              ? rawKey
              : typeof rawKey === "number" || typeof rawKey === "boolean"
                ? String(rawKey)
                : rawKey === null
                  ? "null"
                  : rawKey instanceof Date
                    ? rawKey.toISOString()
                    : Buffer.isBuffer(rawKey)
                      ? rawKey.toString("utf-8")
                      : JSON.stringify(rawKey);
          // defineProperty: a "__proto__" key from the device must stay data, not set the prototype.
          Object.defineProperty(dict, key, {
            value: parseObject(valRef, depth + 1),
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        return dict;
      }
      default:
        throw new Error(`bplist: unknown object type 0x${type.toString(16)} at offset ${offset}`);
    }

    cache.set(objRef, result);
    return result;
  }

  return parseObject(topObject, 0);
}
