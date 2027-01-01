/**
 * App state snapshots (`app.snapshot(name, setup)`): run the setup steps once per process, save
 * the page origin's state, and restore it in later flows instead of running the steps again.
 *
 * Saved: all cookies of the browser context, and for the current origin localStorage,
 * sessionStorage and IndexedDB (schema and records). IndexedDB values may hold Dates, Maps,
 * Sets, ArrayBuffers and typed arrays; a Blob or File fails the capture with a clear error.
 * Not saved: other origins' storage (their cookies are), service-worker caches, server state.
 */
import type { BrowserCookie, VirtualCredential } from "../drivers/raw-driver.js";
import { isRecord } from "../core/type-guards.js";

export interface StateSnapshot {
  origin: string;
  /** The page setup ended on; a restore opens it. */
  href: string;
  /** Passkeys of the virtual authenticator (WebAuthn.getCredentials), re-added on restore. */
  credentials: VirtualCredential[];
  cookies: BrowserCookie[];
  localStorage: Record<string, string>;
  sessionStorage: Record<string, string>;
  indexedDB: unknown[];
}

// Shared by capture and restore: a tagged JSON encoding for structured-clone values.
export const STATE_SNAPSHOT_CODEC = `
  // Driver transports can strip dangerous object keys, so snapshot data never uses raw keys.
  const keyEnc = (k) => {
    let out = "k";
    for (const c of k) out += (out === "k" ? "" : "-") + c.codePointAt(0).toString(36);
    return out;
  };
  const keyDec = (k) => {
    let out = "";
    for (const part of k.slice(1).split("-")) if (part) out += String.fromCodePoint(parseInt(part, 36));
    return out;
  };
  const encoding = new WeakSet();
  const enc = (v) => {
    if (v === undefined) return { __s: "u" };
    if (typeof v === "bigint") return { __s: "bi", v: String(v) };
    if (v === null || typeof v !== "object") {
      return typeof v === "number" && !Number.isFinite(v) ? { __s: "n", v: String(v) } : v;
    }
    if (encoding.has(v)) {
      throw new Error("app.snapshot(): an IndexedDB value is cyclic and cannot be saved");
    }
    encoding.add(v);
    try {
      if (v instanceof Date) return { __s: "d", v: String(v.getTime()) };
      if (v instanceof RegExp) return { __s: "re", v: [v.source, v.flags] };
      if (typeof Blob !== "undefined" && v instanceof Blob) {
        throw new Error("app.snapshot(): an IndexedDB value is a Blob or File, which cannot be saved");
      }
      if (v instanceof ArrayBuffer) return { __s: "ab", v: Array.from(new Uint8Array(v)) };
      if (ArrayBuffer.isView(v)) {
        return { __s: "ta", t: v.constructor.name, v: Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
      }
      if (v instanceof Map) return { __s: "m", v: Array.from(v, ([k, x]) => [enc(k), enc(x)]) };
      if (v instanceof Set) return { __s: "set", v: Array.from(v, enc) };
      if (Array.isArray(v)) return v.map(enc);
      const o = {};
      for (const k of Object.keys(v)) {
        Object.defineProperty(o, keyEnc(k), { value: enc(v[k]), enumerable: true, writable: true, configurable: true });
      }
      return { __s: "o", v: o };
    } finally {
      encoding.delete(v);
    }
  };
  const dec = (v) => {
    if (v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.map(dec);
    switch (v.__s) {
      case "u": return undefined;
      case "bi": return BigInt(v.v);
      case "n": return Number(v.v);
      case "d": { const time = Number(v.v); return new Date(Number.isNaN(time) && v.v !== "NaN" ? v.v : time); }
      case "re": return new RegExp(v.v[0], v.v[1]);
      case "ab": return new Uint8Array(v.v).buffer;
      case "ta": { const b = new Uint8Array(v.v).buffer; const C = globalThis[v.t] || Uint8Array; return C === DataView ? new DataView(b) : new C(b); }
      case "m": return new Map(v.v.map(([k, x]) => [dec(k), dec(x)]));
      case "set": return new Set(v.v.map(dec));
      case "o": { const o = {}; for (const k of Object.keys(v.v)) Object.defineProperty(o, keyDec(k), { value: dec(v.v[k]), enumerable: true, writable: true, configurable: true }); return o; }
      default: return v;
    }
  };
  const req = (r) => new Promise((ok, bad) => { r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
`;

