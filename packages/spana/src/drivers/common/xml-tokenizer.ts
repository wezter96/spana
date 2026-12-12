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

const XML_ENTITY_RE = /&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g;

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
        // Above U+10FFFF String.fromCodePoint throws: keep the text as-is.
        return cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
      }
    }
  });
}

function isWhitespaceCode(code: number): boolean {
  // ASCII fast path: space, \t, \n, \v, \f, \r
  if (code <= 0x20) return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  // Non-ASCII whitespace (NBSP, BOM, line/paragraph sep, etc.)
  return (
    code === 0xa0 ||
    code === 0xfeff ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  );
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

export function parseAttributes(tagContent: string): ParsedAttr {
  // Null prototype: an attribute named "__proto__" from the device stays plain data.
  const attrs = createNullProtoAttrs();
  const len = tagContent.length;
  let i = 0;
  // Equivalent to scanning /([\w-]+)="([^"]*)"/g without per-call RegExp allocation.
  while (i < len) {
    // Find start of a [\w-]+ token
    if (!isAttrNameCode(tagContent.charCodeAt(i))) {
      i++;
      continue;
    }
    const nameStart = i;
    i++;
    while (i < len && isAttrNameCode(tagContent.charCodeAt(i))) i++;
    if (i + 1 < len && tagContent.charCodeAt(i) === 61 && tagContent.charCodeAt(i + 1) === 34) {
      // Matched key="
      const valStart = i + 2;
      const valEnd = tagContent.indexOf('"', valStart);
      if (valEnd === -1) break;
      const key = tagContent.slice(nameStart, i);
      const rawVal = tagContent.slice(valStart, valEnd);
      attrs[key] = rawVal.includes("&") ? decodeXmlEntities(rawVal) : rawVal;
      i = valEnd + 1;
    }
  }
  return attrs;
}

/**
 * Parses XML into a flat array of root-level RawNode trees using a
 * position-based tokenizer.
 *
 * @param xml       The full XML string to parse
 * @param wrapperTag  The top-level wrapper element to skip (e.g. "hierarchy" or "AppiumAUT")
 */
export function tokenizeXML(xml: string, wrapperTag: string): RawNode[] {
  const len = xml.length;
  let pos = 0;

  function skipWhitespace() {
    while (pos < len && isWhitespaceCode(xml.charCodeAt(pos))) pos++;
  }

  function parseNode(): RawNode | null {
    skipWhitespace();
    if (pos >= len) return null;

    // Text content: jump directly to the next '<' in O(1) via indexOf.
    if (xml.charCodeAt(pos) !== 60 /* '<' */) {
      const nextLt = xml.indexOf("<", pos);
      pos = nextLt === -1 ? len : nextLt;
      return null;
    }
    pos++; // consume '<'
    if (pos >= len) return null;

    const first = xml.charCodeAt(pos);
    // Skip XML declaration, comments, processing instructions ('?' = 63, '!' = 33)
    if (first === 63 || first === 33) {
      const close = xml.indexOf(">", pos);
      if (close === -1) {
        pos = len;
        return null;
      }
      pos = close + 1;
      return null; // signal to caller to retry
    }

    // Closing tag ('/' = 47)?
    if (first === 47) {
      const close = xml.indexOf(">", pos);
      if (close === -1) {
        pos = len;
        return null;
      }
      pos = close + 1;
      return null; // signals end of current parent
    }

    // Read tag name
    const tagStart = pos;
    while (pos < len && !isTagNameStopCode(xml.charCodeAt(pos))) pos++;
    const tagName = xml.slice(tagStart, pos);

    // Read until end of opening tag
    const tagBodyStart = pos;
    let selfClosing = false;
    let bodyEnd = len; // stays at the end when the tag is cut off
    // Find the closing '>' (may span chars including quoted strings)
    let quoteCode = 0; // 0 = not in quote, 34 = '"', 39 = "'"
    while (pos < len) {
      const code = xml.charCodeAt(pos);
      if (quoteCode !== 0) {
        if (code === quoteCode) quoteCode = 0;
      } else if (code === 34 || code === 39) {
        quoteCode = code;
      } else if (
        code === 47 /* '/' */ &&
        pos + 1 < len &&
        xml.charCodeAt(pos + 1) === 62 /* '>' */
      ) {
        selfClosing = true;
        bodyEnd = pos;
        pos += 2;
        break;
      } else if (code === 62 /* '>' */) {
        bodyEnd = pos;
        pos++;
        break;
      }
      pos++;
    }

    const attrs =
      bodyEnd > tagBodyStart
        ? parseAttributes(xml.slice(tagBodyStart, bodyEnd))
        : createNullProtoAttrs();

    const node: RawNode = { tagName, attrs, children: [] };

    if (!selfClosing) {
      // Parse children until we get a closing tag signal
      while (pos < len) {
        skipWhitespace();
        if (pos >= len) break;
        if (xml.charCodeAt(pos) === 60 && pos + 1 < len && xml.charCodeAt(pos + 1) === 47) {
          // Consume closing tag
          const close = xml.indexOf(">", pos);
          pos = close === -1 ? len : close + 1;
          break;
        }
        const child = parseNode();
        if (child !== null) {
          node.children.push(child);
        }
      }
    }

    return node;
  }

  // Top-level: skip wrapper tag and collect root children
  const roots: RawNode[] = [];
  const closingWrapper = `/${wrapperTag}`;
  while (pos < len) {
    skipWhitespace();
    if (pos >= len) break;

    if (xml.charCodeAt(pos) !== 60 /* '<' */) {
      const nextLt = xml.indexOf("<", pos);
      if (nextLt === -1) break;
      pos = nextLt;
      continue;
    }

    // Peek at tag name
    const peek = pos + 1;
    let nameEnd = peek < len && xml.charCodeAt(peek) === 47 /* '/' */ ? peek + 1 : peek;
    while (nameEnd < len && !isTagNameStopCode(xml.charCodeAt(nameEnd))) nameEnd++;
    const peekName = xml.slice(peek, nameEnd);

    if (peekName === wrapperTag) {
      // Skip the wrapper opening tag
      const close = xml.indexOf(">", pos);
      if (close === -1) break;
      pos = close + 1;
      continue;
    }

    if (peekName === closingWrapper) {
      const close = xml.indexOf(">", pos);
      if (close !== -1) pos = close + 1;
      break;
    }

    if (peekName.startsWith("?") || peekName.startsWith("!")) {
      const close = xml.indexOf(">", pos);
      if (close === -1) break; // no ">" left: nothing more to parse
      pos = close + 1;
      continue;
    }

    const node = parseNode();
    if (node !== null) {
      roots.push(node);
    }
  }

  return roots;
}
