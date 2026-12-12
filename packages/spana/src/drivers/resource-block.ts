// URL patterns for `execution.web.blockResources`, applied with CDP `Network.setBlockedURLs`.
// Chrome blocks matching requests in its network stack before they start, so requests that are
// not blocked are never paused (unlike Fetch-domain interception, which holds every request for
// a round trip to the test process). Chrome matches these as globs: `*` is any run of
// characters, `?` any one character, so `*.png?*` also covers `a.png?v=3` and `a.png#x`.

export type ResourceBlockType = "image" | "font" | "media" | "stylesheet";

const EXTENSIONS: Record<ResourceBlockType, string[]> = {
  image: ["png", "jpg", "jpeg", "gif", "webp", "svg", "ico", "avif", "bmp"],
  font: ["woff", "woff2", "ttf", "otf", "eot"],
  media: ["mp4", "webm", "ogg", "mp3", "wav", "m4a", "mov"],
  stylesheet: ["css"],
};

function isResourceBlockType(type: string): type is ResourceBlockType {
  return type === "image" || type === "font" || type === "media" || type === "stylesheet";
}

/** `Network.setBlockedURLs` patterns for the given resource types. */
export function resourceBlockPatterns(types: readonly string[]): string[] {
  const urls: string[] = [];
  for (const type of types) {
    if (!isResourceBlockType(type)) continue;
    for (const ext of EXTENSIONS[type]) {
      urls.push(`*.${ext}`, `*.${ext}?*`);
    }
  }
  return urls;
}

/** Chrome's glob match (`base::MatchPattern`): `*` any run, `?` any one character. */
export function matchesBlockPattern(url: string, pattern: string): boolean {
  const re = new RegExp(
    `^${pattern
      .replaceAll(/[.+^${}()|[\]\\]/g, "\\$&")
      .replaceAll("*", ".*")
      .replaceAll("?", ".")}$`,
  );
  return re.test(url);
}