export const CAPTURE_STATE_SCRIPT = `(async () => {
  ${STATE_SNAPSHOT_CODEC}
  const dump = (s) => { const o = {}; for (let i = 0; i < s.length; i++) { const k = s.key(i); Object.defineProperty(o, keyEnc(k), { value: s.getItem(k), enumerable: true, writable: true, configurable: true }); } return o; };
  const dbs = [];
  const infos = indexedDB.databases ? await indexedDB.databases() : [];
  for (const info of infos) {
    if (!info.name) continue;
    const db = await req(indexedDB.open(info.name));
    const stores = [];
    for (const storeName of Array.from(db.objectStoreNames)) {
      const store = db.transaction(storeName, "readonly").objectStore(storeName);
      const indexes = Array.from(store.indexNames, (n) => {
        const ix = store.index(n);
        return { name: n, keyPath: ix.keyPath, unique: ix.unique, multiEntry: ix.multiEntry };
      });
      const [keys, values] = await Promise.all([req(store.getAllKeys()), req(store.getAll())]);
      stores.push({
        name: storeName, keyPath: store.keyPath, autoIncrement: store.autoIncrement, indexes,
        records: keys.map((k, i) => [enc(k), enc(values[i])]),
      });
    }
    dbs.push({ name: info.name, version: db.version, stores });
    db.close();
  }
  return { href: location.href, origin: location.origin, localStorage: dump(localStorage), sessionStorage: dump(sessionStorage), indexedDB: dbs };
})()`;

/**
 * Restore into the current page. An existing database is filled in place (cleared, then
 * written) rather than deleted: the app may hold it open, and a delete would wait on it.
 */
export function buildRestoreStateScript(snapshot: StateSnapshot): string {
  // Only origin storage belongs in the page. Cookies and credentials use driver APIs.
  const { origin, localStorage, sessionStorage, indexedDB } = snapshot;
  const payloadJson = JSON.stringify({ origin, localStorage, sessionStorage, indexedDB });
  return `(async (s) => {
  ${STATE_SNAPSHOT_CODEC}
  if (location.origin !== s.origin) throw new Error("app.snapshot(): the page is on " + location.origin + ", the snapshot is for " + s.origin);
  localStorage.clear();
  for (const k of Object.keys(s.localStorage)) localStorage.setItem(keyDec(k), s.localStorage[k]);
  sessionStorage.clear();
  for (const k of Object.keys(s.sessionStorage)) sessionStorage.setItem(keyDec(k), s.sessionStorage[k]);
  for (const d of s.indexedDB) {
    const open = indexedDB.open(d.name, d.version);
    open.onupgradeneeded = () => {
      const db = open.result;
      for (const st of d.stores) {
        if (db.objectStoreNames.contains(st.name)) continue;
        const store = db.createObjectStore(st.name, { keyPath: st.keyPath, autoIncrement: st.autoIncrement });
        for (const ix of st.indexes) store.createIndex(ix.name, ix.keyPath, { unique: ix.unique, multiEntry: ix.multiEntry });
      }
    };
    const db = await req(open);
    const names = d.stores.map((st) => st.name).filter((n) => db.objectStoreNames.contains(n));
    if (names.length > 0) {
      const tx = db.transaction(names, "readwrite");
      for (const st of d.stores) {
        if (!names.includes(st.name)) continue;
        const store = tx.objectStore(st.name);
        store.clear();
        for (const [k, v] of st.records) {
          if (st.keyPath === null) store.put(dec(v), dec(k)); else store.put(dec(v));
        }
      }
      await new Promise((ok, bad) => { tx.oncomplete = ok; tx.onerror = () => bad(tx.error); tx.onabort = () => bad(tx.error); });
    }
    db.close();
  }
  return true;
})(JSON.parse(${JSON.stringify(payloadJson)}))`;
}

