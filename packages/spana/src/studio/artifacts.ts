import { realpath, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { Readable } from "node:stream";

const types = new Map([
  [".mp4", "video/mp4"],
  [".webm", "video/webm"],
  [".json", "application/json"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
]);

// Browsers request byte ranges while seeking. Never buffer a full test video
// or serve an executable attachment from the same origin as Studio's RPCs.
export async function artifactResponse(root: string, name: string, range?: string) {
  try {
    const dir = await realpath(root);
    const file = await realpath(resolve(dir, decodeURIComponent(name)));
    const type = types.get(extname(file));
    if (!type || !file.startsWith(dir + sep)) return new Response(null, { status: 403 });
    const info = await stat(file);
    if (!info.isFile()) return new Response(null, { status: 404 });
    const headers = new Headers({
      "Content-Type": type,
      "X-Content-Type-Options": "nosniff",
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, no-store",
    });
    if (!info.size) {
      if (range) {
        return new Response(null, {
          status: 416,
          headers: { "Content-Range": "bytes */0" },
        });
      }
      headers.set("Content-Length", "0");
      return new Response(null, { status: 200, headers: [...headers] });
    }
    let start = 0;
    let end = info.size - 1;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      start = match?.[1] ? Number(match[1]) : Math.max(0, info.size - Number(match?.[2]));
      if (match?.[1] && match[2]) end = Math.min(end, Number(match[2]));
      if (!match || start > end || !Number.isSafeInteger(start)) {
        return new Response(null, {
          status: 416,
          headers: { "Content-Range": `bytes */${info.size}` },
        });
      }
      headers.set("Content-Range", `bytes ${start}-${end}/${info.size}`);
    }
    headers.set("Content-Length", String(end - start + 1));
    return new Response(Readable.toWeb(createReadStream(file, { start, end })), {
      status: range ? 206 : 200,
      headers: [...headers],
    });
  } catch {
    return new Response(null, { status: 404 });
  }
}
