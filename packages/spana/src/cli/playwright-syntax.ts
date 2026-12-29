// Token ranges are half-open. Keep offsets into the original file so expressions
// (including callbacks passed to evaluate and route) need never be reprinted.
export interface Span {
  start: number;
  end: number;
}
export interface Edit extends Span {
  code: string;
}

const closes = new Map([
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
]);
const regexPrefix =
  /^(?:[=(:;,!&|?{}[+*%~<>^-]|=>|return|throw|case|yield|await|typeof|void|delete|in|of)$/;
const newline = /[\r\n\u2028\u2029]/;

function literalEnd(source: string, start: number, quote: string): number {
  let inClass = false;
  for (let i = start + 1; i < source.length; i++) {
    const ch = source.charAt(i);
    if (ch === "\\") {
      i++;
    } else if (ch === quote && !inClass) {
      if (quote === "/") {
        while (/[a-z]/i.test(source.charAt(i + 1))) i++;
      }
      return i + 1;
    } else if (ch === "\n" || ch === "\r" || (quote === "/" && newline.test(ch))) {
      return i;
    } else if (quote === "/") {
      if (ch === "[") inClass = true;
      if (ch === "]") inClass = false;
    }
  }
  return source.length;
}

export class Syntax {
  private readonly tokens: string[] = [];
  private readonly offsets: number[] = [];
  private readonly pairs = new Map<number, number>();
  private readonly comments: { index: number; text: string }[] = [];
  readonly source: string;

  constructor(source: string) {
    this.source = source;
    const stack: number[] = [];
    // In template interpolations, scan JS normally but suppress token emission
    // until the outermost template closes. No recursion on hostile input.
    const templates: number[] = [];
    let templateStart = 0;
    let inText = false;
    let previous = "";
    let canRegex = true;
    for (let i = 0; i < source.length;) {
      const start = i;
      const ch = source.charAt(i++);
      if (inText) {
        if (ch === "\\") i++;
        else if (ch === "$" && source.charAt(i) === "{") {
          i++;
          templates.push(0);
          inText = false;
          canRegex = true;
        } else if (ch === "`") {
          inText = false;
          canRegex = false;
          if (!templates.length) {
            this.offsets.push(templateStart);
            this.tokens.push(source.slice(templateStart, i));
          }
        }
        continue;
      }
      const next = source.charAt(i);
      if (/\s/.test(ch)) continue;
      if (ch === "/" && (next === "/" || next === "*")) {
        if (next === "/") {
          while (i < source.length && !newline.test(source.charAt(i))) i++;
        } else {
          const close = source.indexOf("*/", i + 1);
          i = close < 0 ? source.length : close + 2;
        }
        if (!templates.length)
          this.comments.push({ index: this.length, text: source.slice(start, i) });
        continue;
      }
      if (ch === "`") {
        if (!templates.length) templateStart = start;
        inText = true;
        continue;
      }
      if (ch === "'" || ch === '"' || (ch === "/" && canRegex)) {
        i = literalEnd(source, start, ch);
      } else if (/[\w$]/.test(ch)) {
        while (/[\w$]/.test(source.charAt(i))) i++;
      } else if ((ch === "=" && next === ">") || ((ch === "-" || ch === "+") && ch === next)) {
        i++;
      }
      const token = source.slice(start, i);
      canRegex = regexPrefix.test(token);
      const depth = templates.at(-1);
      if (depth !== undefined) {
        if (ch === "{") templates[templates.length - 1] = depth + 1;
        if (ch === "}" && depth > 0) templates[templates.length - 1] = depth - 1;
        if (ch === "}" && depth === 0) {
          templates.pop();
          inText = true;
        }
        continue;
      }
      const index = this.length;
      this.offsets.push(start);
      this.tokens.push(token);
      if (closes.has(token)) stack.push(index);
      else if (token === ")" || token === "}" || token === "]") {
        const open = stack.pop();
        if (open !== undefined && closes.get(this.at(open)) === token) {
          this.pairs.set(open, index);
          canRegex = token === ")" && /^(if|while|for|with)$/.test(this.at(open - 1));
        }
      }
      if (previous === "." && token !== ".") canRegex = false;
      previous = token;
    }
  }

  get length(): number {
    return this.tokens.length;
  }

  at(index: number): string {
    return this.tokens[index] ?? "";
  }

  offset(index: number): number {
    return this.offsets[index] ?? this.source.length;
  }

  close(index: number): number {
    return this.pairs.get(index) ?? -1;
  }

  next(index: number): number {
    return (this.pairs.get(index) ?? index) + 1;
  }

  raw({ start, end }: Span): string {
    return start < end
      ? this.source.slice(this.offset(start), this.offset(end - 1) + this.at(end - 1).length)
      : "";
  }

  parts(open: number): Span[] {
    const end = this.close(open);
    const parts: Span[] = [];
    let start = open + 1;
    for (let i = start; i < end; i = this.next(i)) {
      if (this.at(i) !== ",") continue;
      parts.push({ start, end: i });
      start = i + 1;
    }
    if (start < end) parts.push({ start, end });
    return parts;
  }

  // Move comments inside a replaced call next to it, retaining comments
  // already copied verbatim as part of a nested expression.
  render(edits: Edit[]): string {
    let output = "";
    let cursor = 0;
    let comment = 0;
    for (const { start, end, code } of edits.toSorted(
      (a, b) => a.start - b.start || a.end - b.end,
    )) {
      const offset = this.offset(start);
      output += this.source.slice(cursor, offset);
      while (comment < this.comments.length) {
        const item = this.comments[comment];
        if (!item || item.index >= end) break;
        if (item.index > start && !code.includes(item.text)) output += item.text + "\n";
        comment++;
      }
      output += code;
      cursor = end === start ? offset : this.offset(end - 1) + this.at(end - 1).length;
    }
    return output + this.source.slice(cursor);
  }
}
