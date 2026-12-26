import { ifDefined, optionalItems, whenObj } from "../core/compact.js";
import { runEffectPromise } from "../effect/runtime.js";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Effect, Predicate, Schema } from "effect";
import type { BatchRunResponse, BatchStepOp, BatchStepResult } from "../channels/dom-channel.js";
import type { Selector } from "../schemas/selector.js";
import { DriverError, formatError } from "../errors.js";
import { asOptBoolean, asOptNumber, asOptString, isRecord } from "../core/type-guards.js";
import type { Element } from "../schemas/element.js";
import type { BrowserConsoleLog, BrowserJSError, RawDriverService } from "./raw-driver.js";
import { defineDriverAdapter, type DriverAdapter } from "./adapter-registry.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { evaluateWasmExpression } from "./wasm-eval.js";
import { isWasmTrapError, type WasmMetrics, type WasmTrap } from "./wasm-utils.js";

const execFileAsync = promisify(execFile);

export type WasmRuntimeMode = "in-process" | "wasi" | "wasmtime";
type WasmImportObject = NonNullable<Parameters<typeof WebAssembly.instantiate>[1]>;
type WasmImportValue = WasmImportObject[string][string];
type WasmImports = WasmImportObject;
type WasmExports = WebAssembly.Instance["exports"];
type WasmExportValue = WasmExports[string];

export interface WasmDriverOptions {
  /** Path to a compiled `.wasm` binary (or pass raw `wasmBytes`). */
  modulePath?: string | undefined;
  /** Raw `.wasm` bytes for in-memory testing without touching disk. */
  wasmBytes?: Uint8Array;
  /** Execution runtime: `"in-process"` (default WebAssembly.instantiate), `"wasi"` (`node:wasi`), or `"wasmtime"` CLI. */
  runtime?: WasmRuntimeMode;
  /** Custom WebAssembly import object for `"in-process"` instantiation. */
  imports?: WasmImports;
  /** CLI arguments passed to WASI / wasmtime modules. */
  args?: string[];
  /** Environment variables passed to WASI / wasmtime modules. */
  env?: Record<string, string>;
  /** Preopened host directories mapped into WASI (`{ "/sandbox": "./tmp" }`). */
  preopens?: Record<string, string>;
  /** Optional export function name invoked on `launchApp` (default: `_start` for WASI). */
  entryExport?: string;
  /** Snapshot initial linear memory after instantiation and restore in-place between flows (default: true for in-process). */
  snapshotMemory?: boolean;
  /**
   * Optional state/UI tree projection for headless WASM apps.
   * When provided (or when the module exports `spana_tree_json`), Spana's `{ testID }`
   * and `expect(...)` selectors work directly against the WASM module's logical tree.
   */
  treeProvider?: (exports: WasmExports, memory?: WebAssembly.Memory) => Element | Promise<Element>;
  /** Explicit path to `wasmtime` binary when `runtime: "wasmtime"`. Default: `"wasmtime"`. */
  wasmtimeBinary?: string;
}

export interface WasmEvalContext {
  exports: WasmExports;
  memory?: WebAssembly.Memory;
  /** Helper to read a UTF-8 string from linear memory. */
  readUtf8(ptr: number, byteLength: number): string;
  /** Helper to write a UTF-8 string into linear memory. */
  writeUtf8(ptr: number, text: string): number;
  /** Snapshot the current linear memory buffer (returns a copy). */
  snapshotMemory(): Uint8Array | null;
  /** Restore a previously captured linear memory snapshot in-place when lengths match. */
  restoreMemory(snapshot: Uint8Array): boolean;
}

const WASM_IMPORT_OBJECT_TAGS = new Set([
  "[object WebAssembly.Global]",
  "[object WebAssembly.Memory]",
  "[object WebAssembly.Table]",
]);

