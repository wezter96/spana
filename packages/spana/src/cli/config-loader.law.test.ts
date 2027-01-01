import { expect, test } from "bun:test";
import fc from "fast-check";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProvConfig } from "../schemas/config.js";
import { loadConfig } from "./config-loader.js";

const appPathPlatforms = ["harmonyos", "linux", "macos", "windows"] as const;
type AppPathPlatform = (typeof appPathPlatforms)[number];

function configuredAppPath(config: ProvConfig, platform: AppPathPlatform): string | undefined {
  switch (platform) {
    case "harmonyos":
      return config.apps?.harmonyos?.appPath;
    case "linux":
      return config.apps?.linux?.appPath;
    case "macos":
      return config.apps?.macos?.appPath;
    case "windows":
      return config.apps?.windows?.appPath;
  }
  return undefined;
}

test("relative app paths resolve from the config directory and absolute paths are preserved", async () => {
  const segment = fc.constantFrom("app", "build", "bin", "x1", " nested ");
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom(...appPathPlatforms),
      fc.array(segment, { minLength: 1, maxLength: 3 }),
      fc.boolean(),
      async (platform, segments, absolute) => {
        const tempDir = mkdtempSync(join(tmpdir(), "spana-config-law-"));
        try {
          const configured = absolute ? `/${segments.join("/")}` : segments.join("/");
          const configPath = join(tempDir, "spana.config.ts");
          writeFileSync(
            configPath,
            `export default { apps: { "${platform}": { appPath: ${JSON.stringify(configured)} } } };\n`,
            "utf8",
          );

          const result = await loadConfig({ configPath });
          const expected = absolute ? configured : join(tempDir, ...segments);

          expect(configuredAppPath(result.config, platform)).toBe(expected);
        } finally {
          rmSync(tempDir, { recursive: true, force: true });
        }
      },
    ),
    { numRuns: 24 },
  );
});
