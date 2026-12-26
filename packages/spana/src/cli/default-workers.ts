import { availableParallelism } from "node:os";
import type { Platform } from "../schemas/selector.js";

export interface DefaultWorkersInput {
  /** `--workers` from the CLI. */
  cliWorkers?: number | undefined;
  /** `defaults.workers` from the config. */
  configWorkers?: number | undefined;
  /** Effective target platforms (`--platform`, `config.platforms`, and every project's platform). */
  platforms: readonly Platform[];
  /** `"local"`, `"appium"`, ... (only local web runs get an automatic worker count). */
  executionMode: string;
  /** `execution.web.headless` after `--headed` is applied (default true). */
  headless?: boolean | undefined;
  watch?: boolean | undefined;
  debugOnFailure?: boolean | undefined;
  device?: string | undefined;
  devices?: readonly string[] | undefined;
  listOnly?: boolean | undefined;
  /** Set inside a child of a multi-process pool: the parent already chose `--workers`. */
  isWorkerProcess?: boolean;
  /** Logical CPUs (defaults to `os.availableParallelism()`). */
  cores?: number;
}

function hasExplicitOrSerialMode(input: DefaultWorkersInput): boolean {
  if (input.cliWorkers !== undefined || input.configWorkers !== undefined) return true;
  if (input.isWorkerProcess || input.executionMode !== "local") return true;
  if (input.headless === false) return true;
  return [input.watch, input.debugOnFailure, input.listOnly].some(Boolean);
}

function isAutoParallelWebTarget(input: DefaultWorkersInput): boolean {
  if (input.platforms.length === 0 || input.platforms.some((p) => p !== "web" && p !== "wasm")) {
    return false;
  }
  return !input.device && (input.devices?.length ?? 0) === 0;
}

/**
 * Worker count for a run that sets none.
 *
 * An explicit `--workers` or `defaults.workers` always wins. Otherwise a headless,
 * web-only, local run uses half the logical CPUs (Playwright's default), so a fresh project runs in
 * parallel without config. Native devices, headed runs, `--watch` and `--debug-on-failure` stay
 * serial. Set `defaults.workers: 1` (or `--workers 1`) for a suite whose flows must not overlap.
 *
 * Returns `undefined` when the run should keep its current (serial or explicit) behaviour.
 */
export function resolveDefaultWorkers(input: DefaultWorkersInput): number | undefined {
  if (hasExplicitOrSerialMode(input) || !isAutoParallelWebTarget(input)) return undefined;
  const cores = input.cores ?? availableParallelism();
  const workers = Math.floor(cores / 2);
  return workers > 1 ? workers : undefined;
}

/**
 * Never start more workers than there are flows: each web worker opens its own context and page,
 * so a 1-flow run with the default worker count (half the cores) opened 16 pages for nothing.
 */
export function capWorkersAtFlows<T extends { workers?: number | undefined }>(
  opts: T,
  flowCount: number,
): T {
  return opts.workers && opts.workers > flowCount
    ? { ...opts, workers: Math.max(1, flowCount) }
    : opts;
}
