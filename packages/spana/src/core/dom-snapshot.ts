/**
 * DOM snapshots for time-travel traces: the page serializes itself (no scripts, no handlers, live
 * form state, inlined CSSOM), Node sanitizes the string again and stores it once per content hash.
 * Pure module (no Node imports): Studio imports `parseDomSnapshots` from here.
 */

export interface DomRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DomSnapshotEntry {
  /** Sanitized, self-contained HTML. Absent when the page was over the size cap. */
  html?: string;
  truncated?: true;
  /** UTF-8 size of the serialized page. */
  bytes: number;
  url: string;
  title: string;
  viewport: { width: number; height: number };
  scroll: { x: number; y: number };
  /** Node wall clock when the snapshot was first taken. */
  timestampMs: number;
}

export interface StepDomSnapshotRef {
  beforeSnapshotId?: string;
  afterSnapshotId?: string;
  /** Element the action hit, in document coordinates (viewport rect + scroll at event time). */
  targetRect?: DomRect;
  /** Node wall clock around the action, to match console and network events to the step. */
  wallTimeMs: { start: number; end: number };
}

const DOM_SNAPSHOT_MAX_BYTES = 512 * 1024;
const DOM_SNAPSHOT_TOTAL_MAX_BYTES = 32 * 1024 * 1024;

// In-page serializer. A string because packages/spana has no DOM lib; String.raw keeps the regex
// backslashes. "before" arms capture-phase listeners that record the first element the action hits.
const DOM_SNAPSHOT_SCRIPT = String.raw`((phase, maxBytes) => {
  const w = window;
  const doc = document;
  const KEY = "__spanaDomSnapshotTarget";
  const hooked = Object.prototype.hasOwnProperty.call(w, KEY);
  let target;
  if (phase === "before") {
    if (!hooked) {
      Object.defineProperty(w, KEY, { value: null, writable: true, configurable: true });
      const record = (event) => {
        if (w[KEY] !== null) return;
        const el = event.target;
        if (!(el instanceof Element)) return;
        const r = el.getBoundingClientRect();
        w[KEY] = { x: r.left + w.scrollX, y: r.top + w.scrollY, width: r.width, height: r.height };
      };
      for (const type of ["pointerdown", "mousedown", "click", "focusin", "keydown", "input", "change", "mouseover"]) {
        w.addEventListener(type, record, { capture: true, passive: true });
      }
    }
    w[KEY] = null;
  } else if (hooked) {
    target = w[KEY] || undefined;
    w[KEY] = undefined;
  }

  const root = doc.documentElement.cloneNode(true);
  const fields = "input, textarea, option";
  const live = doc.querySelectorAll(fields);
  const copies = root.querySelectorAll(fields);
  if (live.length === copies.length) {
    live.forEach((el, i) => {
      const c = copies[i];
      if (el instanceof HTMLInputElement) {
        if (el.type === "checkbox" || el.type === "radio") {
          if (el.checked) c.setAttribute("checked", ""); else c.removeAttribute("checked");
        } else if (el.type === "password") {
          c.setAttribute("value", el.value ? "********" : "");
        } else if (el.type !== "file") {
          c.setAttribute("value", el.value);
        }
      } else if (el instanceof HTMLTextAreaElement) {
        c.textContent = el.value;
      } else if (el instanceof HTMLOptionElement) {
        if (el.selected) c.setAttribute("selected", ""); else c.removeAttribute("selected");
      }
    });
  }

  const absolutize = (css, base) => base ? css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (m, q, u) => {
    if (/^(data:|#)/i.test(u)) return m;
    try { return 'url("' + new URL(u, base).href.replace(/"/g, "%22") + '")'; } catch { return m; }
  }) : css;
  const cssOf = (sheet) => {
    try { return Array.from(sheet.cssRules, (r) => r.cssText).join("\n").replace(/<\/style/gi, "<\\/style"); }
    catch { return undefined; }
  };
  const inlineStyle = (sheet) => {
    const css = cssOf(sheet);
    if (css === undefined) return undefined;
    const style = doc.createElement("style");
    style.setAttribute("data-spana-inlined", "");
    if (sheet.media && sheet.media.mediaText) style.setAttribute("media", sheet.media.mediaText);
    style.textContent = absolutize(css, sheet.href);
    return style;
  };
  const sheets = 'style, link[rel~="stylesheet" i]';
  const liveSheets = doc.querySelectorAll(sheets);
  const copySheets = root.querySelectorAll(sheets);
  if (liveSheets.length === copySheets.length) {
    copySheets.forEach((node, i) => {
      const sheet = liveSheets[i].sheet;
      const style = sheet && inlineStyle(sheet);
      if (style) node.replaceWith(style);
    });
  }
  const head = root.querySelector("head") || root;
  for (const sheet of doc.adoptedStyleSheets || []) {
    const style = inlineStyle(sheet);
    if (style) head.appendChild(style);
  }

  root.querySelectorAll('script, noscript, base, meta[http-equiv], object, embed, link[rel~="preload" i], link[rel~="modulepreload" i], link[rel~="prefetch" i]').forEach((n) => n.remove());
  for (const el of [root, ...root.querySelectorAll("*")]) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const value = attr.value.replace(/[\u0000-\u0020]+/g, "").toLowerCase();
      if (name.startsWith("on") || name === "srcdoc" || /^(javascript|vbscript|data:text\/html)/.test(value)) {
        el.removeAttribute(attr.name);
      }
    }
    if (el.localName === "iframe" || el.localName === "frame") el.removeAttribute("src");
  }

  const html = "<!DOCTYPE html>" + root.outerHTML;
  const bytes = new TextEncoder().encode(html).length;
  return {
    html: bytes > maxBytes ? undefined : html,
    bytes,
    url: location.href,
    baseURI: doc.baseURI,
    title: doc.title,
    viewport: { width: w.innerWidth, height: w.innerHeight },
    scroll: { x: w.scrollX, y: w.scrollY },
    target,
  };
})`;

