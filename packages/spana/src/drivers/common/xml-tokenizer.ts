/**
 * Shared XML tokenizer for mobile page source parsing.
 * Used by both Android (UiAutomator2) and iOS (WDA) drivers.
 */

export interface ParsedAttr {
  [key: string]: string;
}

export interface RawNode {
  tagName: string;
  attrs: ParsedAttr;
  children: RawNode[];
}

interface XmlCursor {
  readonly xml: string;
  readonly len: number;
  pos: number;
}

interface OpeningTagScan {
  readonly bodyEnd: number;
  readonly selfClosing: boolean;
}

const XML_ENTITY_RE = /&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g;

const NON_ASCII_WHITESPACE = new Set([
  0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
]);

function decodeXmlEntities(value: string): string {
  if (!value.includes("&")) return value;
  return value.replaceAll(XML_ENTITY_RE, (match, entity: string) => {
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default: {
        // The regex only lets "#x<hex>" and "#<digits>" reach here.
        const cp = entity.startsWith("#x")
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
        // Above U+10FFFF String.fromCodePoint throws, and surrogate code points are not scalar values.
        return cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff) ? String.fromCodePoint(cp) : match;
      }
    }
  });
}

function isWhitespaceCode(code: number): boolean {
  // ASCII fast path: space, \t, \n, \v, \f, \r
  if (code <= 0x20) return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  if (code < 0xa0) return false;
  // Non-ASCII whitespace (NBSP, BOM, line/paragraph sep, etc.)
  return (code >= 0x2000 && code <= 0x200a) || NON_ASCII_WHITESPACE.has(code);
}

function isTagNameStopCode(code: number): boolean {
  // '/' (47), '>' (62), or whitespace
  return code === 47 || code === 62 || isWhitespaceCode(code);
}

function isAttrNameCode(code: number): boolean {
  // Matches [\w-] -> [A-Za-z0-9_-]
  return (
    (code >= 97 && code <= 122) || // a-z
    (code >= 65 && code <= 90) || // A-Z
    (code >= 48 && code <= 57) || // 0-9
    code === 95 || // _
    code === 45 // -
  );
}

/**
 * Extracts all XML attributes from a tag string as a key→value map.
 * Works on the raw text of an opening tag (after stripping the tag name).
 */
function createNullProtoAttrs(): ParsedAttr {
  const attrs: ParsedAttr = {};
  Object.setPrototypeOf(attrs, null);
  return attrs;
}

function skipWhitespaceIn(input: string, start: number): number {
  let pos = start;
  while (pos < input.length && isWhitespaceCode(input.charCodeAt(pos))) pos++;
  return pos;
}

export function parseAttributes(tagContent: string): ParsedAttr {
  // Null prototype: an attribute named "__proto__" from the device stays plain data.
  const attrs = createNullProtoAttrs();
  const len = tagContent.length;
  let i = 0;
  // Equivalent to scanning key="value" or key='value' pairs without per-call RegExp allocation.
  while (i < len) {
    // Find start of a [\w-]+ token
    if (!isAttrNameCode(tagContent.charCodeAt(i))) {
      i++;
      continue;
    }
    const nameStart = i;
    i++;
    while (i < len && isAttrNameCode(tagContent.charCodeAt(i))) i++;
    let cursor = skipWhitespaceIn(tagContent, i);
    if (tagContent.charCodeAt(cursor) === 61) {
      cursor = skipWhitespaceIn(tagContent, cursor + 1);
      const quoteCode = tagContent.charCodeAt(cursor);
      if (quoteCode === 34 || quoteCode === 39) {
        const valStart = cursor + 1;
        const valEnd = tagContent.indexOf(String.fromCharCode(quoteCode), valStart);
        if (valEnd === -1) break;
        const key = tagContent.slice(nameStart, i);
        const rawVal = tagContent.slice(valStart, valEnd);
        attrs[key] = rawVal.includes("&") ? decodeXmlEntities(rawVal) : rawVal;
        i = valEnd + 1;
      }
    }
  }
  return attrs;
}

function skipWhitespace(c: XmlCursor): void {
  while (c.pos < c.len && isWhitespaceCode(c.xml.charCodeAt(c.pos))) c.pos++;
}

function skipToNextTag(c: XmlCursor): boolean {
  const nextLt = c.xml.indexOf("<", c.pos);
  if (nextLt === -1) {
    c.pos = c.len;
    return false;
  }
  c.pos = nextLt;
  return true;
}

function skipPastClose(c: XmlCursor): boolean {
  const close = c.xml.indexOf(">", c.pos);
  if (close === -1) {
    c.pos = c.len;
    return false;
  }
  c.pos = close + 1;
  return true;
}

function skipSpecialTag(c: XmlCursor, tagStart: number): void {
  if (c.xml.charCodeAt(tagStart + 1) === 63 /* '?' */) {
    const close = c.xml.indexOf("?>", tagStart + 2);
    c.pos = close === -1 ? c.len : close + 2;
    return;
  }
  if (c.xml.startsWith("!--", tagStart + 1)) {
    const close = c.xml.indexOf("-->", tagStart + 4);
    c.pos = close === -1 ? c.len : close + 3;
    return;
  }
  if (c.xml.startsWith("![CDATA[", tagStart + 1)) {
    const close = c.xml.indexOf("]]>", tagStart + 9);
    c.pos = close === -1 ? c.len : close + 3;
    return;
  }
  c.pos = tagStart + 1;
  skipPastClose(c);
}