function filterModuleImports(modObj: object): WasmImportObject[string] {
  const modImports: WasmImportObject[string] = {};
  for (const [key, val] of Object.entries(modObj)) {
    if (
      typeof val === "function" ||
      typeof val === "number" ||
      WASM_IMPORT_OBJECT_TAGS.has(Object.prototype.toString.call(val))
    ) {
      modImports[key] = uncheckedCast<WasmImportValue>(val);
    }
  }
  return modImports;
}

function toWebAssemblyImports(raw: object | undefined): WasmImportObject {
  const out: WasmImportObject = {};
  if (!raw || !isRecord(raw)) return out;
  for (const [ns, modObj] of Object.entries(raw)) {
    if (!isRecord(modObj)) continue;
    out[ns] = filterModuleImports(modObj);
  }
  return out;
}

function emptyRoot(): Element {
  return {
    id: "wasm-root",
    elementType: "WasmModule",
    bounds: { x: 0, y: 0, width: 1280, height: 720 },
    enabled: true,
    visible: true,
    clickable: false,
    children: [],
  };
}

const sharedWasmCompileCache = new Map<string, Promise<WebAssembly.Module>>();

async function getSharedCompiledModule(
  bytes: Uint8Array,
  cacheKey: string,
): Promise<WebAssembly.Module> {
  const cached = sharedWasmCompileCache.get(cacheKey);
  if (cached) return cached;
  const compilePromise = WebAssembly.compile(bytes).catch((err) => {
    sharedWasmCompileCache.delete(cacheKey);
    throw err;
  });
  sharedWasmCompileCache.set(cacheKey, compilePromise);
  return compilePromise;
}

async function computeWasmCacheKey(bytes: Uint8Array, modulePath?: string): Promise<string> {
  if (modulePath) {
    try {
      const info = await stat(modulePath);
      return `path:${modulePath}:${info.size}:${Math.trunc(info.mtimeMs)}`;
    } catch {
      // fall through to content hash
    }
  }
  const digest = createHash("sha256").update(bytes).digest("hex");
  return `sha256:${digest}`;
}

function findElementForBatch(root: Element, selector: Selector): Element | null {
  const stack: Element[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    const matched =
      typeof selector === "string"
        ? node.id === selector || node.text === selector
        : "testID" in selector
          ? node.id === selector.testID
          : "text" in selector && typeof selector.text === "string"
            ? node.text === selector.text || Boolean(node.text?.includes(selector.text))
            : "accessibilityLabel" in selector
              ? node.accessibilityLabel === selector.accessibilityLabel
              : false;
    if (matched) return node;
    if (node.children) {
      for (let i = node.children.length - 1; i >= 0; i--) {
        const child = node.children[i];
        if (child) stack.push(child);
      }
    }
  }
  return null;
}

function isWasmMemory(val: WasmExportValue | undefined): val is WebAssembly.Memory {
  return Object.prototype.toString.call(val) === "[object WebAssembly.Memory]";
}

function findPrimaryMemory(exports: WasmExports | null): WebAssembly.Memory | undefined {
  if (!exports) return undefined;
  const primary = exports["memory"];
  if (isWasmMemory(primary)) return primary;
  for (const val of Object.values(exports)) {
    if (isWasmMemory(val)) return val;
  }
  return undefined;
}

function buildWasmtimeCliArgs(options: WasmDriverOptions): string[] {
  if (!options.modulePath) {
    throw new Error('WASM runtime "wasmtime" requires `modulePath` on disk.');
  }
  const cliArgs: string[] = [];
  for (const [guest, host] of Object.entries(options.preopens ?? {})) {
    cliArgs.push("--dir", `${host}::${guest}`);
  }
  for (const [k, v] of Object.entries(options.env ?? {})) {
    cliArgs.push("--env", `${k}=${v}`);
  }
  cliArgs.push(options.modulePath, ...optionalItems(options.args));
  return cliArgs;
}

const WasmJsonSchema = Schema.fromJsonString(Schema.Json);