/** Expression for `driver.evaluate` that returns a raw snapshot for `store.add`. */
export function domSnapshotScript(
  phase: "before" | "after",
  maxBytes: number = DOM_SNAPSHOT_MAX_BYTES,
): string {
  return `${DOM_SNAPSHOT_SCRIPT}(${JSON.stringify(phase)}, ${Math.floor(maxBytes)})`;
}

const EVENT_HANDLER_ATTR = /([\s/"'])(on[a-z0-9_-]*|srcdoc)\s*=/gi;
const ATTR_VALUE = /=(\s*)("[^"]*"|'[^']*'|[^\s>"']+)/g;
const DANGEROUS_TAG = /<(?=\/?(?:script|base|meta|object|embed|frame|applet)(?![a-z0-9-]))/gi;
const ENTITY = /&(?:#x([0-9a-f]+)|#(\d+)|(tab|newline|colon));?/gi;
const NAMED_ENTITY: Record<string, string> = { tab: "\t", newline: "\n", colon: ":" };

function decodeAttrEntities(value: string): string {
  return value.replaceAll(ENTITY, (match, hex?: string, dec?: string, named?: string) => {
    if (named !== undefined) return NAMED_ENTITY[named.toLowerCase()] ?? match;
    const code = hex !== undefined ? Number.parseInt(hex, 16) : Number(dec);
    return Number.isSafeInteger(code) && code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

function isScriptUrl(rawValue: string): boolean {
  const unquoted = /^["']/.test(rawValue) ? rawValue.slice(1, -1) : rawValue;
  // Browsers ignore control characters and spaces inside a URL scheme ("java\tscript:").
  const normalized = Array.from(decodeAttrEntities(unquoted))
    .filter((c) => c.charCodeAt(0) > 0x20)
    .join("")
    .toLowerCase();
  return /^(?:javascript|vbscript|data:text\/html)/.test(normalized);
}

function sanitizePass(html: string): string {
  return html
    .replaceAll(EVENT_HANDLER_ATTR, "$1data-spana-blocked-$2=")
    .replaceAll(ATTR_VALUE, (match, space: string, value: string) =>
      isScriptUrl(value) ? `=${space}"#"` : match,
    )
    .replaceAll(DANGEROUS_TAG, "&lt;");
}

/**
 * String backstop for the in-page strip: escapes script-like tags, renames `on*=` attributes and
 * blanks `javascript:` values. The `<iframe sandbox="">` the viewer uses is the real boundary.
 */
export function sanitizeSnapshotHtml(html: string): string {
  let current = html;
  // Passes only grow escapes, so this settles in two or three rounds.
  for (let round = 0; round < 8; round++) {
    const next = sanitizePass(current);
    if (next === current) return next;
    current = next;
  }
  return current;
}

function escapeAttr(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
}

function withBase(html: string, baseUri: string | undefined): string {
  if (!baseUri || !/^(?:https?|file):/i.test(baseUri)) return html;
  const tag = `<base href="${escapeAttr(baseUri)}">`;
  const head = /<head(?:\s[^>]*)?>/i.exec(html);
  if (head)
    return (
      html.slice(0, head.index + head[0].length) + tag + html.slice(head.index + head[0].length)
    );
  return tag + html;
}

/** 64-bit content hash (two FNV-1a lanes); pure so it also runs in Studio. */
function hashText(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995);
  }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parsePoint(value: unknown): { x: number; y: number } | undefined {
  if (!isRecord(value)) return undefined;
  const x = finite(value.x);
  const y = finite(value.y);
  return x === undefined || y === undefined ? undefined : { x, y };
}

function parseSize(value: unknown): { width: number; height: number } | undefined {
  if (!isRecord(value)) return undefined;
  const width = finite(value.width);
  const height = finite(value.height);
  if (width === undefined || height === undefined || width < 0 || height < 0) return undefined;
  return { width, height };
}

/** A rect from page or file data, or undefined when any field is missing or not finite. */
export function parseDomRect(value: unknown): DomRect | undefined {
  const pos = parsePoint(value);
  const size = parseSize(value);
  return pos && size ? { ...pos, ...size } : undefined;
}

type DomSnapshotMeta = Omit<DomSnapshotEntry, "html" | "truncated">;

function parseMeta(value: Record<string, unknown>): DomSnapshotMeta | undefined {
  const viewport = parseSize(value.viewport);
  const scroll = parsePoint(value.scroll);
  const bytes = finite(value.bytes);
  const timestampMs = finite(value.timestampMs);
  if (!viewport || !scroll || bytes === undefined || timestampMs === undefined) return undefined;
  if (typeof value.url !== "string" || typeof value.title !== "string") return undefined;
  return { bytes, url: value.url, title: value.title, viewport, scroll, timestampMs };
}

function toEntry(meta: DomSnapshotMeta, html: string | undefined): DomSnapshotEntry {
  return html === undefined ? { ...meta, truncated: true } : { ...meta, html };
}

/**
 * `trace.domSnapshots` from a trace file. Older traces have none; malformed entries are dropped.
 * A Map, so ids like `__proto__` from a hand-edited file never reach Object.prototype.
 */
export function parseDomSnapshots(value: unknown): Map<string, DomSnapshotEntry> {
  const snapshots = new Map<string, DomSnapshotEntry>();
  if (!isRecord(value)) return snapshots;
  for (const [id, raw] of Object.entries(value)) {
    const meta = isRecord(raw) ? parseMeta(raw) : undefined;
    if (meta && isRecord(raw)) {
      snapshots.set(id, toEntry(meta, typeof raw.html === "string" ? raw.html : undefined));
    }
  }
  return snapshots;
}

export interface DomSnapshotStore {
  /** Unique snapshots by id, ready for `trace.json`. */
  readonly snapshots: Record<string, DomSnapshotEntry>;
  /** Store a raw result of `domSnapshotScript`; returns its id and the action target, if any. */
  add(raw: unknown, timestampMs: number): { id?: string; target?: DomRect };
}

export function createDomSnapshotStore(
  maxBytes: number = DOM_SNAPSHOT_MAX_BYTES,
  totalMaxBytes: number = DOM_SNAPSHOT_TOTAL_MAX_BYTES,
): DomSnapshotStore {
  const snapshots: Record<string, DomSnapshotEntry> = {};
  let totalBytes = 0;
  return {
    snapshots,
    add(raw, timestampMs) {
      if (!isRecord(raw)) return {};
      const target = parseDomRect(raw.target);
      const meta = parseMeta({ ...raw, timestampMs });
      if (!meta) return target ? { target } : {};
      const baseUri = typeof raw.baseURI === "string" ? raw.baseURI : undefined;
      const html =
        typeof raw.html === "string"
          ? withBase(sanitizeSnapshotHtml(raw.html), baseUri)
          : undefined;
      const size = html === undefined ? 0 : new TextEncoder().encode(html).length;
      const kept = size <= maxBytes ? html : undefined;
      const stored = kept === undefined ? 0 : size;
      const entry = toEntry({ ...meta, bytes: kept ? size : Math.max(size, meta.bytes) }, kept);
      const { viewport: vp, scroll } = entry;
      const id = hashText(
        [
          kept ?? `truncated:${entry.bytes}`,
          entry.url,
          vp.width,
          vp.height,
          scroll.x,
          scroll.y,
        ].join("\n"),
      );
      if (!Object.hasOwn(snapshots, id)) {
        if (totalBytes + stored > totalMaxBytes) return target ? { target } : {};
        totalBytes += stored;
        snapshots[id] = entry;
      }
      return target ? { id, target } : { id };
    },
  };
}
