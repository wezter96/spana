import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const pkgRoot = resolve(__dirname, "..");
const srcDir = join(pkgRoot, "android-agent", "src");
const buildDir = join(pkgRoot, "android-agent", "build");
const outDir = join(pkgRoot, "drivers", "android");
const outJar = join(outDir, "spana-android-agent.jar");

function findAndroidJar(): string {
  const sdk =
    process.env["ANDROID_HOME"] ||
    process.env["ANDROID_SDK_ROOT"] ||
    join(process.env["HOME"] ?? "", "Library/Android/sdk");
  const platformsDir = join(sdk, "platforms");
  if (!existsSync(platformsDir)) {
    throw new Error(`Android SDK platforms not found at ${platformsDir}`);
  }
  const platforms = readdirSync(platformsDir)
    .filter((d) => d.startsWith("android-"))
    .toSorted()
    .toReversed();
  for (const p of platforms) {
    const jar = join(platformsDir, p, "android.jar");
    if (existsSync(jar)) return jar;
  }
  throw new Error(`No android.jar found under ${platformsDir}`);
}

function findD8(): string {
  try {
    return execFileSync("which", ["d8"], { encoding: "utf-8" }).trim();
  } catch {
    const sdk =
      process.env["ANDROID_HOME"] ||
      process.env["ANDROID_SDK_ROOT"] ||
      join(process.env["HOME"] ?? "", "Library/Android/sdk");
    const btDir = join(sdk, "build-tools");
    if (existsSync(btDir)) {
      const versions = readdirSync(btDir).toSorted().toReversed();
      for (const v of versions) {
        const d8 = join(btDir, v, "d8");
        if (existsSync(d8)) return d8;
      }
    }
    throw new Error("d8 not found on PATH or in ANDROID_HOME/build-tools");
  }
}

const androidJar = findAndroidJar();
const d8 = findD8();
const javaFile = join(srcDir, "com/spana/agent/SpanaAgent.java");

rmSync(buildDir, { recursive: true, force: true });
mkdirSync(buildDir, { recursive: true });
mkdirSync(outDir, { recursive: true });

console.log(`Compiling SpanaAgent.java against ${androidJar}...`);
execFileSync("javac", ["--release", "11", "-cp", androidJar, "-d", buildDir, javaFile], {
  stdio: "inherit",
});

const classFiles: string[] = [];
function walkClasses(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkClasses(full);
    else if (entry.name.endsWith(".class")) classFiles.push(full);
  }
}
walkClasses(buildDir);

console.log(`Packaging DEX jar via ${d8}...`);
execFileSync(d8, ["--min-api", "26", "--lib", androidJar, "--output", outJar, ...classFiles], {
  stdio: "inherit",
});

rmSync(buildDir, { recursive: true, force: true });
const sizeKb = (statSync(outJar).size / 1024).toFixed(1);
console.log(`✓ Built ${outJar} (${sizeKb} KB)`);
