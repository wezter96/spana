import { Option, Predicate, Schema } from "effect";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ifTruthy } from "./compact.js";
import { isRecord } from "./type-guards.js";

export interface NativePngCompareResult {
  match: boolean;
  sizeMismatch: boolean;
  diffPixelCount: number;
  diffPixelRatio: number;
  diffImage?: Buffer;
}

export interface NativeXmlRawNode {
  tagName: string;
  attrs: Record<string, string>;
  children: NativeXmlRawNode[];
}

interface LoadedNativeLib {
  comparePng: (
    expected: Buffer | Uint8Array,
    actual: Buffer | Uint8Array,
    threshold: number,
    maxDiffRatio: number,
    layoutTolerant: boolean,
  ) => NativePngCompareResult | null;
  /** Absent when the loaded library predates `spana_compare_rgba`. */
  compareRgba?: (
    width1: number,
    height1: number,
    expected: Buffer | Uint8Array,
    width2: number,
    height2: number,
    actual: Buffer | Uint8Array,
    threshold: number,
    maxDiffRatio: number,
    layoutTolerant: boolean,
  ) => NativePngCompareResult | null;
  tokenizeXml: (xml: string, wrapperTag: string) => NativeXmlRawNode[] | null;
  libraryPath: string;
}

type ComparePngSymbol = (
  expPtr: number,
  expLen: number,
  actPtr: number,
  actLen: number,
  threshold: number,
  maxDiffRatio: number,
  layoutTolerant: number,
  resultPtr: number,
) => void;

type CompareRgbaSymbol = (
  width1: number,
  height1: number,
  expPtr: number,
  expLen: number,
  width2: number,
  height2: number,
  actPtr: number,
  actLen: number,
  threshold: number,
  maxDiffRatio: number,
  layoutTolerant: number,
  resultPtr: number,
) => void;

type TokenizeXmlSymbol = (
  xmlPtr: number,
  xmlLen: number,
  wrapPtr: number,
  wrapLen: number,
  bufPtr: number,
) => number;

type FreeBufferSymbol = (ptr: number, len: number) => void;

interface FfiSymbolDef {
  readonly args: readonly string[];
  readonly returns: string;
}

interface SpanaFfiSymbols {
  readonly spana_compare_png: ComparePngSymbol;
  readonly spana_tokenize_xml: TokenizeXmlSymbol;
  readonly spana_free_buffer: FreeBufferSymbol;
}

interface BunFfiTypes {
  readonly ptr: string;
  readonly u32: string;
  readonly u64: string;
  readonly f64: string;
  readonly i32: string;
  readonly void: string;
}

interface BunFfiModule {
  readonly dlopen: (
    path: string,
    symbols: Record<string, FfiSymbolDef>,
  ) => { readonly symbols: unknown };
  readonly FFIType: BunFfiTypes;
  readonly ptr: (buf: Uint8Array) => number;
  readonly toArrayBuffer: (p: number, offset: number, length: number) => ArrayBuffer;
}

interface NativeLoaderState {
  attempted: boolean;
  lib: LoadedNativeLib | null;
}

const nativeState: NativeLoaderState = {
  attempted: false,
  lib: null,
};

const JsonFromString = Schema.fromJsonString(Schema.Json);

const BunFfiModuleSchema = Schema.declare((input): input is BunFfiModule => {
  if (!isRecord(input)) return false;
  return (
    typeof input["dlopen"] === "function" &&
    isRecord(input["FFIType"]) &&
    typeof input["ptr"] === "function" &&
    typeof input["toArrayBuffer"] === "function"
  );
});

const SpanaFfiSymbolsSchema = Schema.declare((input): input is SpanaFfiSymbols => {
  if (!isRecord(input)) return false;
  return (
    typeof input["spana_compare_png"] === "function" &&
    typeof input["spana_tokenize_xml"] === "function" &&
    typeof input["spana_free_buffer"] === "function"
  );
});

function isJsonObject(value: Schema.Json | undefined): value is Schema.JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function libFileName(): string {
  if (process.platform === "darwin") return "libspana_native.dylib";
  if (process.platform === "win32") return "spana_native.dll";
  return "libspana_native.so";
}

