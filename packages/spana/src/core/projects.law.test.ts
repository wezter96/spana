import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { flow, type FlowDefinition } from "../api/flow.js";
import {
  filterFlowsForProject,
  resolveProjectExecutionPlan,
  type ProjectConfig,
} from "./projects.js";

function testFlow(
  name: string,
  sourcePath = `/repo/flows/${name}.flow.ts`,
  config: Parameters<typeof flow>[1] = {},
): FlowDefinition {
  return Object.assign(
    flow(name, config, async () => {}),
    { sourcePath },
  );
}

function names(projects: readonly ProjectConfig[]): string[] {
  return projects.map((project) => project.name);
}

describe("project execution plan laws", () => {
  test("every acyclic dependency and runAfter edge is ordered before its dependent", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 16 }), (count) => {
        const projects: ProjectConfig[] = Array.from({ length: count }, (_, index) => ({
          name: `p${index}`,
          dependencies: index > 0 ? [`p${index - 1}`] : [],
          runAfter: index > 1 ? [`p${index - 2}`] : [],
        }));
        const plan = resolveProjectExecutionPlan(projects);
        const order = new Map(plan.ordered.map((project, index) => [project.name, index]));
        const wave = new Map(
          plan.waves.flatMap((projectsInWave, waveIndex) =>
            projectsInWave.map((project) => [project.name, waveIndex] as const),
          ),
        );
        expect(plan.ordered).toHaveLength(count);
        for (const project of projects) {
          const projectOrder = order.get(project.name);
          const projectWave = wave.get(project.name);
          if (projectOrder === undefined || projectWave === undefined) {
            throw new Error("project missing from plan");
          }
          for (const dependency of [...(project.dependencies ?? []), ...(project.runAfter ?? [])]) {
            expect(order.get(dependency)).toBeLessThan(projectOrder);
            expect(wave.get(dependency)).toBeLessThan(projectWave);
          }
        }
      }),
    );
  });

  test("independent projects in the same input order share the first wave", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(
          fc.string({ minLength: 1 }).filter((name) => name.trim().length > 0),
          { minLength: 2, maxLength: 12 },
        ),
        (projectNames) => {
          const projects = projectNames.map((name) => ({ name }));
          const plan = resolveProjectExecutionPlan(projects);
          expect(plan.waves).toHaveLength(1);
          expect(names(plan.waves[0] ?? [])).toEqual(projectNames);
        },
      ),
    );
  });

  test("duplicate dependency references do not inflate the dependency count", () => {
    const plan = resolveProjectExecutionPlan([
      { name: "setup" },
      { name: "app", dependencies: ["setup", "setup"], runAfter: ["setup", "setup"] },
    ]);
    expect(plan.waves.map((wave) => names(wave))).toEqual([["setup"], ["app"]]);
  });

  test("selection expands dependencies but intentionally does not expand runAfter", () => {
    const plan = resolveProjectExecutionPlan(
      [
        { name: "dep" },
        { name: "before" },
        { name: "app", dependencies: ["dep"], runAfter: ["before"] },
      ],
      ["app"],
    );
    expect(plan.waves.map((wave) => names(wave))).toEqual([["dep"], ["app"]]);
  });

  test("teardown ordering follows the first declaring project and dedupes shared teardowns", () => {
    const plan = resolveProjectExecutionPlan([
      { name: "a", teardown: "cleanup" },
      { name: "b", dependencies: ["a"], teardown: "cleanup" },
      { name: "cleanup" },
    ]);
    expect(plan.waves.map((wave) => names(wave))).toEqual([["a"], ["b"]]);
    expect(names(plan.teardowns)).toEqual(["cleanup"]);
  });

  test("self and indirect cycles reject with the stuck project names", () => {
    for (const projects of [
      [{ name: "self", dependencies: ["self"] }],
      [
        { name: "a", dependencies: ["c"] },
        { name: "b", dependencies: ["a"] },
        { name: "c", dependencies: ["b"] },
      ],
    ]) {
      expect(() => resolveProjectExecutionPlan(projects)).toThrow(
        "Circular project dependency detected",
      );
    }
  });

  test("blank, duplicate, and unknown references reject exactly", () => {
    expect(() => resolveProjectExecutionPlan([{ name: "" }])).toThrow(
      "Project name must be a non-empty string.",
    );
    expect(() => resolveProjectExecutionPlan([{ name: " " }])).toThrow(
      "Project name must be a non-empty string.",
    );
    expect(() => resolveProjectExecutionPlan([{ name: "a" }, { name: "a" }])).toThrow(
      'Duplicate project name "a" in spana config.',
    );
    expect(() => resolveProjectExecutionPlan([{ name: "a", dependencies: ["missing"] }])).toThrow(
      'Project "a" depends on unknown project "missing".',
    );
    expect(() => resolveProjectExecutionPlan([{ name: "a", runAfter: ["missing"] }])).toThrow(
      'Project "a" runs after unknown project "missing".',
    );
    expect(() => resolveProjectExecutionPlan([{ name: "a", teardown: "missing" }])).toThrow(
      'Project "a" references unknown teardown project "missing".',
    );
    expect(() => resolveProjectExecutionPlan([{ name: "a" }], ["missing"])).toThrow(
      'Unknown --project "missing". Available projects: a.',
    );
  });

  test("empty selection means every non-teardown project and cycles name every stuck project", () => {
    const plan = resolveProjectExecutionPlan([{ name: "a" }, { name: "cleanup" }], []);
    expect(names(plan.ordered)).toEqual(["a", "cleanup"]);
    expect(() =>
      resolveProjectExecutionPlan([
        { name: "a", dependencies: ["c"] },
        { name: "b", dependencies: ["a"] },
        { name: "c", dependencies: ["b"] },
      ]),
    ).toThrow("Circular project dependency detected involving: a, b, c.");
  });
});