function extractElementBounds(rawBounds: Schema.Json | undefined): Element["bounds"] {
  const b = isRecord(rawBounds) ? rawBounds : {};
  return {
    x: asOptNumber(b["x"]) ?? 0,
    y: asOptNumber(b["y"]) ?? 0,
    width: asOptNumber(b["width"]) ?? 0,
    height: asOptNumber(b["height"]) ?? 0,
  };
}

function extractElementAttributes(rawAttrs: Schema.Json | undefined) {
  const attrs: Record<string, string> = {};
  if (!isRecord(rawAttrs)) return attrs;
  for (const [k, v] of Object.entries(rawAttrs)) {
    if (typeof v === "string") attrs[k] = v;
  }
  return attrs;
}

function jsonToElement(value: Schema.Json): Element {
  if (!isRecord(value)) return emptyRoot();
  const attrs = extractElementAttributes(value["attributes"]);
  const rawChildren = value["children"];
  const children = Array.isArray(rawChildren) ? rawChildren.map(jsonToElement) : undefined;
  return {
    id: asOptString(value["id"]),
    text: asOptString(value["text"]),
    textContent: asOptString(value["textContent"]),
    value: asOptString(value["value"]),
    accessibilityLabel: asOptString(value["accessibilityLabel"]),
    accessibleDescription: asOptString(value["accessibleDescription"]),
    resourceId: asOptString(value["resourceId"]),
    elementType: asOptString(value["elementType"]),
    role: asOptString(value["role"]),
    bounds: extractElementBounds(value["bounds"]),
    enabled: asOptBoolean(value["enabled"]),
    visible: asOptBoolean(value["visible"]),
    clickable: asOptBoolean(value["clickable"]),
    focused: asOptBoolean(value["focused"]),
    checked: asOptBoolean(value["checked"]),
    editable: asOptBoolean(value["editable"]),
    empty: asOptBoolean(value["empty"]),
    className: asOptString(value["className"]),
    ...whenObj(Object.keys(attrs).length > 0, { attributes: attrs }),
    ...ifDefined(children, (v) => ({ children: v })),
  };
}

interface RecordedWasmError {
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
}

function toBrowserJsError(name: string, message: string, stack?: string): RecordedWasmError {
  return { name, message, ...ifDefined(stack, (value) => ({ stack: value })) };
}

function captureChildOutput(err: object, consoleLogs: BrowserConsoleLog[]): void {
  if (!isRecord(err)) return;
  const readText = (key: "stdout" | "stderr") => {
    const val = err[key];
    if (typeof val === "string") return val.trim();
    if (Buffer.isBuffer(val)) return val.toString("utf8").trim();
    return "";
  };
  const outText = readText("stdout");
  const errText = readText("stderr");
  if (outText) consoleLogs.push({ type: "log", text: outText });
  if (errText) consoleLogs.push({ type: "error", text: errText });
}

/**
 * Create a headless WebAssembly / WASI `RawDriverService`.
 *
 * Works seamlessly with Spana's `executeFlow`, `app.evaluate`, `expect.noWasmTraps()`,
 * `expect.wasmMemoryBelow()`, `app.getWasmMetrics()`, `app.getConsoleLogs()`, and
 * `DriverAdapterRegistry` — with zero browser required.
 */
