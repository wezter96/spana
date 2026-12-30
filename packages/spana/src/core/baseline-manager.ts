import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

function toSafeName(flowName: string): string {
  return flowName
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-|-$/g, "");
}

function baselineFilePath(baseDir: string, screenshotName: string): string {
  const fileName = `${screenshotName}.png`;
  const resolvedBase = resolve(baseDir);
  const resolvedCandidate = resolve(resolvedBase, fileName);
  const inside = relative(resolvedBase, resolvedCandidate);
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw new Error(
      `Screenshot baseline name escapes outside the baseline directory: ${screenshotName}`,
    );
  }
  return join(baseDir, fileName);
}

/**
 * Resolves the path for a baseline screenshot.
 *
 * Path: dirname(flowFilePath)/__baselines__/{safeName}-{platform}/{screenshotName}.png
 */
export function resolveBaselinePath(
  flowFilePath: string,
  flowName: string,
  platform: string,
  screenshotName: string,
  baselinesDir?: string,
): string {
  const safeName = toSafeName(flowName);
  if (baselinesDir) {
    return baselineFilePath(join(baselinesDir, `${safeName}-${platform}`), screenshotName);
  }
  return baselineFilePath(
    join(dirname(flowFilePath), "__baselines__", `${safeName}-${platform}`),
    screenshotName,
  );
}

/** Returns true if the baseline file exists on disk. */
export function baselineExists(baselinePath: string): boolean {
  return existsSync(baselinePath);
}

/**
 * Reads a baseline image from disk.
 * Returns null if the file does not exist.
 */
export function readBaseline(baselinePath: string): Buffer | null {
  if (!existsSync(baselinePath)) return null;
  return readFileSync(baselinePath);
}

/**
 * Writes a baseline image to disk, creating parent directories as needed.
 */
export function writeBaseline(baselinePath: string, data: Buffer | Uint8Array): void {
  mkdirSync(dirname(baselinePath), { recursive: true });
  writeFileSync(baselinePath, data);
}
