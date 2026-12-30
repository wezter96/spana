import { Predicate } from "effect";
import { optionalItems } from "./compact.js";
import type { FlowDefinition } from "../api/flow.js";
import type {
  BrowserName,
  HttpCredentialsConfig,
  WebDeviceConfig,
  WebExecutionConfig,
  WebViewportConfig,
} from "../schemas/config.js";
import type { Platform } from "../schemas/selector.js";

export interface ProjectConfig {
  /** Unique project identifier (e.g. `"setup"`, `"chromium"`, `"mobile-safari"`, `"api"`). */
  name: string;
  /** Optional target platform override for this project. */
  platform?: Platform;
  /** Optional browser override when running on `"web"`. */
  browser?: BrowserName;
  /** Optional base URL override for web flows in this project. */
  baseUrl?: string;
  /** Optional storageState JSON file path loaded by flows in this project. */
  storageState?: string;
  /** Optional flow directory override relative to config file. */
  flowDir?: string;
  /** Only include flow files matching any of these substrings/globs/RegExps. */
  testMatch?: Array<string | RegExp>;
  /** Exclude flow files matching any of these substrings/globs/RegExps. */
  testIgnore?: Array<string | RegExp>;
  /** Only include flows carrying at least one of these tags. */
  tags?: string[];
  /**
   * Leave out flows carrying any of these tags. Pairs with `tags` to route tagged flows to another
   * project, e.g. flows tagged `"light-engine"` to a project whose `use` attaches to Lightpanda.
   */
  excludeTags?: string[];
  /** Optional substring filter against flow names. */
  grep?: string;
  /** Project names that must complete successfully before this project starts. */
  dependencies?: string[];
  /**
   * Project names this project runs after, whether they passed or not (an ordering, not a
   * condition: unlike `dependencies`, a failure there does not skip this project, and
   * `--project <name>` does not pull them in). A failure anywhere still fails the run.
   */
  runAfter?: string[];
  /**
   * Workers for this project (overrides `--workers` / `defaults.workers` for it). E.g. `1` for a
   * phase of flows that must run one at a time. When several projects share a wave, the run's
   * worker count stays the total and this caps the project's share.
   */
  workers?: number;
  /** Optional project name to run after this project completes (teardown). */
  teardown?: string;
  /** Per-project retry override. */
  retries?: number;
  /** Optional web execution overrides (e.g. headless, engine, colorScheme, viewport, userAgent, mobile/touch, httpCredentials). */
  use?: Partial<WebExecutionConfig> & {
    viewport?: WebViewportConfig;
    locale?: string;
    timezoneId?: string;
    userAgent?: string;
    deviceScaleFactor?: number;
    mobile?: boolean;
    isMobile?: boolean;
    hasTouch?: boolean;
    httpCredentials?: HttpCredentialsConfig;
    device?: WebDeviceConfig;
  };
}

export interface ProjectExecutionPlan {
  /** Projects grouped into topological waves; projects in the same wave can run in parallel. */
  waves: ProjectConfig[][];
  /** Flat execution order respecting all `dependencies` and `runAfter`. */
  ordered: ProjectConfig[];
  /** Teardown projects paired with the projects that declared them. */
  teardowns: ProjectConfig[];
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replaceAll(/[.+^${}()|[\]\\]/g, "\\$&")
    .replaceAll("**/", "\0GLOBSTAR_SLASH\0")
    .replaceAll("**", "\0GLOBSTAR\0")
    .replaceAll("*", "[^/]*")
    .replaceAll("?", "[^/]")
    .replaceAll("\0GLOBSTAR_SLASH\0", "(?:.*/)?")
    .replaceAll("\0GLOBSTAR\0", ".*");
  return new RegExp(`(?:^|/)${escaped}$`, "i");
}

function matchesPattern(target: string, pattern: string | RegExp): boolean {
  const normalized = target.replaceAll("\\", "/");
  if (Predicate.isRegExp(pattern)) {
    return new RegExp(pattern.source, pattern.flags).test(normalized);
  }
  if (pattern.includes("*") || pattern.includes("?")) {
    return globToRegExp(pattern).test(normalized);
  }
  return normalized.toLowerCase().includes(pattern.toLowerCase());
}

