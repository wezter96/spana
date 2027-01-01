import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { formatError } from "../errors.js";
import type { FlowStubPreset } from "./scaffolds.js";
import { generateFlowTemplate } from "./scaffolds.js";

export interface InitFlowOptions {
  name: string;
  outputPath?: string | undefined;
  platforms: string[];
  tags?: string[] | undefined;
  preset?: FlowStubPreset | undefined;
  force: boolean;
  log?: ((line: string) => void) | undefined;
}

export function toFlowFileName(name: string): string {
  return name
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, "-")
    .replaceAll(/^-+|-+$/g, "");
}

function toLegacyAsciiFlowFileName(name: string): string {
  return name
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "");
}

function isLegacyScaffoldForName(path: string, name: string): boolean {
  try {
    return readFileSync(path, "utf8").includes(`  ${JSON.stringify(name)},`);
  } catch {
    return false;
  }
}

function defaultFlowFilePath(name: string, fileName: string): string {
  const modernPath = join("flows", `${fileName}.flow.ts`);
  const legacyFileName = toLegacyAsciiFlowFileName(name);
  const legacyPath = join("flows", `${legacyFileName}.flow.ts`);
  if (isLegacyScaffoldForName(legacyPath, name)) return legacyPath;
  return modernPath;
}

export function runInitFlowCommand(options: InitFlowOptions): boolean {
  const log = options.log ?? console.log;
  const fileName = toFlowFileName(options.name);
  if (!options.outputPath && fileName.length === 0) {
    log(`Cannot derive a flow filename from ${JSON.stringify(options.name)}. Use --output.`);
    return false;
  }

  const filePath = options.outputPath
    ? resolve(options.outputPath)
    : defaultFlowFilePath(options.name, fileName);

  if (!options.force) {
    try {
      statSync(filePath);
      log(`Flow file already exists at ${filePath}. Use --force to overwrite.`);
      return false;
    } catch {
      // File doesn't exist, proceed
    }
  }

  const dir = dirname(filePath);
  const content = generateFlowTemplate(options.name, {
    platforms: options.platforms,
    tags: options.tags,
    preset: options.preset,
  });

  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(filePath, content, "utf8");
  } catch (error) {
    log(`Failed to create flow file at ${filePath}: ${formatError(error)}`);
    return false;
  }
  log(`Created ${filePath}`);
  return true;
}
