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
const MAX_IFRAME_DEPTH = 2;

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

  const MAX_CANVAS_DATA_URL_LEN = 64 * 1024;
  const MAX_DEPTH = ${MAX_IFRAME_DEPTH};
  const SKIP_TAGS = new Set(["script", "noscript", "base", "meta", "object", "embed", "applet"]);
  const SKIP_REL = new Set(["preload", "modulepreload", "prefetch"]);
  const SKIP_SCROLL_WRAP = new Set([
    "input",
    "textarea",
    "select",
    "iframe",
    "frame",
    "canvas",
    "img",
    "video",
    "audio",
    "svg",
    "template",
    "option",
    "optgroup",
  ]);
  const FLEX_GRID_PROPS = [
    "display",
    "flex-direction",
    "flex-wrap",
    "justify-content",
    "align-items",
    "align-content",
    "row-gap",
    "column-gap",
    "grid-template-columns",
    "grid-template-rows",
    "grid-auto-flow",
    "grid-auto-rows",
    "grid-auto-columns",
  ];
  const XHTML_NS = "http://www.w3.org/1999/xhtml";
  const targetDoc = doc.implementation && doc.implementation.createHTMLDocument
    ? doc.implementation.createHTMLDocument("")
    : doc;

  const isSafeValue = (value) => {
    const normalized = String(value).replace(/[\u0000-\u0020]+/g, "").toLowerCase();
    return !/^(javascript|vbscript|data:text\/html)/.test(normalized);
  };

  const copySafeAttrs = (srcEl, dstEl, skipNames) => {
    for (const attr of Array.from(srcEl.attributes)) {
      const name = attr.name.toLowerCase();
      if (
        name.startsWith("on") ||
        name === "srcdoc" ||
        name === "data-spana-iframe" ||
        name === "data-spana-srcdoc" ||
        (skipNames && skipNames.has(name)) ||
        !isSafeValue(attr.value)
      ) {
        continue;
      }
      dstEl.setAttribute(attr.name, attr.value);
    }
  };

  const absolutize = (css, base) => base ? css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (m, q, u) => {
    if (/^(data:|#)/i.test(u)) return m;
    try { return 'url("' + new URL(u, base).href.replace(/"/g, "%22") + '")'; } catch { return m; }
  }) : css;

  const cssOf = (sheet) => {
    try { return Array.from(sheet.cssRules, (r) => r.cssText).join("\n").replace(/<\/style/gi, "<\\/style"); }
    catch { return undefined; }
  };

  const inlineStyle = (sheet, fallbackBase) => {
    const css = cssOf(sheet);
    if (css === undefined) return undefined;
    const style = targetDoc.createElement("style");
    style.setAttribute("data-spana-inlined", "");
    if (sheet.media && sheet.media.mediaText) style.setAttribute("media", sheet.media.mediaText);
    const base = sheet.href || fallbackBase;
    style.textContent = absolutize(css, base && /^(?:https?|file):/i.test(base) ? base : undefined);
    return style;
  };

  const appendAdoptedStyles = (sheets, parent, fallbackBase) => {
    for (const sheet of sheets || []) {
      const style = inlineStyle(sheet, fallbackBase);
      if (style) parent.appendChild(style);
    }
  };

  const rasterizeCanvas = (el, ownerDoc) => {
    if (!(el.width > 0 && el.height > 0 && typeof el.toDataURL === "function")) return null;
    let dataUrl;
    try {
      const candidate = el.toDataURL("image/png");
      if (
        typeof candidate === "string" &&
        candidate.startsWith("data:image/png;base64,") &&
        candidate.length <= MAX_CANVAS_DATA_URL_LEN
      ) {
        dataUrl = candidate;
      }
    } catch {
      return null;
    }
    if (!dataUrl) return null;
    const img = targetDoc.createElement("img");
    copySafeAttrs(el, img, new Set(["src"]));
    img.setAttribute("data-spana-canvas", "1");
    img.setAttribute("src", dataUrl);
    img.setAttribute("width", String(el.width));
    img.setAttribute("height", String(el.height));
    const styleParts = [];
    const existingStyle = img.getAttribute("style");
    if (existingStyle) styleParts.push(existingStyle);
    try {
      const ownerWin = ownerDoc.defaultView;
      const cs = ownerWin && ownerWin.getComputedStyle ? ownerWin.getComputedStyle(el) : null;
      if (cs) {
        if (cs.display === "block") styleParts.push("display:block");
        if (cs.boxSizing) styleParts.push("box-sizing:" + cs.boxSizing);
        if (cs.width && cs.width !== "auto") styleParts.push("width:" + cs.width);
        if (cs.height && cs.height !== "auto") styleParts.push("height:" + cs.height);
      }
    } catch {}
    if (styleParts.length) img.setAttribute("style", styleParts.join(";"));
    return img;
  };

  const cloneNode = (node, ownerDoc, depth) => {
    if (node.nodeType === 3) return targetDoc.createTextNode(node.nodeValue || "");
    if (node.nodeType === 8) return targetDoc.createComment(node.nodeValue || "");
    if (node.nodeType !== 1) return null;

    const el = node;
    const ns = el.namespaceURI;
    const isHtml = !ns || ns === XHTML_NS;
    const tag = (el.localName || "").toLowerCase();

    if (isHtml && SKIP_TAGS.has(tag)) return null;

    if (isHtml && tag === "link") {
      const relTokens = (el.getAttribute("rel") || "").toLowerCase().split(/\s+/).filter(Boolean);
      if (relTokens.some((t) => SKIP_REL.has(t))) return null;
      if (relTokens.includes("stylesheet") && el.sheet) {
        const style = inlineStyle(el.sheet, ownerDoc.baseURI);
        if (style) return style;
      }
    }

    if (isHtml && tag === "style" && el.sheet) {
      const style = inlineStyle(el.sheet, ownerDoc.baseURI);
      if (style) return style;
    }

    if (isHtml && tag === "canvas") {
      const img = rasterizeCanvas(el, ownerDoc);
      if (img) return img;
    }

    const copy = isHtml
      ? targetDoc.createElement(el.localName)
      : targetDoc.createElementNS(ns, el.localName);

    const skipAttrs = isHtml && (tag === "iframe" || tag === "frame") ? new Set(["src"]) : null;
    copySafeAttrs(el, copy, skipAttrs);

    if (isHtml && tag === "input") {
      const type = (el.type || "").toLowerCase();
      if (type === "checkbox" || type === "radio") {
        if (el.checked) copy.setAttribute("checked", ""); else copy.removeAttribute("checked");
      } else if (type === "password") {
        copy.setAttribute("value", el.value ? "********" : "");
      } else if (type !== "file") {
        copy.setAttribute("value", el.value);
      }
      return copy;
    }

    if (isHtml && tag === "textarea") {
      copy.textContent = el.value;
      return copy;
    }

    if (isHtml && tag === "option") {
      if (el.selected) copy.setAttribute("selected", ""); else copy.removeAttribute("selected");
    }

    if (isHtml && tag === "iframe" && depth < MAX_DEPTH) {
      let innerDoc = null;
      try { innerDoc = el.contentDocument; } catch { innerDoc = null; }
      if (innerDoc && innerDoc.documentElement) {
        const innerRoot = cloneNode(innerDoc.documentElement, innerDoc, depth + 1);
        if (innerRoot) {
          const innerHead = innerRoot.querySelector("head") || innerRoot;
          appendAdoptedStyles(innerDoc.adoptedStyleSheets, innerHead, innerDoc.baseURI);
          const innerHtml = "<!DOCTYPE html>" + innerRoot.outerHTML;
          if (new TextEncoder().encode(innerHtml).length <= maxBytes) {
            copy.setAttribute("data-spana-iframe", "1");
            copy.setAttribute("data-spana-srcdoc", innerHtml);
          }
        }
      }
      return copy;
    }

    if (el.shadowRoot) {
      const tmpl = targetDoc.createElement("template");
      tmpl.setAttribute("shadowrootmode", "open");
      for (const srChild of Array.from(el.shadowRoot.childNodes)) {
        const clonedSrChild = cloneNode(srChild, ownerDoc, depth);
        if (clonedSrChild) tmpl.content.appendChild(clonedSrChild);
      }
      appendAdoptedStyles(el.shadowRoot.adoptedStyleSheets, tmpl.content, ownerDoc.baseURI);
      copy.appendChild(tmpl);
    }

    const clonedChildren = [];
    for (const child of Array.from(el.childNodes)) {
      const clonedChild = cloneNode(child, ownerDoc, depth);
      if (clonedChild) clonedChildren.push(clonedChild);
    }

    const sx = el.scrollLeft || 0;
    const sy = el.scrollTop || 0;
    const shouldWrapScroll =
      isHtml &&
      tag !== "html" &&
      tag !== "body" &&
      !SKIP_SCROLL_WRAP.has(tag) &&
      (sx > 0 || sy > 0) &&
      (el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth);

    if (shouldWrapScroll) {
      if (sy > 0) copy.setAttribute("data-spana-scroll-top", String(Math.round(sy * 100) / 100));
      if (sx > 0) copy.setAttribute("data-spana-scroll-left", String(Math.round(sx * 100) / 100));
      const existingStyle = copy.getAttribute("style");
      copy.setAttribute("style", (existingStyle ? existingStyle + ";" : "") + "overflow:hidden");
      const wrapper = targetDoc.createElement("div");
      wrapper.setAttribute("data-spana-scroll-inner", "1");
      const wrapStyles = ["transform:translate(" + -sx + "px," + -sy + "px)"];
      try {
        const ownerWin = ownerDoc.defaultView;
        const cs = ownerWin && ownerWin.getComputedStyle ? ownerWin.getComputedStyle(el) : null;
        if (cs && (cs.display.includes("flex") || cs.display.includes("grid"))) {
          for (const prop of FLEX_GRID_PROPS) {
            const val = cs.getPropertyValue(prop);
            if (val) wrapStyles.push(prop + ":" + val);
          }
        }
      } catch {}
      wrapper.setAttribute("style", wrapStyles.join(";"));
      for (const c of clonedChildren) wrapper.appendChild(c);
      copy.appendChild(wrapper);
    } else {
      for (const c of clonedChildren) copy.appendChild(c);
    }

    return copy;
  };

  const root = cloneNode(doc.documentElement, doc, 0);
  if (!root) {
    return {
      html: undefined,
      bytes: 0,
      url: location.href,
      baseURI: doc.baseURI,
      title: doc.title,
      viewport: { width: w.innerWidth, height: w.innerHeight },
      scroll: { x: w.scrollX, y: w.scrollY },
      target,
    };
  }
  const head = root.querySelector("head") || root;
  appendAdoptedStyles(doc.adoptedStyleSheets, head, doc.baseURI);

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

const DANGEROUS_TAGS = new Set([
  "script",
  "noscript",
  "meta",
  "base",
  "object",
  "embed",
  "frame",
  "applet",
]);
const ENTITY = /&(?:#x([0-9a-f]+)|#(\d+)|(tab|newline|colon|sol));?/gi;
const NAMED_ENTITY: Record<string, string> = { tab: "\t", newline: "\n", colon: ":", sol: "/" };
const HTML_ATTR_ENTITY = /&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi;
const HTML_NAMED_ENTITY: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function isAsciiAlpha(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z");
}

/** Where a browser ends a tag name: at white space, "/" or ">", and nowhere else. */
function isTagNameChar(ch: string): boolean {
  return !isWhitespace(ch) && ch !== "/" && ch !== ">";
}

/**
 * Text this scanner takes for a name, a value or a comment can be live markup to a browser (inside
 * `<title>`, after `<!-->`). With no "<" left in it, both readings are inert.
 */
function escapeTagOpeners(text: string): string {
  return text.replaceAll("<", "&lt;");
}

function isWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

function unquoteAttrValue(raw: string): string {
  if (raw.length >= 1 && (raw[0] === '"' || raw[0] === "'")) {
    const quote = raw[0];
    return raw.length >= 2 && raw[raw.length - 1] === quote ? raw.slice(1, -1) : raw.slice(1);
  }
  return raw;
}

function decodeAttrEntities(value: string): string {
  return value.replaceAll(ENTITY, (match, hex?: string, dec?: string, named?: string) => {
    if (named !== undefined) return NAMED_ENTITY[named.toLowerCase()] ?? match;
    const code = hex !== undefined ? Number.parseInt(hex, 16) : Number(dec);
    return Number.isSafeInteger(code) && code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

function decodeHtmlEntities(value: string): string {
  return value.replaceAll(HTML_ATTR_ENTITY, (match, hex?: string, dec?: string, named?: string) => {
    if (named !== undefined) return HTML_NAMED_ENTITY[named.toLowerCase()] ?? match;
    const code = hex !== undefined ? Number.parseInt(hex, 16) : Number(dec);
    return Number.isSafeInteger(code) && code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

function isScriptUrl(rawValue: string): boolean {
  const unquoted = unquoteAttrValue(rawValue);
  // Browsers ignore control characters and spaces inside a URL scheme ("java\tscript:").
  const normalized = Array.from(decodeAttrEntities(unquoted))
    .filter((c) => c.charCodeAt(0) > 0x20)
    .join("")
    .toLowerCase();
  return /^(?:javascript|vbscript|data:text\/html)/.test(normalized);
}

type TagToken =
  | { kind: "sep"; raw: string }
  | {
      kind: "attr";
      name: string;
      wsBeforeEq: string;
      hasEq: boolean;
      wsAfterEq: string;
      rawValue: string;
    };

interface TagBody {
  tokens: TagToken[];
  closed: boolean;
  next: number;
}

const STYLE_END = /<\/style(?=[\t\n\f\r />])/gi;
const TAG_OPENER = /<(?=[a-z/])/gi;
const CSS_STRING_COMMENT_OR_OPENER =
  /"(?:\\[^]|[^"\\\n])*"?|'(?:\\[^]|[^'\\\n])*'?|\/\*[^]*?(?:\*\/|$)|<(?=[a-z/])/gi;

/** Where the text of a style sheet ends, given its opening tag; `next` of the tag when it has none. */
function styleSheetEnd(html: string, tagName: string, body: TagBody): number {
  const last = body.tokens.at(-1);
  const selfClosing = last?.kind === "sep" && last.raw === "/"; // `<svg><style/>`
  if (tagName.toLowerCase() !== "style" || !body.closed || selfClosing) return body.next;
  STYLE_END.lastIndex = body.next;
  return STYLE_END.exec(html)?.index ?? html.length;
}

/**
 * A browser reads a style sheet as text, except inside `<svg>`, where tags in it are live. So no "<"
 * may touch a letter: in a string `\3c ` means the same to CSS, elsewhere (`@media (400px<width)`) a
 * space does.
 */
function escapeStyleSheet(css: string): string {
  return css.replaceAll(CSS_STRING_COMMENT_OR_OPENER, (part) =>
    part === "<" ? "< " : part.replaceAll(TAG_OPENER, "\\3c "),
  );
}

/** Cuts a tag's attributes where the HTML standard's tokenizer does. */
function scanTagBody(input: string, start: number): TagBody {
  const tokens: TagToken[] = [];
  let i = start;
  const skipWhitespace = (): string => {
    const from = i;
    while (i < input.length && isWhitespace(input[i] ?? "")) i += 1;
    return input.slice(from, i);
  };
  while (i < input.length) {
    const ch = input[i] ?? "";
    if (ch === ">") return { tokens, closed: true, next: i + 1 };
    if (isWhitespace(ch) || ch === "/") {
      tokens.push({ kind: "sep", raw: ch });
      i += 1;
      continue;
    }
    const nameStart = i;
    i += 1; // a leading "=" belongs to the name
    while (i < input.length && isTagNameChar(input[i] ?? "") && input[i] !== "=") i += 1;
    const name = input.slice(nameStart, i);
    const wsBeforeEq = skipWhitespace();
    if (input[i] !== "=") {
      tokens.push({ kind: "attr", name, wsBeforeEq, hasEq: false, wsAfterEq: "", rawValue: "" });
      continue;
    }
    i += 1;
    const wsAfterEq = skipWhitespace();
    const valueStart = i;
    const quote = input[i];
    if (quote === '"' || quote === "'") {
      const end = input.indexOf(quote, i + 1);
      i = end === -1 ? input.length : end + 1;
    } else {
      while (i < input.length && !isWhitespace(input[i] ?? "") && input[i] !== ">") i += 1;
    }
    const rawValue = input.slice(valueStart, i);
    tokens.push({ kind: "attr", name, wsBeforeEq, hasEq: true, wsAfterEq, rawValue });
  }
  return { tokens, closed: false, next: i };
}

function serializeTokens(tokens: TagToken[], closed: boolean): string {
  let out = "";
  for (const token of tokens) {
    if (token.kind === "sep") {
      out += token.raw;
    } else if (!token.hasEq) {
      out += token.name + token.wsBeforeEq;
    } else {
      out += `${token.name}${token.wsBeforeEq}=${token.wsAfterEq}${token.rawValue}`;
    }
  }
  return closed ? `${out}>` : out;
}

function sanitizePass(html: string): string {
  let out = "";
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, lt);
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      const next = end === -1 ? html.length : end + 3;
      out += `<${escapeTagOpeners(html.slice(lt + 1, next))}`;
      i = next;
      continue;
    }
    if (html.slice(lt, lt + 9).toLowerCase() === "<!doctype") {
      const gt = html.indexOf(">", lt + 9);
      const next = gt === -1 ? html.length : gt + 1;
      out += `<${escapeTagOpeners(html.slice(lt + 1, next))}`;
      i = next;
      continue;
    }
    const isClosing = html[lt + 1] === "/";
    const nameStart = lt + (isClosing ? 2 : 1);
    const first = html[nameStart] ?? "";
    if (!isAsciiAlpha(first)) {
      out += "<";
      i = lt + 1;
      continue;
    }
    let nameEnd = nameStart + 1;
    while (nameEnd < html.length && isTagNameChar(html[nameEnd] ?? "")) nameEnd += 1;
    const tagName = escapeTagOpeners(html.slice(nameStart, nameEnd));
    const lowerTag = tagName.toLowerCase();
    const prefix = DANGEROUS_TAGS.has(lowerTag)
      ? isClosing
        ? `&lt;/${tagName}`
        : `&lt;${tagName}`
      : isClosing
        ? `</${tagName}`
        : `<${tagName}`;
    const body = scanTagBody(html, nameEnd);
    for (let t = 0; t < body.tokens.length; t++) {
      const token = body.tokens[t];
      if (token?.kind !== "attr") continue;
      const name = escapeTagOpeners(token.name);
      const blocked = token.hasEq && /^(?:on|srcdoc$)/i.test(name);
      body.tokens[t] = {
        ...token,
        name: blocked ? `data-spana-blocked-${name}` : name,
        rawValue: isScriptUrl(token.rawValue) ? '"#"' : escapeTagOpeners(token.rawValue),
      };
    }
    out += prefix + serializeTokens(body.tokens, body.closed);
    i = isClosing ? body.next : styleSheetEnd(html, tagName, body);
    out += escapeStyleSheet(html.slice(body.next, i));
  }
  return out;
}

/**
 * Tag-aware backstop for the in-page strip: escapes script-like tags and renames `on*=`/`srcdoc=`
 * attributes and blanks `javascript:` values ONLY inside HTML tags, leaving visible text intact.
 * The `<iframe sandbox="">` the viewer uses is the real boundary.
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
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/**
 * Promote `data-spana-iframe="1" data-spana-srcdoc="..."` attributes (set by `domSnapshotScript`
 * for accessible same-origin iframes) into real escaped `srcdoc="..."` attributes after running
 * `sanitizeSnapshotHtml` recursively on the decoded inner document (up to `MAX_IFRAME_DEPTH`).
 */
function restoreSanitizedIframes(html: string, depth = 0): string {
  let out = "";
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, lt);
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      const next = end === -1 ? html.length : end + 3;
      out += html.slice(lt, next);
      i = next;
      continue;
    }
    const first = html[lt + 1] ?? "";
    if (!isAsciiAlpha(first)) {
      out += "<";
      i = lt + 1;
      continue;
    }
    let nameEnd = lt + 2;
    while (nameEnd < html.length && isTagNameChar(html[nameEnd] ?? "")) nameEnd += 1;
    const tagName = html.slice(lt + 1, nameEnd);
    const body = scanTagBody(html, nameEnd);
    if (tagName.toLowerCase() === "iframe") {
      const hasMarker = body.tokens.some(
        (t) =>
          t.kind === "attr" &&
          t.hasEq &&
          t.name.toLowerCase() === "data-spana-iframe" &&
          unquoteAttrValue(t.rawValue) === "1",
      );
      const nextTokens: TagToken[] = [];
      for (const token of body.tokens) {
        if (token.kind === "attr" && token.name.toLowerCase() === "data-spana-srcdoc") {
          if (hasMarker && token.hasEq && depth < MAX_IFRAME_DEPTH) {
            const decoded = decodeHtmlEntities(unquoteAttrValue(token.rawValue));
            const sanitizedInner = restoreSanitizedIframes(
              sanitizeSnapshotHtml(decoded),
              depth + 1,
            );
            nextTokens.push({
              ...token,
              name: "srcdoc",
              rawValue: `"${escapeAttr(sanitizedInner)}"`,
            });
          }
          continue;
        }
        nextTokens.push(token);
      }
      out += `<${tagName}` + serializeTokens(nextTokens, body.closed);
    } else {
      out += html.slice(lt, body.next);
    }
    i = styleSheetEnd(html, tagName, body);
    out += html.slice(body.next, i);
  }
  return out;
}

function withBase(html: string, baseUri: string | undefined): string {
  if (!baseUri || !/^(?:https?|file):/i.test(baseUri)) return html;
  const tag = `<base href="${escapeAttr(baseUri)}">`;
  const head = /<head(?=[\t\n\f\r />])/i.exec(html);
  if (head) {
    const body = scanTagBody(html, head.index + 5);
    if (body.closed) return html.slice(0, body.next) + tag + html.slice(body.next);
  }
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
  if (!Number.isInteger(bytes) || bytes < 0 || timestampMs < 0) return undefined;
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
          ? withBase(restoreSanitizedIframes(sanitizeSnapshotHtml(raw.html)), baseUri)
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
