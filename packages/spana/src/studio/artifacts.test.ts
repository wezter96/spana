import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { artifactResponse } from "./artifacts.js";

test("Studio streams seekable video, rejects impossible seeks and confines files to the artifact root", async () => {
  const root = mkdtempSync(join(tmpdir(), "studio-"));
  try {
    writeFileSync(join(root, "a b.mp4"), "abcdef");
    const res = await artifactResponse(root, "a%20b.mp4", "bytes=1-3");
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes 1-3/6");
    expect(await res.text()).toBe("bcd");
    expect(await (await artifactResponse(root, "a%20b.mp4", "bytes=-2")).text()).toBe("ef");
    expect((await artifactResponse(root, "a%20b.mp4", "bytes=6-")).status).toBe(416);
    symlinkSync(import.meta.path, join(root, "escape.json"));
    expect((await artifactResponse(root, "escape.json")).status).toBe(403);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Studio serves a trace.json with DOM snapshots as inert JSON, never as HTML", async () => {
  const root = mkdtempSync(join(tmpdir(), "studio-"));
  try {
    const trace = {
      schemaVersion: 1,
      domSnapshots: { a1: { html: "<!DOCTYPE html><p>snap</p>", bytes: 26 } },
    };
    writeFileSync(join(root, "trace.json"), JSON.stringify(trace));
    writeFileSync(join(root, "snap.html"), "<p>snap</p>");
    const res = await artifactResponse(root, "trace.json");
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await res.json()).toEqual(trace);
    expect((await artifactResponse(root, "snap.html")).status).toBe(403);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Studio serves exact artifact media types", async () => {
  const root = mkdtempSync(join(tmpdir(), "studio-"));
  try {
    for (const [ext, type] of [
      [".mp4", "video/mp4"],
      [".webm", "video/webm"],
      [".json", "application/json"],
      [".png", "image/png"],
      [".jpg", "image/jpeg"],
      [".jpeg", "image/jpeg"],
    ] as const) {
      writeFileSync(join(root, `artifact${ext}`), "x");
      const res = await artifactResponse(root, `artifact${ext}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe(type);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Studio enforces exact range boundaries and content lengths", async () => {
  const root = mkdtempSync(join(tmpdir(), "studio-"));
  try {
    writeFileSync(join(root, "video.mp4"), "abcdef");
    for (const [range, body, length] of [
      ["bytes=0-5", "abcdef", "6"],
      ["bytes=0-", "abcdef", "6"],
      ["bytes=4-5", "ef", "2"],
      ["bytes=5-5", "f", "1"],
      ["bytes=-3", "def", "3"],
    ] as const) {
      const res = await artifactResponse(root, "video.mp4", range);
      expect(res.status).toBe(206);
      expect(res.headers.get("Content-Length")).toBe(length);
      expect(res.headers.get("Accept-Ranges")).toBe("bytes");
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      expect(await res.text()).toBe(body);
    }
    for (const range of ["bytes=-", "bytes=5-3", "items=0-1", "xbytes=0-1", "bytes=0-1,"]) {
      const res = await artifactResponse(root, "video.mp4", range);
      expect(res.status).toBe(416);
      expect(res.headers.get("Content-Range")).toBe("bytes */6");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Studio serves empty artifacts and rejects ranges against them", async () => {
  const root = mkdtempSync(join(tmpdir(), "studio-"));
  try {
    writeFileSync(join(root, "empty.json"), "");
    const res = await artifactResponse(root, "empty.json");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Length")).toBe("0");
    expect(await res.text()).toBe("");
    const invalid = await artifactResponse(root, "empty.json", "bytes=0-");
    expect(invalid.status).toBe(416);
    expect(invalid.headers.get("Content-Range")).toBe("bytes */0");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Studio rejects directories, missing roots, and malformed artifact names", async () => {
  const root = mkdtempSync(join(tmpdir(), "studio-"));
  try {
    expect((await artifactResponse(root, "video.mp4")).status).toBe(404);
    expect((await artifactResponse(join(root, "missing"), "video.mp4")).status).toBe(404);
    expect((await artifactResponse(root, "bad%zz.mp4")).status).toBe(404);
    writeFileSync(join(root, "video.mp4"), "x");
    const directory = join(root, "trace.json");
    mkdirSync(directory);
    expect((await artifactResponse(root, "trace.json")).status).toBe(404);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