describe("project flow filtering laws", () => {
  test("single-star and question-mark wildcards never cross path separators", () => {
    const nested = testFlow("nested", "/repo/flows/auth/login.flow.ts");
    expect(filterFlowsForProject([nested], { name: "x", testMatch: ["flows/*"] })).toEqual([]);
    expect(filterFlowsForProject([nested], { name: "x", testMatch: ["flows/?"] })).toEqual([]);
    expect(
      filterFlowsForProject([nested], { name: "x", testMatch: ["flows/auth?login.flow.ts"] }),
    ).toEqual([]);
    const shallow = testFlow("shallow", "/repo/flows/auth-login.flow.ts");
    expect(
      filterFlowsForProject([shallow], { name: "x", testMatch: ["flows/auth?login.flow.ts"] }),
    ).toEqual([shallow]);
    expect(filterFlowsForProject([nested], { name: "x", testMatch: ["flows/**"] })).toEqual([
      nested,
    ]);
  });

  test("globstar matches zero or more directories", () => {
    const root = testFlow("root", "/repo/login.flow.ts");
    const nested = testFlow("nested", "/repo/deeply/nested/login.flow.ts");
    for (const candidate of [root, nested]) {
      expect(
        filterFlowsForProject([candidate], { name: "x", testMatch: ["**/*.flow.ts"] }),
      ).toEqual([candidate]);
    }
  });

  test("glob matching is case-insensitive and question-mark matches one non-slash character", () => {
    const flowDef = testFlow("case", "/repo/flows/Login.Flow.TS");
    expect(
      filterFlowsForProject([flowDef], { name: "x", testMatch: ["**/login.fl?w.ts"] }),
    ).toEqual([flowDef]);
    expect(
      filterFlowsForProject([flowDef], { name: "x", testMatch: ["**/login.fl???.ts"] }),
    ).toEqual([]);
  });

  test("global and sticky regex match results do not depend on mutable lastIndex", () => {
    for (const pattern of [/login\.flow\.ts/g, /\/repo\/flows\/login\.flow\.ts/y]) {
      const flowDef = testFlow("login", "/repo/flows/login.flow.ts");
      const project = { name: "x", testMatch: [pattern] };
      expect(filterFlowsForProject([flowDef], project)).toEqual([flowDef]);
      expect(filterFlowsForProject([flowDef], project)).toEqual([flowDef]);
      expect(filterFlowsForProject([flowDef], project)).toEqual([flowDef]);
    }
  });

  test("match, ignore, and tag lists use any-of rather than all-of semantics", () => {
    const flowDef = testFlow("login", "/repo/flows/login.flow.ts", { tags: ["auth"] });
    expect(
      filterFlowsForProject([flowDef], {
        name: "x",
        testMatch: ["missing", "login"],
      }),
    ).toEqual([flowDef]);
    expect(
      filterFlowsForProject([flowDef], {
        name: "x",
        testIgnore: ["missing", "login"],
      }),
    ).toEqual([]);
    expect(filterFlowsForProject([flowDef], { name: "x", tags: ["missing", "auth"] })).toEqual([
      flowDef,
    ]);
    expect(
      filterFlowsForProject([flowDef], { name: "x", excludeTags: ["missing", "auth"] }),
    ).toEqual([]);
  });

  test("testIgnore removes matches after testMatch accepts them", () => {
    const setup = testFlow("setup", "/repo/flows/auth.setup.ts");
    const app = testFlow("app", "/repo/flows/auth.flow.ts");
    const project = {
      name: "x",
      testMatch: ["**/auth*"],
      testIgnore: ["**/*.setup.ts"],
    };
    expect(filterFlowsForProject([setup, app], project)).toEqual([app]);
  });

  test("substring patterns and grep are case-insensitive", () => {
    const flowDef = testFlow("Checkout Flow", "/repo/flows/Shop/Checkout.Flow.ts");
    expect(filterFlowsForProject([flowDef], { name: "x", testMatch: ["shop"] })).toEqual([flowDef]);
    expect(filterFlowsForProject([flowDef], { name: "x", grep: "checkout" })).toEqual([flowDef]);
    expect(filterFlowsForProject([flowDef], { name: "x", grep: "missing" })).toEqual([]);
  });

  test("tags use exact membership while excludeTags always wins", () => {
    const flowDef = testFlow("tagged", "/repo/flows/tagged.ts", { tags: ["auth", "smoke"] });
    expect(filterFlowsForProject([flowDef], { name: "x", tags: ["auth"] })).toEqual([flowDef]);
    expect(filterFlowsForProject([flowDef], { name: "x", tags: ["Auth"] })).toEqual([]);
    expect(
      filterFlowsForProject([flowDef], { name: "x", tags: ["auth"], excludeTags: ["smoke"] }),
    ).toEqual([]);
  });

  test("platform filtering is exact only when both sides constrain platforms", () => {
    const webOnly = testFlow("web", "/repo/flows/web.ts", { platforms: ["web"] });
    const anywhere = testFlow("anywhere", "/repo/flows/anywhere.ts");
    expect(filterFlowsForProject([webOnly, anywhere], { name: "x", platform: "web" })).toEqual([
      webOnly,
      anywhere,
    ]);
    expect(filterFlowsForProject([webOnly, anywhere], { name: "x", platform: "ios" })).toEqual([
      anywhere,
    ]);
    expect(filterFlowsForProject([webOnly, anywhere], { name: "x" })).toEqual([webOnly, anywhere]);
    const emptyPlatforms = testFlow("empty", "/repo/flows/empty.ts", { platforms: [] });
    expect(filterFlowsForProject([emptyPlatforms], { name: "x", platform: "ios" })).toEqual([
      emptyPlatforms,
    ]);
  });
});