function readTagName(c: XmlCursor): string {
  const tagStart = c.pos;
  while (c.pos < c.len && !isTagNameStopCode(c.xml.charCodeAt(c.pos))) c.pos++;
  return c.xml.slice(tagStart, c.pos);
}

function isSelfClosingAt(xml: string, len: number, pos: number): boolean {
  return pos + 1 < len && xml.charCodeAt(pos) === 47 /* '/' */ && xml.charCodeAt(pos + 1) === 62;
}

function isClosingTagAt(xml: string, len: number, pos: number): boolean {
  return pos + 1 < len && xml.charCodeAt(pos) === 60 /* '<' */ && xml.charCodeAt(pos + 1) === 47;
}

function scanOpeningTagBody(c: XmlCursor): OpeningTagScan {
  const { xml, len } = c;
  let quoteCode = 0; // 0 = not in quote, 34 = '"', 39 = "'"
  while (c.pos < len) {
    const code = xml.charCodeAt(c.pos);
    if (quoteCode !== 0) {
      if (code === quoteCode) quoteCode = 0;
    } else if (code === 34 || code === 39) {
      quoteCode = code;
    } else if (isSelfClosingAt(xml, len, c.pos)) {
      const bodyEnd = c.pos;
      c.pos += 2;
      return { bodyEnd, selfClosing: true };
    } else if (code === 62 /* '>' */) {
      const bodyEnd = c.pos;
      c.pos++;
      return { bodyEnd, selfClosing: false };
    }
    c.pos++;
  }
  return { bodyEnd: len, selfClosing: false };
}

interface NodeStart {
  readonly node: RawNode;
  readonly selfClosing: boolean;
}

function scanNodeStart(c: XmlCursor): NodeStart | null {
  skipWhitespace(c);
  if (c.pos >= c.len) return null;

  // Text content: jump directly to the next '<' in O(1) via indexOf.
  if (c.xml.charCodeAt(c.pos) !== 60 /* '<' */) {
    skipToNextTag(c);
    return null;
  }
  c.pos++; // consume '<'
  if (c.pos >= c.len) return null;

  const first = c.xml.charCodeAt(c.pos);
  // Skip XML declarations, comments, CDATA, processing instructions, or closing tags.
  if (first === 63 || first === 33) {
    skipSpecialTag(c, c.pos - 1);
    return null;
  }
  if (first === 47) {
    skipPastClose(c);
    return null;
  }

  const tagName = readTagName(c);
  const tagBodyStart = c.pos;
  const { bodyEnd, selfClosing } = scanOpeningTagBody(c);
  const attrs =
    bodyEnd > tagBodyStart
      ? parseAttributes(c.xml.slice(tagBodyStart, bodyEnd))
      : createNullProtoAttrs();

  return { node: { tagName, attrs, children: [] }, selfClosing };
}

function parseNode(c: XmlCursor): RawNode | null {
  const start = scanNodeStart(c);
  if (start === null) return null;
  const root = start.node;
  if (start.selfClosing) return root;

  // Keep parent nodes on an explicit stack: mobile page sources can nest deeply
  // enough to exhaust the JS call stack if each child recurses into parseNode.
  const stack: RawNode[] = [root];
  while (c.pos < c.len) {
    skipWhitespace(c);
    if (c.pos >= c.len) break;
    if (isClosingTagAt(c.xml, c.len, c.pos)) {
      skipPastClose(c);
      stack.pop();
      if (stack.length === 0) return root;
      continue;
    }
    const child = scanNodeStart(c);
    if (child !== null) {
      stack.at(-1)?.children.push(child.node);
      if (!child.selfClosing) stack.push(child.node);
    }
  }
  return root;
}

function peekTopLevelTagName(c: XmlCursor): string {
  const peek = c.pos + 1;
  let nameEnd = peek < c.len && c.xml.charCodeAt(peek) === 47 /* '/' */ ? peek + 1 : peek;
  while (nameEnd < c.len && !isTagNameStopCode(c.xml.charCodeAt(nameEnd))) nameEnd++;
  return c.xml.slice(peek, nameEnd);
}

function stepTopLevel(
  c: XmlCursor,
  wrapperTag: string,
  closingWrapper: string,
  roots: RawNode[],
): boolean {
  skipWhitespace(c);
  if (c.pos >= c.len) return false;

  if (c.xml.charCodeAt(c.pos) !== 60 /* '<' */) {
    return skipToNextTag(c);
  }

  const peekName = peekTopLevelTagName(c);
  if (peekName === closingWrapper) {
    skipPastClose(c);
    return false;
  }
  if (peekName === wrapperTag) {
    c.pos += 1 + wrapperTag.length;
    scanOpeningTagBody(c);
    return c.pos < c.len;
  }
  const node = parseNode(c);
  if (node !== null) {
    roots.push(node);
  }
  return true;
}

/**
 * Parses XML into a flat array of root-level RawNode trees using a
 * position-based tokenizer.
 *
 * @param xml       The full XML string to parse
 * @param wrapperTag  The top-level wrapper element to skip (e.g. "hierarchy" or "AppiumAUT")
 */
export function tokenizeXML(xml: string, wrapperTag: string): RawNode[] {
  const c: XmlCursor = { xml, len: xml.length, pos: 0 };
  const roots: RawNode[] = [];
  const closingWrapper = `/${wrapperTag}`;
  while (c.pos < c.len && stepTopLevel(c, wrapperTag, closingWrapper, roots)) {
    // advance
  }
  return roots;
}