/** Empty this origin's localStorage, sessionStorage and IndexedDB (before setup runs again). */
export const CLEAR_ORIGIN_STATE_SCRIPT = `(async () => {
  try { localStorage.clear(); } catch {}
  try { sessionStorage.clear(); } catch {}
  const infos = indexedDB.databases ? await indexedDB.databases() : [];
  await Promise.all(infos.filter((d) => d.name).map((d) => new Promise((ok) => {
    const r = indexedDB.deleteDatabase(d.name);
    r.onsuccess = r.onerror = r.onblocked = () => ok(true);
  })));
  return true;
})()`;

/** Runtime type guard for cross-process deserialized `StateSnapshot` payloads. */
function isStateSnapshot(value: unknown): value is StateSnapshot {
  if (!isRecord(value)) return false;
  return (
    typeof value["origin"] === "string" &&
    typeof value["href"] === "string" &&
    Array.isArray(value["credentials"]) &&
    Array.isArray(value["cookies"]) &&
    isRecord(value["localStorage"]) &&
    isRecord(value["sessionStorage"]) &&
    Array.isArray(value["indexedDB"])
  );
}

/** The parent's shared queue (`--processes M`), which also shares snapshots between processes. */
function sharedQueueUrl(): string | undefined {
  return process.env["SPANA_QUEUE_URL"]?.replace(/\/+$/, "");
}

function postSharedSnapshot(path: string, payload: Record<string, unknown>): Promise<unknown> {
  const queueUrl = sharedQueueUrl();
  if (!queueUrl) return Promise.resolve();
  const claimant = process.env["SPANA_QUEUE_CLAIMANT"];
  return fetch(`${queueUrl}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(claimant ? { "x-spana-claimant": claimant } : {}),
    },
    body: JSON.stringify(payload),
  }).catch(() => undefined);
}

/** Another process's snapshot for `key`, or undefined when this process must create it. */
async function acquireSharedSnapshot(key: string): Promise<StateSnapshot | undefined> {
  const queueUrl = sharedQueueUrl();
  if (!queueUrl) return undefined;
  try {
    const claimant = process.env["SPANA_QUEUE_CLAIMANT"];
    const res = await fetch(`${queueUrl}/snapshot/acquire`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(claimant ? { "x-spana-claimant": claimant } : {}),
      },
      body: JSON.stringify({ key }),
    });
    const raw: unknown = res.ok ? await res.json() : undefined;
    return isRecord(raw) && raw["status"] === "hit" && isStateSnapshot(raw["snapshot"])
      ? raw["snapshot"]
      : undefined;
  } catch {
    return undefined; // Queue server unreachable: this process creates its own.
  }
}

/** Drop a snapshot that no longer validates from the other processes too. */
export function deleteSharedSnapshot(key: string): Promise<unknown> {
  return postSharedSnapshot("/snapshot/delete", { key });
}

async function captureOrShare(
  key: string,
  capture: () => Promise<StateSnapshot>,
): Promise<{ snapshot: StateSnapshot; created: boolean }> {
  const shared = await acquireSharedSnapshot(key);
  if (shared) return { snapshot: shared, created: false };
  try {
    const snapshot = await capture();
    await postSharedSnapshot("/snapshot/put", { key, snapshot });
    return { snapshot, created: true };
  } catch (error) {
    await postSharedSnapshot("/snapshot/fail", { key });
    throw error;
  }
}

/** Snapshots of this process, by name (and base URL). A pending entry makes concurrent flows wait. */
export const stateSnapshots = new Map<string, Promise<StateSnapshot | undefined>>();

/** Reserve the key before yielding, including when multiple waiters retry a failed setup. */
export async function acquireSnapshot(
  key: string,
  capture: () => Promise<StateSnapshot>,
): Promise<StateSnapshot | "created"> {
  for (;;) {
    const current = stateSnapshots.get(key);
    if (current) {
      const saved = await current;
      if (saved) return saved;
      continue;
    }
    const pending = Promise.resolve().then(() => captureOrShare(key, capture));
    const shared = pending.then(
      (r) => r.snapshot,
      () => undefined,
    );
    stateSnapshots.set(key, shared);
    try {
      const { snapshot, created } = await pending;
      return created ? "created" : snapshot;
    } catch (error) {
      if (stateSnapshots.get(key) === shared) stateSnapshots.delete(key);
      throw error;
    }
  }
}