function findNativeLibraryPath(): string | null {
  const envOverride = process.env["SPANA_NATIVE_LIB"];
  if (envOverride && existsSync(envOverride)) return envOverride;

  const file = libFileName();
  const platformArch = `${process.platform}-${process.arch}`;
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    // Prebuilt platform-arch binaries bundled in npm package (packages/spana/native/<platform>-<arch>/)
    resolve(here, "../../native", platformArch, file),
    resolve(here, "../native", platformArch, file),
    // Flat bundled path
    resolve(here, "../../native", file),
    resolve(here, "../native", file),
    // Monorepo cargo release output (from dist/ or src/core/)
    resolve(here, "../../spana-native/target/release", file),
    resolve(here, "../../../spana-native/target/release", file),
    resolve(here, "../../../../packages/spana-native/target/release", file),
    resolve(process.cwd(), "packages/spana-native/target/release", file),
    resolve(process.cwd(), "../spana-native/target/release", file),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function parseRawXmlNode(raw: Schema.Json): NativeXmlRawNode | null {
  if (!isJsonObject(raw)) return null;
  const tagName = raw["tagName"];
  if (typeof tagName !== "string") return null;

  const attrs: Record<string, string> = {};
  const rawAttrs = raw["attrs"];
  if (isJsonObject(rawAttrs)) {
    for (const [k, v] of Object.entries(rawAttrs)) {
      if (typeof v === "string") attrs[k] = v;
    }
  }

  const children: NativeXmlRawNode[] = [];
  const rawChildren = raw["children"];
  if (Array.isArray(rawChildren)) {
    for (const c of rawChildren) {
      const parsed = parseRawXmlNode(c);
      if (parsed) children.push(parsed);
    }
  }
  return { tagName, attrs, children };
}

function decodeNativeXmlJson(jsonStr: string): NativeXmlRawNode[] {
  const decoded = Schema.decodeOption(JsonFromString)(jsonStr);
  if (Option.isNone(decoded) || !Array.isArray(decoded.value)) return [];
  const out: NativeXmlRawNode[] = [];
  for (const item of decoded.value) {
    const node = parseRawXmlNode(item);
    if (node) out.push(node);
  }
  return out;
}

function loadBunFfiModule(): BunFfiModule | null {
  // Dynamic createRequire so bundlers targeting Node never fail on `bun:ffi`
  const ffiModuleName = ["bun", "ffi"].join(":");
  const rawFfi: unknown = createRequire(import.meta.url)(ffiModuleName);
  return Option.getOrNull(Schema.decodeUnknownOption(BunFfiModuleSchema)(rawFfi));
}

function openNativeSymbols(ffi: BunFfiModule, libPath: string): SpanaFfiSymbols | null {
  const lib = ffi.dlopen(libPath, {
    spana_compare_png: {
      args: [
        ffi.FFIType.ptr,
        ffi.FFIType.u64,
        ffi.FFIType.ptr,
        ffi.FFIType.u64,
        ffi.FFIType.f64,
        ffi.FFIType.f64,
        ffi.FFIType.i32,
        ffi.FFIType.ptr,
      ],
      returns: ffi.FFIType.void,
    },
    spana_tokenize_xml: {
      args: [ffi.FFIType.ptr, ffi.FFIType.u64, ffi.FFIType.ptr, ffi.FFIType.u64, ffi.FFIType.ptr],
      returns: ffi.FFIType.i32,
    },
    spana_free_buffer: {
      args: [ffi.FFIType.ptr, ffi.FFIType.u64],
      returns: ffi.FFIType.void,
    },
  });
  return Option.getOrNull(Schema.decodeUnknownOption(SpanaFfiSymbolsSchema)(lib.symbols));
}

function isCompareRgbaSymbol(value: unknown): value is CompareRgbaSymbol {
  return typeof value === "function";
}

/** `spana_compare_rgba`, or null for a library built before it existed. */
function openCompareRgbaSymbol(ffi: BunFfiModule, libPath: string): CompareRgbaSymbol | null {
  try {
    const { u32, u64, f64, i32, ptr } = ffi.FFIType;
    const lib = ffi.dlopen(libPath, {
      spana_compare_rgba: {
        args: [u32, u32, ptr, u64, u32, u32, ptr, u64, f64, f64, i32, ptr],
        returns: ffi.FFIType.void,
      },
    });
    const symbol = isRecord(lib.symbols) ? lib.symbols["spana_compare_rgba"] : undefined;
    return isCompareRgbaSymbol(symbol) ? symbol : null;
  } catch {
    return null;
  }
}

/** Reads a `NativeCompareResult` the library wrote into `view`, freeing its diff PNG. */
function readCompareResult(
  ffi: BunFfiModule,
  symbols: SpanaFfiSymbols,
  view: DataView,
): NativePngCompareResult | null {
  const matched = view.getInt32(0, true);
  if (matched < 0) return null;
  const diffPtr = Number(view.getBigUint64(24, true));
  const diffLen = Number(view.getBigUint64(32, true));
  let diffImage: Buffer | undefined;
  if (diffPtr !== 0 && diffLen > 0) {
    try {
      diffImage = Buffer.from(new Uint8Array(ffi.toArrayBuffer(diffPtr, 0, diffLen)));
    } finally {
      symbols.spana_free_buffer(diffPtr, diffLen);
    }
  }
  return {
    match: matched === 1,
    sizeMismatch: view.getInt32(4, true) !== 0,
    diffPixelCount: view.getUint32(8, true),
    diffPixelRatio: view.getFloat64(16, true),
    ...ifTruthy(diffImage, (v) => ({ diffImage: v })),
  };
}

function toBytes(data: Buffer | Uint8Array): Uint8Array {
  return Predicate.isUint8Array(data) ? data : new Uint8Array(data);
}

function createNativeCompareRgba(
  ffi: BunFfiModule,
  symbols: SpanaFfiSymbols,
  compareRgba: CompareRgbaSymbol,
): NonNullable<LoadedNativeLib["compareRgba"]> {
  // Same NativeCompareResult layout as spana_compare_png (see createNativeComparePng).
  const resultScratch = new ArrayBuffer(40);
  const resultView = new DataView(resultScratch);
  const resultBytes = new Uint8Array(resultScratch);
  return (w1, h1, expected, w2, h2, actual, threshold, maxDiffRatio, layoutTolerant) => {
    const expArr = toBytes(expected);
    const actArr = toBytes(actual);
    if (expArr.byteLength === 0 || actArr.byteLength === 0) return null;
    compareRgba(
      w1,
      h1,
      ffi.ptr(expArr),
      expArr.byteLength,
      w2,
      h2,
      ffi.ptr(actArr),
      actArr.byteLength,
      threshold,
      maxDiffRatio,
      layoutTolerant ? 1 : 0,
      ffi.ptr(resultBytes),
    );
    return readCompareResult(ffi, symbols, resultView);
  };
}

function createNativeComparePng(
  ffi: BunFfiModule,
  symbols: SpanaFfiSymbols,
): LoadedNativeLib["comparePng"] {
  // Struct layout of NativeCompareResult (repr(C) on 64-bit):
  //   offset 0:  matched (i32)
  //   offset 4:  size_mismatch (i32)
  //   offset 8:  diff_pixel_count (u32)
  //   offset 12: [4 bytes padding]
  //   offset 16: diff_pixel_ratio (f64)
  //   offset 24: diff_png_ptr (*mut u8 / u64)
  //   offset 32: diff_png_len (usize / u64)
  // Total = 40 bytes
  const resultScratch = new ArrayBuffer(40);
  const resultView = new DataView(resultScratch);
  const resultBytes = new Uint8Array(resultScratch);

  return (expected, actual, threshold, maxDiffRatio, layoutTolerant) => {
    const expArr = toBytes(expected);
    const actArr = toBytes(actual);
    if (expArr.byteLength === 0 || actArr.byteLength === 0) return null;

    symbols.spana_compare_png(
      ffi.ptr(expArr),
      expArr.byteLength,
      ffi.ptr(actArr),
      actArr.byteLength,
      threshold,
      maxDiffRatio,
      layoutTolerant ? 1 : 0,
      ffi.ptr(resultBytes),
    );
    return readCompareResult(ffi, symbols, resultView);
  };
}

function createNativeTokenizeXml(
  ffi: BunFfiModule,
  symbols: SpanaFfiSymbols,
): LoadedNativeLib["tokenizeXml"] {
  // Struct layout of NativeBuffer (repr(C) on 64-bit):
  //   offset 0: ptr (*mut u8 / u64)
  //   offset 8: len (usize / u64)
  const bufScratch = new ArrayBuffer(16);
  const bufView = new DataView(bufScratch);
  const bufBytes = new Uint8Array(bufScratch);
  const textEncoder = new TextEncoder();
  const textDecoder = new TextDecoder();

  return (xml, wrapperTag) => {
    const xmlBytes = textEncoder.encode(xml);
    if (xmlBytes.byteLength === 0) return [];
    const wrapBytes = textEncoder.encode(wrapperTag);
    const rc = symbols.spana_tokenize_xml(
      ffi.ptr(xmlBytes),
      xmlBytes.byteLength,
      wrapBytes.byteLength > 0 ? ffi.ptr(wrapBytes) : 0,
      wrapBytes.byteLength,
      ffi.ptr(bufBytes),
    );
    if (rc !== 0) return null;

    const outPtr = Number(bufView.getBigUint64(0, true));
    const outLen = Number(bufView.getBigUint64(8, true));
    if (outPtr === 0 || outLen === 0) return [];

    try {
      const slice = new Uint8Array(ffi.toArrayBuffer(outPtr, 0, outLen));
      return decodeNativeXmlJson(textDecoder.decode(slice));
    } finally {
      symbols.spana_free_buffer(outPtr, outLen);
    }
  };
}

function loadNativeAccelerator(): LoadedNativeLib | null {
  if (nativeState.attempted) return nativeState.lib;
  nativeState.attempted = true;

  if (process.env["SPANA_DISABLE_NATIVE"] === "1" || !("Bun" in globalThis)) {
    return null;
  }

  const libPath = findNativeLibraryPath();
  if (!libPath) return null;

  try {
    const ffi = loadBunFfiModule();
    const symbols = ffi ? openNativeSymbols(ffi, libPath) : null;
    if (ffi && symbols) {
      const rgba = openCompareRgbaSymbol(ffi, libPath);
      nativeState.lib = {
        libraryPath: libPath,
        comparePng: createNativeComparePng(ffi, symbols),
        ...ifTruthy(rgba, (fn) => ({ compareRgba: createNativeCompareRgba(ffi, symbols, fn) })),
        tokenizeXml: createNativeTokenizeXml(ffi, symbols),
      };
    }
  } catch (err) {
    if (process.env["SPANA_DEBUG"]) {
      process.stderr.write(`[spana] Failed to load native accelerator: ${String(err)}\n`);
    }
  }
  return nativeState.lib;
}

/** Check whether Spana's native Rust accelerator (`libspana_native`) is loaded and active. */
export function isNativeAcceleratorActive(): boolean {
  return loadNativeAccelerator() !== null;
}

/** Return the loaded native Rust library path, or `null` when running in pure-JS fallback mode. */
export function getNativeAcceleratorPath(): string | null {
  return loadNativeAccelerator()?.libraryPath ?? null;
}

/** Accelerated Rust PNG diff (returns `null` if unavailable so caller falls back cleanly to JS). */
export function comparePngNative(
  expected: Buffer | Uint8Array,
  actual: Buffer | Uint8Array,
  threshold: number,
  maxDiffRatio: number,
  layoutTolerant: boolean,
): NativePngCompareResult | null {
  const lib = loadNativeAccelerator();
  if (!lib) return null;
  let result: NativePngCompareResult | null = null;
  try {
    result = lib.comparePng(expected, actual, threshold, maxDiffRatio, layoutTolerant);
  } catch (err) {
    if (process.env["SPANA_DEBUG"]) {
      process.stderr.write(`[spana] Native comparePng failed: ${String(err)}\n`);
    }
  }
  return result;
}

/**
 * Accelerated Rust raw RGBA8888 diff: no PNG decode, and a diff PNG is encoded only on a
 * mismatch. Returns `null` if the native library (or this symbol in it) is unavailable.
 */
export function compareRgbaNative(
  width1: number,
  height1: number,
  expected: Buffer | Uint8Array,
  width2: number,
  height2: number,
  actual: Buffer | Uint8Array,
  threshold: number,
  maxDiffRatio: number,
  layoutTolerant: boolean,
): NativePngCompareResult | null {
  const compareRgba = loadNativeAccelerator()?.compareRgba;
  if (!compareRgba) return null;
  try {
    return compareRgba(
      width1,
      height1,
      expected,
      width2,
      height2,
      actual,
      threshold,
      maxDiffRatio,
      layoutTolerant,
    );
  } catch (err) {
    if (process.env["SPANA_DEBUG"]) {
      process.stderr.write(`[spana] Native compareRgba failed: ${String(err)}\n`);
    }
    return null;
  }
}

/** Accelerated Rust XML hierarchy tokenizer (returns `null` if unavailable so caller falls back to JS). */
export function tokenizeXmlNative(xml: string, wrapperTag: string): NativeXmlRawNode[] | null {
  const lib = loadNativeAccelerator();
  if (!lib) return null;
  let result: NativeXmlRawNode[] | null = null;
  try {
    result = lib.tokenizeXml(xml, wrapperTag);
  } catch (err) {
    if (process.env["SPANA_DEBUG"]) {
      process.stderr.write(`[spana] Native tokenizeXml failed: ${String(err)}\n`);
    }
  }
  return result;
}
