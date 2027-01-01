import { describe, expect, test } from "bun:test";
import {
  buildDomFillScript,
  buildDomWaitForHiddenScript,
  buildDomWaitForSelectorScript,
} from "./dom-channel-wait-scripts.js";
import { uncheckedCast } from "../core/unchecked-generic.js";

type Selector = Parameters<typeof buildDomWaitForSelectorScript>[0];

function sel(input: unknown): Selector {
  return uncheckedCast<Selector>(input);
}

function scanJsonValue(text: string, start: number): { value: unknown; end: number } {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") {
      depth--;
      if (depth === 0) {
        return { value: JSON.parse(text.slice(start, i + 1)), end: i + 1 };
      }
    }
  }
  throw new Error("unterminated json in script tail");
}

const SIMPLE_LITERAL = /^-?\d+|true|false|null/;

function invocationArgs(script: string): unknown[] {
  const start = script.lastIndexOf("})(");
  if (start < 0) throw new Error("no invocation tail found");
  const tail = script.slice(start + 3).replace(/\)\s*;?\s*$/, "");
  const args: unknown[] = [];
  let pos = 0;
  while (pos < tail.length) {
    const ch = tail[pos];
    if (ch === "{" || ch === "[") {
      const scanned = scanJsonValue(tail, pos);
      args.push(scanned.value);
      pos = scanned.end;
    } else if (ch === '"') {
      let end = pos + 1;
      while (end < tail.length) {
        if (tail[end] === "\\") end += 2;
        else if (tail[end] === '"') break;
        else end++;
      }
      args.push(JSON.parse(tail.slice(pos, end + 1)));
      pos = end + 1;
    } else {
      const match = SIMPLE_LITERAL.exec(tail.slice(pos));
      if (!match) throw new Error(`unparseable literal at ${pos}: ${tail.slice(pos, pos + 20)}`);
      const raw = match[0];
      if (raw === "true") args.push(true);
      else if (raw === "false") args.push(false);
      else if (raw === "null") args.push(null);
      else args.push(Number(raw));
      pos += raw.length;
    }
    if (tail[pos] === ",") pos += 2;
    else break;
  }
  return args;
}

async function hasSyntaxError(script: string): Promise<boolean> {
  try {
    await import(`data:text/javascript,${encodeURIComponent(script)}`);
    return false;
  } catch (error) {
    return error instanceof SyntaxError;
  }
}

describe("generated wait scripts are syntactically valid javascript", () => {
  test("every builder output parses as a program", async () => {
    const scripts = [
      buildDomWaitForSelectorScript(sel({ testID: "a" })),
      buildDomWaitForHiddenScript(sel({ text: "x" })),
      buildDomFillScript(sel({ testID: "f" }), "hello"),
    ];
    for (const script of scripts) {
      expect(await hasSyntaxError(script)).toBe(false);
    }
  });

  test("hostile selector content cannot break out of its json embedding", async () => {
    const evil = 'x"; } maliciousCode(); //';
    const script = buildDomWaitForSelectorScript(sel({ testID: evil }));
    expect(script).toContain(JSON.stringify(evil));
    expect(await hasSyntaxError(script)).toBe(false);
  });

  test("hostile fill values stay inside their json string", () => {
    const evil = '"; alert(1); //';
    const script = buildDomFillScript(sel({ testID: "f" }), evil);
    expect(script).toContain(JSON.stringify(evil));
  });
});