export function createWasmDriver(
  options: WasmDriverOptions,
): Effect.Effect<RawDriverService, DriverError> {
  return Effect.sync(() => {
    const runtime: WasmRuntimeMode = options.runtime ?? "in-process";
    const snapshotEnabled = options.snapshotMemory !== false && runtime === "in-process";
    let instance: WebAssembly.Instance | null = null;
    let compiledModule: WebAssembly.Module | null = null;
    let initialMemorySnapshot: Uint8Array | null = null;
    let lastBytes: Uint8Array | null = null;
    let peakMemoryBytes = 0;
    let instantiateMs = 0;
    let moduleCount = 0;
    const consoleLogs: BrowserConsoleLog[] = [];
    const jsErrors: BrowserJSError[] = [];
    const wasmTraps: WasmTrap[] = [];

    const recordJsError = (jsError: RecordedWasmError) => {
      jsErrors.push(jsError);
      if (isWasmTrapError(jsError) || jsError.name === "RuntimeError") {
        wasmTraps.push({
          name: jsError.name,
          message: jsError.message,
          source: "wasm",
          ...ifDefined(jsError.stack, (value) => ({ stack: value })),
          timestamp: Date.now(),
        });
      }
    };

    const readMemoryBytes = (): number => {
      const mem = findPrimaryMemory(instance?.exports ?? null);
      const bytes = mem ? mem.buffer.byteLength : 0;
      if (bytes > peakMemoryBytes) peakMemoryBytes = bytes;
      return bytes;
    };

    const loadBytes = async (bundleId?: string): Promise<Uint8Array> => {
      if (options.wasmBytes) return options.wasmBytes;
      const targetPath =
        options.modulePath || (bundleId && bundleId.endsWith(".wasm") ? bundleId : undefined);
      if (!targetPath) {
        throw new Error("WASM driver requires `modulePath` or `wasmBytes`.");
      }
      const buf = await readFile(targetPath);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    };

    const runWasmtime = async (t0: number) => {
      const binary = options.wasmtimeBinary ?? "wasmtime";
      const cliArgs = buildWasmtimeCliArgs(options);
      try {
        const { stdout, stderr } = await execFileAsync(binary, cliArgs, { encoding: "utf8" });
        if (stdout.trim()) consoleLogs.push({ type: "log", text: stdout.trim() });
        if (stderr.trim()) consoleLogs.push({ type: "error", text: stderr.trim() });
        moduleCount += 1;
        instantiateMs = Math.round(performance.now() - t0);
      } catch (err) {
        if (typeof err === "object" && err !== null) {
          captureChildOutput(err, consoleLogs);
        }
        recordJsError(
          Predicate.isError(err)
            ? toBrowserJsError(err.name, err.message, err.stack)
            : toBrowserJsError("Error", String(err)),
        );
        throw err;
      }
    };

    const runWasi = async (bytes: Uint8Array, t0: number) => {
      const { WASI } = await import("node:wasi");
      const wasi = new WASI({
        version: "preview1",
        args: [options.modulePath ?? "module.wasm", ...optionalItems(options.args)],
        env: options.env ?? {},
        preopens: options.preopens ?? {},
      });
      const mod = await WebAssembly.compile(bytes);
      compiledModule = mod;
      const imports = {
        ...toWebAssemblyImports(wasi.getImportObject()),
        ...toWebAssemblyImports(options.imports),
      };
      const inst = await WebAssembly.instantiate(mod, imports);
      instance = inst;
      moduleCount += 1;
      readMemoryBytes();
      instantiateMs = Math.round(performance.now() - t0);
      try {
        if (typeof inst.exports["_start"] === "function") {
          wasi.start(inst);
        } else if (typeof inst.exports["_initialize"] === "function") {
          wasi.initialize(inst);
        }
      } catch (err) {
        recordJsError(
          Predicate.isError(err)
            ? toBrowserJsError(err.name, err.message, err.stack)
            : toBrowserJsError("Error", String(err)),
        );
        throw err;
      }
      readMemoryBytes();
    };

    const captureInitialMemory = () => {
      if (!snapshotEnabled) return;
      const mem = findPrimaryMemory(instance?.exports ?? null);
      if (mem) {
        initialMemorySnapshot = new Uint8Array(mem.buffer).slice();
      }
    };

    const tryRestoreInitialMemory = (): boolean => {
      if (!snapshotEnabled || !instance || !initialMemorySnapshot) return false;
      const mem = findPrimaryMemory(instance.exports);
      if (!mem || mem.buffer.byteLength !== initialMemorySnapshot.byteLength) return false;
      new Uint8Array(mem.buffer).set(initialMemorySnapshot);
      return true;
    };

    const runInProcess = async (t0: number, bytes?: Uint8Array) => {
      try {
        let mod = compiledModule;
        if (!mod && bytes) {
          const cacheKey = await computeWasmCacheKey(bytes, options.modulePath);
          mod = await getSharedCompiledModule(bytes, cacheKey);
        }
        if (!mod) throw new Error("WASM module bytes unavailable");
        compiledModule = mod;
        const inst = await WebAssembly.instantiate(mod, toWebAssemblyImports(options.imports));
        instance = inst;
        moduleCount += 1;
        readMemoryBytes();
        instantiateMs = Math.round(performance.now() - t0);
        const entryFn = options.entryExport ? inst.exports[options.entryExport] : undefined;
        if (typeof entryFn === "function") {
          uncheckedCast<() => void>(entryFn)();
          readMemoryBytes();
        }
        captureInitialMemory();
      } catch (err) {
        recordJsError(
          Predicate.isError(err)
            ? toBrowserJsError(err.name, err.message, err.stack)
            : toBrowserJsError("Error", String(err)),
        );
        throw err;
      }
    };

    const instantiateNow = async (bundleId?: string) => {
      const t0 = performance.now();
      if (runtime === "in-process" && compiledModule) {
        await runInProcess(t0);
        return;
      }
      const bytes = lastBytes ?? (await loadBytes(bundleId));
      lastBytes = bytes;
      if (runtime === "wasmtime") {
        await runWasmtime(t0);
        return;
      }
      if (runtime === "wasi") {
        await runWasi(bytes, t0);
        return;
      }
      await runInProcess(t0, bytes);
    };

    const buildEvalContext = (): WasmEvalContext => {
      const exports = instance?.exports ?? {};
      const memory = findPrimaryMemory(exports);
      const decoder = new TextDecoder();
      const encoder = new TextEncoder();
      return {
        exports,
        ...ifDefined(memory, (value) => ({ memory: value })),
        readUtf8(ptr: number, byteLength: number): string {
          if (!memory) throw new Error("WASM module does not export linear memory");
          return decoder.decode(new Uint8Array(memory.buffer, ptr, byteLength));
        },
        writeUtf8(ptr: number, text: string): number {
          if (!memory) throw new Error("WASM module does not export linear memory");
          const encoded = encoder.encode(text);
          new Uint8Array(memory.buffer, ptr, encoded.byteLength).set(encoded);
          return encoded.byteLength;
        },
        snapshotMemory(): Uint8Array | null {
          if (!memory) return null;
          return new Uint8Array(memory.buffer).slice();
        },
        restoreMemory(snapshot: Uint8Array): boolean {
          if (!memory || memory.buffer.byteLength !== snapshot.byteLength) return false;
          new Uint8Array(memory.buffer).set(snapshot);
          return true;
        },
      };
    };

    const getMetrics = (): WasmMetrics => {
      const bytes = readMemoryBytes();
      return {
        moduleCount,
        pendingCount: 0,
        wasmMemoryBytes: bytes,
        wasmMemoryPages: Math.round(bytes / 65536),
        peakWasmMemoryBytes: peakMemoryBytes,
        crossOriginIsolated: true,
        sharedArrayBufferAvailable: typeof SharedArrayBuffer !== "undefined",
        traps: [...wasmTraps],
        modules:
          moduleCount > 0
            ? [
                {
                  id: 1,
                  ...ifDefined(options.modulePath, (defined) => ({ name: defined })),
                  ...ifDefined(lastBytes?.byteLength, (defined) => ({ sizeBytes: defined })),
                  instantiateMs,
                  memoryBytes: bytes,
                  memoryPages: Math.round(bytes / 65536),
                  instantiatedAt: Date.now(),
                },
              ]
            : [],
      };
    };

    const service: RawDriverService = {
      beginFlow: () =>
        Effect.sync(() => {
          consoleLogs.length = 0;
          jsErrors.length = 0;
          wasmTraps.length = 0;
          // Sub-ms state reset between flows when memory size is unchanged.
          tryRestoreInitialMemory();
        }),

      launchApp: (bundleId) =>
        Effect.tryPromise({
          try: async () => {
            if (tryRestoreInitialMemory()) return;
            await instantiateNow(bundleId);
          },
          catch: (e) => new DriverError({ message: `WASM launchApp failed: ${formatError(e)}` }),
        }),

      stopApp: () =>
        Effect.sync(() => {
          if (!snapshotEnabled) instance = null;
        }),

      killApp: () =>
        Effect.sync(() => {
          instance = null;
          compiledModule = null;
          initialMemorySnapshot = null;
        }),

      clearAppState: (bundleId) =>
        Effect.tryPromise({
          try: async () => {
            consoleLogs.length = 0;
            jsErrors.length = 0;
            wasmTraps.length = 0;
            if (tryRestoreInitialMemory()) return;
            instance = null;
            if (compiledModule || lastBytes || options.modulePath || options.wasmBytes) {
              await instantiateNow(bundleId);
            }
          },
          catch: (e) =>
            new DriverError({ message: `WASM clearAppState failed: ${formatError(e)}` }),
        }),

      dumpHierarchy: Effect.tryPromise({
        try: async () => {
          if (!instance) return JSON.stringify(emptyRoot());
          const mem = findPrimaryMemory(instance.exports);
          if (options.treeProvider) {
            const tree = await options.treeProvider(instance.exports, mem);
            return JSON.stringify(tree);
          }
          // A compiled app (Rust, C++, Zig) can publish its own logical UI:
          //   spana_tree_json() -> pointer into linear memory
          //   spana_tree_len()  -> UTF-8 byte length
          // That is the whole contract: no JS bridge, no DOM shim.
          const treeFn = instance.exports["spana_tree_json"];
          if (typeof treeFn === "function" && mem) {
            const rawPtr: unknown = Reflect.apply(treeFn, undefined, []);
            const ptr = typeof rawPtr === "number" ? rawPtr : 0;
            const lenFn = instance.exports["spana_tree_len"];
            const rawLen: unknown =
              typeof lenFn === "function" ? Reflect.apply(lenFn, undefined, []) : 0;
            const len = typeof rawLen === "number" ? rawLen : 0;
            if (ptr > 0 && len > 0 && ptr + len <= mem.buffer.byteLength) {
              return new TextDecoder().decode(new Uint8Array(mem.buffer, ptr, len));
            }
          }
          return JSON.stringify({
            ...emptyRoot(),
            text: options.modulePath ?? "wasm-module",
            attributes: {
              exports: Object.keys(instance.exports).join(","),
              wasmMemoryBytes: String(readMemoryBytes()),
            },
          });
        },
        catch: (e) => new DriverError({ message: `WASM dumpHierarchy failed: ${formatError(e)}` }),
      }),

      evaluate: <T = unknown>(script: string | ((...args: never[]) => T), ...args: unknown[]) =>
        Effect.tryPromise({
          try: async (): Promise<T> => {
            if (!instance && (options.modulePath || options.wasmBytes)) {
              await instantiateNow();
            }
            const ctx = buildEvalContext();
            try {
              const res: unknown =
                typeof script === "function"
                  ? await uncheckedCast<(...callArgs: unknown[]) => T | Promise<T>>(script)(
                      ctx,
                      ...args,
                    )
                  : await evaluateWasmExpression(script, { ...ctx, memory: ctx.memory });
              readMemoryBytes();
              return uncheckedCast<T>(res);
            } catch (err) {
              recordJsError(
                Predicate.isError(err)
                  ? toBrowserJsError(err.name, err.message, err.stack)
                  : toBrowserJsError("Error", String(err)),
              );
              throw err;
            }
          },
          catch: (e) =>
            new DriverError({
              message: `WASM evaluate failed: ${Predicate.isError(e) ? e.message : String(e)}`,
            }),
        }),

      getWasmMetrics: () => Effect.sync(() => getMetrics()),
      getWasmTraps: () => Effect.sync(() => [...wasmTraps]),
      getConsoleLogs: () => Effect.sync(() => [...consoleLogs]),
      getJSErrors: () => Effect.sync(() => [...jsErrors]),

      // Locator taps arrive here as the centre of the element's bounds, so a
      // module that publishes a tree and hit-tests `spana_tap(x, y)` gets
      // `app.tap({ testID })` for free.
      tapAtCoordinate: (x, y) =>
        Effect.sync(() => {
          const fn = instance?.exports["spana_tap"];
          if (typeof fn === "function") Reflect.apply(fn, undefined, [x, y]);
        }),
      doubleTapAtCoordinate: (x, y) =>
        Effect.sync(() => {
          const fn = instance?.exports["spana_tap"];
          if (typeof fn === "function") {
            Reflect.apply(fn, undefined, [x, y]);
            Reflect.apply(fn, undefined, [x, y]);
          }
        }),
      longPressAtCoordinate: (x, y) =>
        Effect.sync(() => {
          const fn = instance?.exports["spana_tap"];
          if (typeof fn === "function") Reflect.apply(fn, undefined, [x, y]);
        }),
      swipe: () => Effect.void,
      // Text goes into a scratch buffer the module exposes, then the module
      // decides what to do with it: spana_scratch() -> ptr, spana_type(ptr, len).
      inputText: (text) =>
        Effect.sync(() => {
          const scratchFn = instance?.exports["spana_scratch"];
          const typeFn = instance?.exports["spana_type"];
          const mem = findPrimaryMemory(instance?.exports ?? null);
          if (typeof scratchFn !== "function" || typeof typeFn !== "function" || !mem) return;
          const rawPtr: unknown = Reflect.apply(scratchFn, undefined, []);
          const ptr = typeof rawPtr === "number" ? rawPtr : 0;
          const encoded = new TextEncoder().encode(text);
          if (!ptr || ptr + encoded.byteLength > mem.buffer.byteLength) return;
          new Uint8Array(mem.buffer, ptr, encoded.byteLength).set(encoded);
          Reflect.apply(typeFn, undefined, [ptr, encoded.byteLength]);
        }),
      pressKey: () => Effect.void,
      hideKeyboard: Effect.void,
      takeScreenshot: Effect.sync(() => new Uint8Array()),
      getDeviceInfo: Effect.sync(() => ({
        deviceId: options.modulePath ?? "wasm-in-process",
        name: `Spana WASM (${runtime}${compiledModule ? ", loaded" : ""})`,
        platform: "web" as const,
        isEmulator: false,
        screenWidth: 1280,
        screenHeight: 720,
        driverType: "wasm" as const,
      })),
      openLink: () => Effect.void,
      back: Effect.void,
      runBatch: (ops: readonly BatchStepOp[]) =>
        Effect.tryPromise({
          try: async (): Promise<BatchRunResponse> => {
            if (!instance && (options.modulePath || options.wasmBytes)) {
              await instantiateNow();
            }
            const steps: BatchStepResult[] = [];
            const evalCtx = buildEvalContext();
            const readTree = async (): Promise<Element> => {
              if (!instance) return emptyRoot();
              const mem = findPrimaryMemory(instance.exports);
              if (options.treeProvider) return options.treeProvider(instance.exports, mem);
              if (typeof instance.exports["spana_tree"] !== "function") return emptyRoot();
              const raw = await runEffectPromise(service.dumpHierarchy);
              return jsonToElement(Schema.decodeSync(WasmJsonSchema)(raw));
            };
            let cachedTree: Element | null = null;
            for (let i = 0; i < ops.length; i++) {
              const op = ops[i];
              if (!op) continue;
              const t0 = performance.now();
              try {
                if (op.op === "evaluate") {
                  await evaluateWasmExpression(op.expr, { ...evalCtx, memory: evalCtx.memory });
                  cachedTree = null;
                } else if (op.op === "expectVisible") {
                  cachedTree ??= await readTree();
                  if (!findElementForBatch(cachedTree, op.selector)?.visible) {
                    throw new Error(`WASM element not visible: ${JSON.stringify(op.selector)}`);
                  }
                } else if (op.op === "expectHidden") {
                  cachedTree ??= await readTree();
                  if (findElementForBatch(cachedTree, op.selector)?.visible) {
                    throw new Error(`WASM element still visible: ${JSON.stringify(op.selector)}`);
                  }
                } else if (op.op === "expectText") {
                  cachedTree ??= await readTree();
                  const el = findElementForBatch(cachedTree, op.selector);
                  const actual = el?.text ?? el?.value ?? "";
                  const matched = op.exact ? actual === op.text : actual.includes(op.text);
                  if (!matched) {
                    throw new Error(`expected "${op.text}", got "${actual}"`);
                  }
                } else if (op.op === "tap") {
                  cachedTree ??= await readTree();
                  const el = findElementForBatch(cachedTree, op.selector);
                  if (!el)
                    throw new Error(`WASM element not found: ${JSON.stringify(op.selector)}`);
                  const fn = instance?.exports["spana_tap"];
                  if (typeof fn === "function") {
                    Reflect.apply(fn, undefined, [
                      el.bounds.x + el.bounds.width / 2,
                      el.bounds.y + el.bounds.height / 2,
                    ]);
                  }
                  cachedTree = null;
                } else if (op.op === "fill") {
                  await runEffectPromise(service.inputText(op.text));
                  cachedTree = null;
                } else {
                  throw new Error(`Unsupported WASM batch op: ${op.op}`);
                }
                steps.push({
                  command: op.op,
                  selector: "selector" in op ? op.selector : undefined,
                  status: "passed",
                  durationMs: performance.now() - t0,
                });
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                steps.push({
                  command: op.op,
                  selector: "selector" in op ? op.selector : undefined,
                  status: "failed",
                  durationMs: performance.now() - t0,
                  error: msg,
                });
                return { ok: false, failedIndex: i, error: msg, steps };
              }
            }
            return { ok: true, steps };
          },
          catch: (e) => new DriverError({ message: `WASM runBatch failed: ${formatError(e)}` }),
        }),
    };

    return service;
  }).pipe(Effect.withSpan("Spana.createWasmDriver"));
}