function matchesTestPath(candidatePath: string, project: ProjectConfig): boolean {
  if (project.testMatch && project.testMatch.length > 0) {
    if (!project.testMatch.some((p) => matchesPattern(candidatePath, p))) return false;
  }
  if (project.testIgnore && project.testIgnore.length > 0) {
    if (project.testIgnore.some((p) => matchesPattern(candidatePath, p))) return false;
  }
  return true;
}

function matchesProjectTags(flowTags: string[], project: ProjectConfig): boolean {
  if (project.tags && project.tags.length > 0) {
    if (!project.tags.some((t) => flowTags.includes(t))) return false;
  }
  if (project.excludeTags && project.excludeTags.length > 0) {
    if (project.excludeTags.some((t) => flowTags.includes(t))) return false;
  }
  return true;
}

function matchesProjectPlatform(
  flowPlatforms: Platform[] | undefined,
  projectPlatform: Platform | undefined,
): boolean {
  if (!projectPlatform || !flowPlatforms || flowPlatforms.length === 0) return true;
  return flowPlatforms.includes(projectPlatform);
}

function flowMatchesProject(flowDef: FlowDefinition, project: ProjectConfig): boolean {
  const candidatePath = flowDef.sourcePath ?? flowDef.name;
  if (!matchesTestPath(candidatePath, project)) return false;
  if (!matchesProjectTags(flowDef.config.tags ?? [], project)) return false;
  if (project.grep && !flowDef.name.toLowerCase().includes(project.grep.toLowerCase())) {
    return false;
  }
  return matchesProjectPlatform(flowDef.config.platforms, project.platform);
}

/**
 * Filter a list of loaded flows according to a `ProjectConfig`'s `testMatch`, `testIgnore`,
 * `tags`, `grep`, and `platform` constraints.
 */
export function filterFlowsForProject(
  flows: FlowDefinition[],
  project: ProjectConfig,
): FlowDefinition[] {
  return flows.filter((flowDef) => flowMatchesProject(flowDef, project));
}

function indexProjectsByName(projects: ProjectConfig[]): Map<string, ProjectConfig> {
  const byName = new Map<string, ProjectConfig>();
  for (const proj of projects) {
    if (!proj.name || proj.name.trim().length === 0) {
      throw new Error("Project name must be a non-empty string.");
    }
    if (byName.has(proj.name)) {
      throw new Error(`Duplicate project name "${proj.name}" in spana config.`);
    }
    byName.set(proj.name, proj);
  }
  return byName;
}

function assertKnownRefs(
  projectName: string,
  refs: string[] | undefined,
  byName: Map<string, ProjectConfig>,
  relation: string,
): void {
  for (const ref of refs ?? []) {
    if (!byName.has(ref)) {
      throw new Error(`Project "${projectName}" ${relation} unknown project "${ref}".`);
    }
  }
}

function validateProjectReferences(
  projects: ProjectConfig[],
  byName: Map<string, ProjectConfig>,
): void {
  for (const proj of projects) {
    assertKnownRefs(proj.name, proj.dependencies, byName, "depends on");
    assertKnownRefs(proj.name, proj.runAfter, byName, "runs after");
    if (proj.teardown && !byName.has(proj.teardown)) {
      throw new Error(
        `Project "${proj.name}" references unknown teardown project "${proj.teardown}".`,
      );
    }
  }
}

function collectTeardownNames(projects: ProjectConfig[]): Set<string> {
  const teardownNames = new Set<string>();
  for (const proj of projects) {
    if (proj.teardown) teardownNames.add(proj.teardown);
  }
  return teardownNames;
}

function expandSelectedProjects(
  selectedNames: string[],
  projects: ProjectConfig[],
  byName: Map<string, ProjectConfig>,
): Set<string> {
  const activeNames = new Set<string>();
  const queue = [...selectedNames];
  while (queue.length > 0) {
    const name = queue.shift();
    if (name === undefined) continue;
    const proj = byName.get(name);
    if (!proj) {
      const available = projects.map((p) => p.name).join(", ");
      throw new Error(`Unknown --project "${name}". Available projects: ${available || "(none)"}.`);
    }
    if (activeNames.has(name)) continue;
    activeNames.add(name);
    for (const dep of proj.dependencies ?? []) {
      if (!activeNames.has(dep)) queue.push(dep);
    }
  }
  return activeNames;
}

