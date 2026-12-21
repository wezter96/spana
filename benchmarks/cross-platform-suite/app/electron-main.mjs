// Minimal real Electron app loading the Sokhem-inspired benchmark server.
import { app, BrowserWindow } from "electron";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const targetUrl = process.env.BENCH_URL || "http://127.0.0.1:4510";

// Isolate userData only when the test runner didn't pass --user-data-dir (ChromeDriver reads DevToolsActivePort from its own userData dir).
if (!process.argv.some((a) => a.startsWith("--user-data-dir"))) {
  app.setPath("userData", mkdtempSync(join(tmpdir(), "spana-electron-bench-")));
}

void app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    show: false,
    paintWhenInitiallyHidden: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  void win.loadURL(targetUrl);
});

app.on("window-all-closed", () => {
  app.quit();
});
