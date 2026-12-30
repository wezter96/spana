import { Predicate } from "effect";
import { ifDefined } from "../core/compact.js";
import { Parser, AstBuilder, GherkinClassicTokenMatcher } from "@cucumber/gherkin";
import {
  IdGenerator,
  type Examples,
  type FeatureChild,
  type Scenario,
  type TableRow,
} from "@cucumber/messages";
import type { FlowContext, FlowDefinition, FlowConfig } from "../api/flow.js";
import type { Platform } from "../schemas/selector.js";
import type { ScenarioStepResult, ScenarioStepKeyword } from "../report/types.js";
import { createStepMatcher, type MatchResult } from "./matcher.js";
import { globalRegistry, type StepContext } from "./registry.js";
import { getWorldFactory } from "./world.js";

const SCENARIO_STEPS_KEY = "__scenarioSteps";

type StepMatcherInstance = ReturnType<typeof createStepMatcher>;
type RegisteredHook = ReturnType<typeof globalRegistry.getHooks>[number];

interface GherkinStep {
  keyword: string;
  text: string;
  dataTable?: { rows: readonly { cells: readonly { value: string }[] }[] };
  docString?: { content: string; mediaType?: string };
}

interface ExtractedFlowTags {
  readonly platforms: Platform[];
  readonly timeout: number | undefined;
  readonly filteredTags: string[];
}

interface StepRunOutcome {
  readonly failed: boolean;
  readonly error?: Error;
  readonly rawError?: unknown;
}

function resolvePlatformTag(tag: string): Platform | undefined {
  switch (tag.toLowerCase()) {
    case "@web":
      return "web";
    case "@android":
      return "android";
    case "@ios":
      return "ios";
    default:
      return undefined;
  }
}

function findBackgroundSteps(children: readonly FeatureChild[]): readonly GherkinStep[] {
  let backgroundSteps: readonly GherkinStep[] = [];
  for (const child of children) {
    if (child.background) {
      backgroundSteps = child.background.steps;
    }
  }
  return backgroundSteps;
}

function buildOutlineReplacements(headers: readonly string[], row: TableRow): Map<string, string> {
  const values = row.cells.map((c) => c.value);
  const replacements = new Map<string, string>();
  for (let i = 0; i < headers.length; i++) {
    const header = headers[i];
    if (header !== undefined) {
      replacements.set(header, values[i] ?? "");
    }
  }
  return replacements;
}

function expandExampleTable(
  featureName: string,
  baseTags: readonly string[],
  backgroundSteps: readonly GherkinStep[],
  scenario: Scenario,
  example: Examples,
  filePath?: string,
): FlowDefinition[] {
  if (!example.tableHeader) return [];
  const headers = example.tableHeader.cells.map((c) => c.value);
  const exampleTags = example.tags.map((t) => t.name);
  const allTags = [...baseTags, ...exampleTags];
  const flows: FlowDefinition[] = [];

  for (const row of example.tableBody) {
    const replacements = buildOutlineReplacements(headers, row);
    const expandedName = replaceOutlinePlaceholders(scenario.name, replacements);
    const expandedSteps: GherkinStep[] = scenario.steps.map((s) => ({
      keyword: s.keyword,
      text: replaceOutlinePlaceholders(s.text, replacements),
      ...ifDefined(s.dataTable, (defined) => ({
        dataTable: {
          rows: defined.rows.map((dataRow) => ({
            cells: dataRow.cells.map((cell) => ({
              value: replaceOutlinePlaceholders(cell.value, replacements),
            })),
          })),
        },
      })),
      ...ifDefined(s.docString, (defined) => ({
        docString: {
          content: replaceOutlinePlaceholders(defined.content, replacements),
          ...ifDefined(defined.mediaType, (mediaType) => ({ mediaType })),
        },
      })),
    }));

    flows.push(
      buildFlowDefinition(
        `${featureName} — ${expandedName}`,
        allTags,
        backgroundSteps,
        expandedSteps,
        filePath,
      ),
    );
  }

  return flows;
}

