import { execFileSync } from "node:child_process";
import { findBloodBrowserBinary } from "../../packages/spana/src/drivers/blood-browser.js";

/** Version of the Blood Browser that the Spana CLI would start, or "unknown". */
export function bloodBrowserVersion(bin = findBloodBrowserBinary()): string {
  if (!bin) return "unknown";
  try {
    const out = execFileSync(bin, ["--version"], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return /\d+\.\d+\.\d+\S*/.exec(out)?.[0] ?? "unknown";
  } catch {
    return "unknown";
  }
}