/**
 * Pluggable `DriverAdapter` for headless WebAssembly / WASI testing.
 * Register via `registerDriverAdapter(createWasmDriverAdapter({ modulePath: "./app.wasm" }))`
 * or run directly with `executeFlow(flow, await runEffectPromise(createWasmDriver(...)))`.
 */
export function createWasmDriverAdapter(
  defaults: Partial<WasmDriverOptions> = {},
): DriverAdapter<WasmDriverOptions> {
  return defineDriverAdapter<WasmDriverOptions>({
    name: "wasm",
    platforms: ["wasm", "web"],
    engines: ["wasm", "wasi", "wasmtime"],
    description: "Headless WebAssembly & WASI driver adapter (in-process, node:wasi, or wasmtime)",
    async create(ctx) {
      const merged: WasmDriverOptions = {
        ...defaults,
        ...ctx.options,
        modulePath:
          ctx.options?.modulePath ??
          defaults.modulePath ??
          (ctx.appId.endsWith(".wasm") ? ctx.resolvePath(ctx.appId) : undefined),
      };
      const driver = await runEffectPromise(createWasmDriver(merged));
      return {
        driver,
        parseHierarchy: (raw) => jsonToElement(Schema.decodeSync(WasmJsonSchema)(raw)),
        cleanup: async () => {
          await runEffectPromise(driver.killApp(ctx.appId)).catch(() => {});
        },
        metadata: { runtime: merged.runtime ?? "in-process", modulePath: merged.modulePath },
      };
    },
  });
}