function compileScenario(
  featureName: string,
  featureTags: readonly string[],
  backgroundSteps: readonly GherkinStep[],
  scenario: Scenario,
  filePath?: string,
): FlowDefinition[] {
  const baseTags = [...featureTags, ...scenario.tags.map((t) => t.name)];
  if (scenario.examples.length === 0) {
    return [
      buildFlowDefinition(
        `${featureName} — ${scenario.name}`,
        baseTags,
        backgroundSteps,
        scenario.steps,
        filePath,
      ),
    ];
  }

  const flows: FlowDefinition[] = [];
  for (const example of scenario.examples) {
    flows.push(
      ...expandExampleTable(featureName, baseTags, backgroundSteps, scenario, example, filePath),
    );
  }
  return flows;
}

export function compileFeature(source: string, filePath?: string): FlowDefinition[] {
  const parser = new Parser(new AstBuilder(IdGenerator.uuid()), new GherkinClassicTokenMatcher());

  const document = parser.parse(source);
  const feature = document.feature;
  if (!feature) return [];

  const featureTags = feature.tags.map((t) => t.name);
  const backgroundSteps = findBackgroundSteps(feature.children);
  const flows: FlowDefinition[] = [];

  for (const child of feature.children) {
    if (!child.scenario) continue;
    flows.push(
      ...compileScenario(feature.name, featureTags, backgroundSteps, child.scenario, filePath),
    );
  }

  return flows;
}

async function runBeforeHooks(
  hooks: readonly RegisteredHook[],
  stepCtx: StepContext,
  tags: string[],
  results: ScenarioStepResult[],
): Promise<void> {
  for (const hook of hooks) {
    if (hook.tagExpression && !tagsMatch(tags, hook.tagExpression)) continue;
    const hookStart = Date.now();
    try {
      await hook.fn(stepCtx);
      results.push({
        keyword: "Before",
        text: hook.tagExpression ?? "hook",
        status: "passed",
        durationMs: Date.now() - hookStart,
      });
    } catch (error) {
      results.push({
        keyword: "Before",
        text: hook.tagExpression ?? "hook",
        status: "failed",
        durationMs: Date.now() - hookStart,
        error: Predicate.isError(error) ? error.message : String(error),
      });
      throw error;
    }
  }
}

async function executeSingleStep(
  step: GherkinStep,
  keyword: ScenarioStepKeyword,
  matcher: StepMatcherInstance,
  stepCtx: StepContext,
  filePath: string | undefined,
  results: ScenarioStepResult[],
): Promise<StepRunOutcome> {
  const stepStart = Date.now();
  const match = matcher.match(step.text);
  if (!match) {
    const errorMessage = `Undefined step: "${step.keyword.trim()} ${step.text}"${filePath ? ` in ${filePath}` : ""}`;
    results.push({
      keyword,
      text: step.text,
      status: "failed",
      durationMs: Date.now() - stepStart,
      error: errorMessage,
    });
    return { failed: true, error: new Error(errorMessage) };
  }

  try {
    const args = buildStepArgs(match, step);
    await match.handler.fn(stepCtx, ...args);
    results.push({
      keyword,
      text: step.text,
      status: "passed",
      durationMs: Date.now() - stepStart,
    });
    return { failed: false };
  } catch (error) {
    results.push({
      keyword,
      text: step.text,
      status: "failed",
      durationMs: Date.now() - stepStart,
      error: Predicate.isError(error) ? error.message : String(error),
    });
    return { failed: true, rawError: error };
  }
}

async function executeScenarioSteps(
  allSteps: readonly GherkinStep[],
  matcher: StepMatcherInstance,
  stepCtx: StepContext,
  filePath: string | undefined,
  results: ScenarioStepResult[],
): Promise<StepRunOutcome> {
  let outcome: StepRunOutcome = { failed: false };

  for (const step of allSteps) {
    const keyword = normalizeKeyword(step.keyword);
    if (outcome.failed) {
      results.push({
        keyword,
        text: step.text,
        status: "skipped",
        durationMs: 0,
      });
      continue;
    }

    outcome = await executeSingleStep(step, keyword, matcher, stepCtx, filePath, results);
  }

  return outcome;
}

