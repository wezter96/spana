import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
