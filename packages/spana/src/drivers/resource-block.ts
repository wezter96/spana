// URL patterns for `execution.web.blockResources`, applied with CDP `Network.setBlockedURLs`.
// Chrome blocks matching requests in its network stack before they start, so requests that are
// not blocked are never paused (unlike Fetch-domain interception, which holds every request for
// a round trip to the test process). Chrome matches these as globs: `*` is any run of
// characters, `?` zero or one character, and backslash escapes either wildcard. The generated
// query patterns escape the literal separator so `*.png\?*` does not block `a.pngx`.

type ResourceBlockType = "image" | "font" | "media" | "stylesheet";

const EXTENSIONS: Record<ResourceBlockType, string[]> = {
  image: ["png", "jpg", "jpeg", "gif", "webp", "svg", "ico", "avif", "bmp"],
  font: ["woff", "woff2", "ttf", "otf", "eot"],
  media: ["mp4", "webm", "ogg", "mp3", "wav", "m4a", "mov"],
  stylesheet: ["css"],
};

function isResourceBlockType(type: string): type is ResourceBlockType {
  return new Set(["image", "font", "media", "stylesheet"]).has(type);
}

/** `Network.setBlockedURLs` patterns for the given resource types. */
export function resourceBlockPatterns(types: readonly string[]): string[] {
  const urls: string[] = [];
  const seen = new Set<ResourceBlockType>();
  for (const type of types) {
    if (!isResourceBlockType(type) || seen.has(type)) continue;
    seen.add(type);
    for (const ext of EXTENSIONS[type]) {
      urls.push(`*.${ext}`, `*.${ext}\\?*`, `*.${ext}#*`);
    }
  }
  return urls;
}

/** Chrome's glob match (`base::MatchPattern`): `*` any run, `?` zero or one character. */
export function matchesBlockPattern(url: string, pattern: string): boolean {
  const input = Array.from(url);
  const globChars = Array.from(pattern);
  type GlobToken = { kind: "literal"; char: string } | { kind: "star" | "question" };
  const tokens: GlobToken[] = [];
  for (let i = 0; i < globChars.length; i++) {
    const char = globChars[i];
    if (char === undefined) continue;
    if (char === "\\") {
      const escaped = globChars[i + 1];
      if (escaped !== undefined) tokens.push({ kind: "literal", char: escaped });
      i += 1;
    } else if (char === "*") {
      tokens.push({ kind: "star" });
    } else if (char === "?") {
      tokens.push({ kind: "question" });
    } else {
      tokens.push({ kind: "literal", char });
    }
  }

  let next = Array.from({ length: input.length + 1 }, (_, index) => index === input.length);
  for (let tokenIndex = tokens.length - 1; tokenIndex >= 0; tokenIndex--) {
    const token = tokens[tokenIndex];
    const current = Array.from({ length: input.length + 1 }, () => false);
    for (let inputIndex = input.length; inputIndex >= 0; inputIndex--) {
      if (!token) continue;
      if (token.kind === "literal") {
        current[inputIndex] = input[inputIndex] === token.char && next[inputIndex + 1] === true;
      } else if (token.kind === "question") {
        current[inputIndex] =
          next[inputIndex] === true || (inputIndex < input.length && next[inputIndex + 1] === true);
      } else {
        current[inputIndex] =
          next[inputIndex] === true ||
          (inputIndex < input.length && current[inputIndex + 1] === true);
      }
    }
    next = current;
  }
  return next[0] === true;
}