function buildFlowDefinition(
  name: string,
  tags: string[],
  backgroundSteps: readonly GherkinStep[],
  scenarioSteps: readonly GherkinStep[],
  filePath?: string,
): FlowDefinition {
  const { platforms, timeout, filteredTags } = extractFlowTags(tags);

  const config: FlowConfig = {
    ...ifDefined(filteredTags.length > 0 ? filteredTags : undefined, (value) => ({ tags: value })),
    ...ifDefined(platforms.length > 0 ? platforms : undefined, (value) => ({ platforms: value })),
    autoLaunch: false, // Gherkin flows use Background/Given steps to navigate
    ...ifDefined(timeout, (v) => ({ timeout: v })),
  };

  const allSteps = [...backgroundSteps, ...scenarioSteps];

  return {
    name,
    config,
    ...ifDefined(filePath, (value) => ({ sourcePath: value })),
    fn: async (flowCtx) => {
      const matcher = createStepMatcher(globalRegistry.getSteps());
      const state = new Map<string, unknown>();
      const world = getWorldFactory()?.instantiate(flowCtx, state);
      const scenarioStepResults: ScenarioStepResult[] = [];
      const beforeHooks = globalRegistry.getHooks("Before");
      const afterHooks = globalRegistry.getHooks("After");
      const stepCtx: StepContext = { ...flowCtx, state, ...world };

      try {
        await runBeforeHooks(beforeHooks, stepCtx, tags, scenarioStepResults);
      } catch (error) {
        await runAfterHooks(afterHooks, stepCtx, tags, scenarioStepResults);
        attachScenarioSteps(flowCtx, scenarioStepResults);
        throw error;
      }

      const outcome = await executeScenarioSteps(
        allSteps,
        matcher,
        stepCtx,
        filePath,
        scenarioStepResults,
      );

      await runAfterHooks(afterHooks, stepCtx, tags, scenarioStepResults);
      attachScenarioSteps(flowCtx, scenarioStepResults);

      if (outcome.error) throw outcome.error;
      if (outcome.rawError !== undefined) throw outcome.rawError;
    },
  };
}

async function runAfterHooks(
  hooks: readonly RegisteredHook[],
  stepCtx: StepContext,
  tags: string[],
  results: ScenarioStepResult[],
): Promise<void> {
  for (const hook of hooks) {
    if (hook.tagExpression && !tagsMatch(tags, hook.tagExpression)) continue;
    const hookStart = Date.now();
    try {
      await hook.fn(stepCtx);
      results.push({
        keyword: "After",
        text: hook.tagExpression ?? "hook",
        status: "passed",
        durationMs: Date.now() - hookStart,
      });
    } catch (error) {
      results.push({
        keyword: "After",
        text: hook.tagExpression ?? "hook",
        status: "failed",
        durationMs: Date.now() - hookStart,
        error: Predicate.isError(error) ? error.message : String(error),
      });
    }
  }
}

function attachScenarioSteps(flowCtx: FlowContext, scenarioSteps: ScenarioStepResult[]): void {
  // The engine collects steps from the step recorder on flowCtx.
  // We attach scenarioSteps to a well-known property so the engine can pick them up.
  Object.assign(flowCtx, { [SCENARIO_STEPS_KEY]: scenarioSteps });
}