function resolveActiveProjectNames(
  projects: ProjectConfig[],
  byName: Map<string, ProjectConfig>,
  teardownNames: Set<string>,
  selectedNames?: string[],
): Set<string> {
  if (selectedNames && selectedNames.length > 0) {
    return expandSelectedProjects(selectedNames, projects, byName);
  }
  const activeNames = new Set<string>();
  for (const proj of projects) {
    // Teardown projects run in the teardown phase rather than the main wave graph
    if (!teardownNames.has(proj.name)) {
      activeNames.add(proj.name);
    }
  }
  return activeNames;
}

function buildDependencyGraph(
  activeNames: Set<string>,
  byName: Map<string, ProjectConfig>,
): { inDegree: Map<string, number>; dependents: Map<string, string[]> } {
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const name of activeNames) {
    inDegree.set(name, 0);
    dependents.set(name, []);
  }

  for (const name of activeNames) {
    const proj = byName.get(name);
    if (!proj) continue;
    const predecessors = new Set([
      ...optionalItems(proj.dependencies),
      ...optionalItems(proj.runAfter),
    ]);
    for (const dep of predecessors) {
      if (!activeNames.has(dep)) continue;
      inDegree.set(name, (inDegree.get(name) ?? 0) + 1);
      dependents.get(dep)?.push(name);
    }
  }
  return { inDegree, dependents };
}

function advanceTopologicalWave(
  ready: string[],
  inDegree: Map<string, number>,
  dependents: Map<string, string[]>,
): string[] {
  const nextReady: string[] = [];
  for (const name of ready) {
    for (const child of dependents.get(name) ?? []) {
      const remaining = (inDegree.get(child) ?? 1) - 1;
      inDegree.set(child, remaining);
      if (remaining === 0) {
        nextReady.push(child);
      }
    }
  }
  return nextReady;
}

function computeTopologicalWaves(
  activeNames: Set<string>,
  byName: Map<string, ProjectConfig>,
): { waves: ProjectConfig[][]; ordered: ProjectConfig[] } {
  const { inDegree, dependents } = buildDependencyGraph(activeNames, byName);
  const waves: ProjectConfig[][] = [];
  const ordered: ProjectConfig[] = [];
  let ready = [...activeNames].filter((name) => (inDegree.get(name) ?? 0) === 0);

  while (ready.length > 0) {
    const waveProjects: ProjectConfig[] = [];
    for (const name of ready) {
      const proj = byName.get(name);
      if (proj) waveProjects.push(proj);
    }
    waves.push(waveProjects);
    ordered.push(...waveProjects);
    ready = advanceTopologicalWave(ready, inDegree, dependents);
  }

  if (ordered.length !== activeNames.size) {
    const stuck = [...activeNames].filter((n) => !ordered.some((p) => p.name === n));
    throw new Error(`Circular project dependency detected involving: ${stuck.join(", ")}.`);
  }
  return { waves, ordered };
}

function collectOrderedTeardowns(
  ordered: ProjectConfig[],
  byName: Map<string, ProjectConfig>,
): ProjectConfig[] {
  const teardowns: ProjectConfig[] = [];
  const seenTeardowns = new Set<string>();
  for (const proj of ordered) {
    if (!proj.teardown || seenTeardowns.has(proj.teardown)) continue;
    seenTeardowns.add(proj.teardown);
    const teardownProj = byName.get(proj.teardown);
    if (teardownProj) teardowns.push(teardownProj);
  }
  return teardowns;
}

/**
 * Resolve named projects into topological execution waves, expanding `--project` selections
 * to include all transitive `dependencies` and collecting any declared `teardown` projects.
 * Throws a clear error on duplicate project names, missing dependencies, or dependency cycles.
 */
export function resolveProjectExecutionPlan(
  projects: ProjectConfig[],
  selectedNames?: string[],
): ProjectExecutionPlan {
  const byName = indexProjectsByName(projects);
  validateProjectReferences(projects, byName);
  const teardownNames = collectTeardownNames(projects);
  const activeNames = resolveActiveProjectNames(projects, byName, teardownNames, selectedNames);
  const { waves, ordered } = computeTopologicalWaves(activeNames, byName);
  const teardowns = collectOrderedTeardowns(ordered, byName);
  return { waves, ordered, teardowns };
}
