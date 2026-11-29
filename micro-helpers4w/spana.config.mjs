export default {
  apps: { web: { url: "http://127.0.0.1:64721/" } },
  flowDir: "./flows",
  platforms: ["web"],
  artifacts: { outputDir: "./out", captureOnFailure: false },
  defaults: { waitTimeout: 5000 },
  execution: {
    web: {
      engine: "cdp",
      headless: true,
      warmBrowser: false,
      freshContextPerFlow: true,
      executablePath:
        "/Users/anton/Library/Caches/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell",
    },
  },
};