function extractFlowTags(tags: string[]): ExtractedFlowTags {
  const platforms: Platform[] = [];
  const filteredTags: string[] = [];
  let timeout: number | undefined;

  for (const tag of tags) {
    const platform = resolvePlatformTag(tag);
    if (platform) {
      platforms.push(platform);
      continue;
    }
    // @timeout:90000 sets the flow-level timeout in milliseconds
    const timeoutMatch = /^@timeout:(\d+)$/i.exec(tag);
    if (timeoutMatch) {
      const parsedTimeout = Number(timeoutMatch[1]);
      if (
        !Number.isSafeInteger(parsedTimeout) ||
        parsedTimeout < 1 ||
        parsedTimeout > 2_147_483_647
      ) {
        throw new RangeError(`@timeout must be between 1 and 2147483647 milliseconds`);
      }
      timeout = parsedTimeout;
      continue;
    }
    filteredTags.push(tag);
  }

  return { platforms, timeout, filteredTags };
}

function normalizeKeyword(keyword: string): ScenarioStepKeyword {
  const trimmed = keyword.trim();
  switch (trimmed) {
    case "Given":
      return "Given";
    case "When":
      return "When";
    case "Then":
      return "Then";
    case "And":
      return "And";
    case "But":
      return "But";
    case "*":
      return "And";
    default:
      return "Given";
  }
}

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function replaceOutlinePlaceholders(
  text: string,
  replacements: ReadonlyMap<string, string>,
): string {
  const keys = [...replacements.keys()].toSorted((a, b) => b.length - a.length);
  if (keys.length === 0) return text;
  const pattern = new RegExp(keys.map((key) => escapeRegExp(`<${key}>`)).join("|"), "g");
  return text.replaceAll(pattern, (match: string) => replacements.get(match.slice(1, -1)) ?? match);
}

function buildStepArgs(match: MatchResult, step: GherkinStep): unknown[] {
  const args = [...match.args];

  if (step.dataTable) {
    const rows = step.dataTable.rows.map((r) => r.cells.map((c) => c.value));
    args.push(rows);
  }

  if (step.docString) {
    args.push(step.docString.content);
  }

  return args;
}

/** Cucumber-style tag expressions: tags, parentheses, and `not`/`and`/`or` precedence. */
function tagsMatch(scenarioTags: string[], expression: string): boolean {
  // Preserve the pre-parser behavior for a hook registered with one literal tag whose name
  // contains parentheses; inside compound expressions those parentheses must be escaped.
  if (scenarioTags.includes(expression)) return true;
  const tokens: string[] = [];
  let current = "";
  const flushCurrent = () => {
    if (current.length > 0) tokens.push(current);
    current = "";
  };
  for (let i = 0; i < expression.length; i++) {
    const char = expression[i];
    const next = expression[i + 1];
    if (char === "\\" && next === "\\") {
      current += char;
      i++;
      continue;
    }
    if (char === "\\" && (next === "(" || next === ")")) {
      current += next;
      i++;
      continue;
    }
    if (char === "(" || char === ")") {
      flushCurrent();
      tokens.push(char);
      continue;
    }
    if (char !== undefined && /\s/.test(char)) {
      flushCurrent();
      continue;
    }
    current += char;
  }
  flushCurrent();
  if (tokens.length === 0) return false;
  let position = 0;

  const peek = () => tokens[position];
  const parseNot = (): boolean | null => {
    if (peek() === "not") {
      position++;
      const value = parseNot();
      return value === null ? null : !value;
    }
    if (peek() === "(") {
      position++;
      const value = parseOr();
      if (peek() !== ")") return null;
      position++;
      return value;
    }
    const token = peek();
    if (token === undefined || token === "and" || token === "or" || token === ")") return null;
    position++;
    return scenarioTags.includes(token);
  };
  const parseAnd = (): boolean | null => {
    let left = parseNot();
    while (left !== null && peek() === "and") {
      position++;
      const right = parseNot();
      if (right === null) return null;
      left = left && right;
    }
    return left;
  };
  const parseOr = (): boolean | null => {
    let left = parseAnd();
    while (left !== null && peek() === "or") {
      position++;
      const right = parseAnd();
      if (right === null) return null;
      left = left || right;
    }
    return left;
  };

  const result = parseOr();
  return result !== null && position === tokens.length && result;
}
