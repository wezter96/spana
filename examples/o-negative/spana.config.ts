import { defineConfig } from "spana-test";

const galleryBinary = process.env["ONEG_GALLERY_BIN"] ?? "./dist/linux/gallery/gallery";
const notesBinary = process.env["ONEG_NOTES_BIN"] ?? "./dist/linux/notes/notes";

export default defineConfig({
  apps: {
    linux: {
      appPath: galleryBinary,
      engine: "o-negative",
      headless: true,
      xvfb: true,
      reuseRunningApp: true,
    },
    macos: {
      appPath: process.env["ONEG_MACOS_APP"] ?? notesBinary,
      engine: "o-negative",
      oNegative: {
        reuseRunningApp: true,
      },
    },
  },
  flowDir: ".",
  platforms: ["linux"],
  defaults: {
    waitTimeout: 10_000,
    workers: 4,
  },
  artifacts: {
    outputDir: ".spana/o-negative",
    stepFrames: {
      enabled: true,
      mode: "all",
      format: "png",
      deduplicate: true,
      annotate: true,
      appLabel: "O-negative Gallery",
    },
  },
});