describe("timeout and quiet-ms clamping boundaries", () => {
  function timeoutOf(script: string): unknown {
    return invocationArgs(script)[1];
  }

  test("tiny timeouts clamp to the 10ms floor", () => {
    expect(timeoutOf(buildDomWaitForSelectorScript(sel("x"), { timeoutMs: 1 }))).toBe(10);
    expect(timeoutOf(buildDomWaitForSelectorScript(sel("x"), { timeoutMs: 0 }))).toBe(10);
    expect(timeoutOf(buildDomWaitForSelectorScript(sel("x"), { timeoutMs: -500 }))).toBe(10);
  });

  test("fractional timeouts round before clamping", () => {
    expect(timeoutOf(buildDomWaitForSelectorScript(sel("x"), { timeoutMs: 10.4 }))).toBe(10);
    expect(timeoutOf(buildDomWaitForSelectorScript(sel("x"), { timeoutMs: 10.5 }))).toBe(11);
  });

  test("NaN timeouts degrade to the default instead of corrupting the script", () => {
    const script = buildDomWaitForSelectorScript(sel("x"), { timeoutMs: Number.NaN });
    expect(timeoutOf(script)).toBe(5000);
  });

  test("infinite timeouts degrade to the default", () => {
    for (const inf of [Infinity, -Infinity]) {
      const script = buildDomWaitForSelectorScript(sel("x"), { timeoutMs: inf });
      expect(timeoutOf(script)).toBe(5000);
    }
  });

  test("the same degradation applies to hidden-wait and fill scripts", () => {
    const hidden = invocationArgs(buildDomWaitForHiddenScript(sel("x"), { timeoutMs: Number.NaN }));
    expect(hidden[1]).toBe(5000);
    const fill = invocationArgs(buildDomFillScript(sel("x"), "v", { timeoutMs: Infinity }));
    expect(fill[2]).toBe(5000);
  });

  test("idle quiet ms clamps at 50 and degrades non-finite input", () => {
    const args = invocationArgs(buildDomWaitForSelectorScript(sel("x"), { idleQuietMs: 5 }));
    expect(args[5]).toBe(50);
    const nan = invocationArgs(
      buildDomWaitForSelectorScript(sel("x"), { idleQuietMs: Number.NaN }),
    );
    expect(nan[5]).toBe(250);
  });
});

describe("wait script numeric and boolean argument boundaries", () => {
  test("non-finite stableFrames fall back to the action default", () => {
    const nan = invocationArgs(
      buildDomWaitForSelectorScript(sel("x"), { forAction: true, stableFrames: Number.NaN }),
    );
    const dflt = invocationArgs(buildDomWaitForSelectorScript(sel("x"), { forAction: true }));
    expect(nan[6]).toBe(dflt[6]);
    const inf = invocationArgs(buildDomWaitForSelectorScript(sel("x"), { stableFrames: Infinity }));
    expect(inf[6]).toBe(0);
  });

  test("negative stableFrames pass through as the smart auto sentinel", () => {
    const args = invocationArgs(buildDomWaitForSelectorScript(sel("x"), { stableFrames: -1 }));
    expect(args[6]).toBe(-1);
  });

  test("force zeroes stability and hit-test requirements", () => {
    const args = invocationArgs(
      buildDomWaitForSelectorScript(sel("x"), { force: true, forAction: true }),
    );
    expect(args[6]).toBe(0);
    expect(args[7]).toBe(false);
  });

  test("fill verifyDelayMs clamps at zero and degrades non-finite to the sentinel", () => {
    const zero = invocationArgs(buildDomFillScript(sel("x"), "v", { verifyDelayMs: -5 }));
    expect(zero[4]).toBe(0);
    const nan = invocationArgs(buildDomFillScript(sel("x"), "v", { verifyDelayMs: Number.NaN }));
    expect(nan[4]).toBe(-1);
    const unset = invocationArgs(buildDomFillScript(sel("x"), "v", {}));
    expect(unset[4]).toBe(-1);
  });

  test("boolean flags serialize as literal true/false in order", () => {
    const args = invocationArgs(
      buildDomWaitForSelectorScript(sel("x"), { forAction: true, failFastWhenIdle: true }),
    );
    expect(args[2]).toBe(true);
    expect(args[4]).toBe(true);
    expect(typeof args[2]).toBe("boolean");
  });
});

describe("selector serialization round-trip boundaries", () => {
  test("the embedded selector parses back to the original shape", () => {
    for (const input of [{ testID: "a" }, { text: "t", exact: true }, { css: ".x" }]) {
      const script = buildDomWaitForSelectorScript(sel(input));
      const args = invocationArgs(script);
      expect(args[0]).toMatchObject(input);
    }
  });

  test("unicode and control characters survive embedding exactly", () => {
    const script = buildDomWaitForSelectorScript(sel({ testID: "émoji🎉\nnewline" }));
    const args = invocationArgs(script);
    expect(uncheckedCast<{ testID: string }>(args[0]).testID).toBe("émoji🎉\nnewline");
  });
});
