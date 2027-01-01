import { Predicate } from "effect";
import { stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { FlowDefinition } from "../api/flow.js";
import { discoverFlows, discoverStepFiles, loadStepFiles, loadTestSource } from "./runner.js";
import { isRecord } from "./type-guards.js";

export interface ValidationError {
  file: string;
  error: string;
}

interface ValidationWarning {
  file: string;
  message: string;
}

export type ValidationResult = ValidationError | ValidationWarning;

export function isValidationIssue(result: ValidationResult): result is ValidationError {
  return "error" in result;
}

export function summarizeValidationResults(results: ValidationResult[]) {
  let errorCount = 0;
  let warningCount = 0;
  for (const r of results) {
    if (isValidationIssue(r)) errorCount++;
    else warningCount++;
  }
  return { errorCount, warningCount };
}

export async function validateFlowFile(filePath: string): Promise<ValidationError | null> {
  try {
    const absolutePath = resolve(filePath);
    const mod: unknown = await import(absolutePath);
    const defaultExport = isRecord(mod) ? mod["default"] : undefined;
    if (!defaultExport) {
      return { file: filePath, error: "No default export found" };
    }
    if (
      !isRecord(defaultExport) ||
      typeof defaultExport["name"] !== "string" ||
      defaultExport["name"].length === 0 ||
      typeof defaultExport["fn"] !== "function" ||
      !isRecord(defaultExport["config"])
    ) {
      return { file: filePath, error: "Invalid flow definition: missing name or fn" };
    }
    return null;
  } catch (e) {
    return {
      file: filePath,
      error: `Failed to import: ${Predicate.isError(e) ? e.message : String(e)}`,
    };
  }
}

export async function validateFlows(paths: string[]): Promise<ValidationError[]> {
  const results = await Promise.all(paths.map((path) => validateFlowFile(path)));
  return results.filter((err): err is ValidationError => err !== null);
}

const VALID_PLATFORMS = new Set([
  "web",
  "android",
  "ios",
  "harmonyos",
  "electron",
  "electrobun",
  "macos",
  "windows",
  "linux",
  "wasm",
  "tvos",
  "android-tv",
]);
const VALID_PLATFORM_LIST = [...VALID_PLATFORMS].join(", ");

type LoadedFlowSource =
  | { p: string; ok: true; defs: FlowDefinition[] }
  | { p: string; ok: false; error: string };

async function loadFeatureStepsIfNeeded(
  flowDir: string,
  paths: string[],
): Promise<ValidationError | null> {
  if (!paths.some((path) => path.endsWith(".feature"))) return null;
  const flowDirStats = await stat(resolve(flowDir)).catch(() => null);
  const stepSearchDir = flowDirStats?.isDirectory() ? flowDir : dirname(flowDir);
  const stepPaths = await discoverStepFiles(stepSearchDir);
  if (stepPaths.length === 0) return null;
  try {
    await loadStepFiles(stepPaths);
    return null;
  } catch (e) {
    return {
      file: flowDir,
      error: `Failed to load step definitions: ${Predicate.isError(e) ? e.message : String(e)}`,
    };
  }
}

async function loadAllFlowSources(paths: string[]): Promise<LoadedFlowSource[]> {
  return Promise.all(
    paths.map(async (p): Promise<LoadedFlowSource> => {
      try {
        return { p, ok: true, defs: await loadTestSource(p) };
      } catch (e) {
        return {
          p,
          ok: false,
          error: `Failed to load: ${Predicate.isError(e) ? e.message : String(e)}`,
        };
      }
    }),
  );
}

function validateFlowPlatforms(
  filePath: string,
  platforms: readonly string[] | undefined,
  errors: ValidationError[],
): void {
  if (!platforms) return;
  for (const plat of platforms) {
    if (!VALID_PLATFORMS.has(plat)) {
      errors.push({
        file: filePath,
        error: `Invalid platform "${plat}" - must be one of ${VALID_PLATFORM_LIST}`,
      });
    }
  }
}

function validateLoadedFlowDef(
  filePath: string,
  def: FlowDefinition,
  flowNames: Map<string, string>,
  errors: ValidationError[],
): void {
  const existing = flowNames.get(def.name);
  if (existing) {
    errors.push({
      file: filePath,
      error: `Duplicate flow name "${def.name}" (also in ${existing})`,
    });
  } else {
    flowNames.set(def.name, filePath);
  }
  validateFlowPlatforms(filePath, def.config.platforms, errors);
}

export async function validateProject(flowDir: string): Promise<ValidationResult[]> {
  const errors: ValidationError[] = [];

  let paths: string[];
  try {
    paths = await discoverFlows(flowDir);
  } catch {
    return [{ file: flowDir, error: "Flow directory does not exist" }];
  }

  if (paths.length === 0) {
    return [{ file: flowDir, error: "No flow files found" }];
  }

  const stepError = await loadFeatureStepsIfNeeded(flowDir, paths);
  if (stepError) return [stepError];

  const flowNames = new Map<string, string>();
  const loaded = await loadAllFlowSources(paths);

  for (const item of loaded) {
    if (!item.ok) {
      errors.push({ file: item.p, error: item.error });
      continue;
    }
    for (const def of item.defs) {
      validateLoadedFlowDef(item.p, def, flowNames, errors);
    }
  }

  return errors;
}
