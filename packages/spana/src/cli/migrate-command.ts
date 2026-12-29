import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { buildDocsUrl, createMachineFailure, createMachineSuccess } from "../machine.js";
import { migratePlaywrightConfig, migratePlaywrightTestSource } from "./playwright-migrator.js";

const usage = `Usage: spana migrate [targetDir] [options]

Convert Playwright specs and configs without executing them. Originals are kept.
  --from playwright   Source framework (default: playwright)
  --dry-run           Report planned changes without writing files
  --write             Write .flow.ts siblings and spana.config.ts (default)
  --out <dir>         Mirror the source tree under this directory
  --no-config         Skip Playwright configuration
  --overwrite         Replace existing generated files
  --json              Print a versioned JSON report
  --help, -h          Show this help

Use --out for suites containing .test.ts files. Spana also discovers those originals.`;

const specPattern = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const configPattern = /^playwright\.config\.[cm]?[jt]s$/;
const ignored = new Set([
  "node_modules",
  "dist",
  "build",
  "coverage",
  "test-results",
  "playwright-report",
]);

function sources(root: string, out: string, skipConfig: boolean) {
  const paths: string[] = [];
  const dirs = [root];
  for (const dir of dirs) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (file !== out && !entry.name.startsWith(".") && !ignored.has(entry.name))
          dirs.push(file);
      } else if (
        entry.isFile() &&
        (specPattern.test(entry.name) || (!skipConfig && configPattern.test(entry.name)))
      ) {
        paths.push(relative(root, file));
      }
    }
  }
  return paths.toSorted();
}

interface Options {
  root: string;
  out: string;
  dryRun: boolean;
  overwrite: boolean;
  skipConfig: boolean;
}

function migrate({ root, out, dryRun, overwrite, skipConfig }: Options) {
  const paths = sources(root, out, skipConfig);
  const configs = new Map<string, ReturnType<typeof migratePlaywrightConfig>>();
  for (const path of paths) {
    if (!specPattern.test(path)) {
      configs.set(
        dirname(path),
        migratePlaywrightConfig(readFileSync(join(root, path), "utf8"), path),
      );
    }
  }
  const destinations = new Set<string>();
  const plan = [];
  for (const path of paths) {
    const isSpec = specPattern.test(path);
    let dir = dirname(path);
    while (!configs.has(dir) && dir !== ".") dir = dirname(dir);
    const config = configs.get(dir);
    const result = isSpec
      ? migratePlaywrightTestSource(readFileSync(join(root, path), "utf8"), path, {
          flowTimeout: config?.flowTimeout,
          importPath(specifier) {
            if (root === out) return specifier;
            const target = resolve(root, dirname(path), specifier);
            const link = relative(join(out, dirname(path)), target).replaceAll(sep, "/");
            return link.startsWith("../") ? link : "./" + link;
          },
        })
      : config;
    if (!result?.changed) continue;
    const destination = join(
      out,
      isSpec ? path.replace(specPattern, ".flow.ts") : join(dir, "spana.config.ts"),
    );
    if (destinations.has(destination))
      throw new Error(`Multiple sources would write ${destination}.`);
    destinations.add(destination);
    const existing = lstatSync(destination, { throwIfNoEntry: false });
    if (overwrite && existing && (!existing.isFile() || existing.nlink > 1)) {
      throw new Error(`Refusing to overwrite a link or directory at ${destination}.`);
    }
    const status = existing && !overwrite ? "skipped" : dryRun ? "planned" : "written";
    const {
      code,
      flowsConverted,
      actionsConverted,
      assertionsConverted,
      locatorsConverted,
      todos,
    } = result;
    if (root === out && path.endsWith(".test.ts")) {
      todos.push({
        line: 1,
        reason:
          "Spana discovers .test.ts originals too. Run the .flow.ts file directly or migrate with --out.",
        snippet: path,
      });
    }
    plan.push({
      code,
      report: {
        source: path,
        output: destination,
        status,
        flowsConverted,
        actionsConverted,
        assertionsConverted,
        locatorsConverted,
        todos,
      },
    });
  }
  const files = plan.map(({ code, report }) => {
    if (report.status === "written") {
      mkdirSync(dirname(report.output), { recursive: true });
      writeFileSync(report.output, code, { flag: overwrite ? "w" : "wx" });
    }
    return report;
  });
  const totals = {
    flowsConverted: 0,
    actionsConverted: 0,
    assertionsConverted: 0,
    locatorsConverted: 0,
    todos: 0,
  };
  for (const file of files) {
    if (file.status === "skipped") continue;
    totals.flowsConverted += file.flowsConverted;
    totals.actionsConverted += file.actionsConverted;
    totals.assertionsConverted += file.assertionsConverted;
    totals.locatorsConverted += file.locatorsConverted;
    totals.todos += file.todos.length;
  }
  return { from: "playwright", root, out, dryRun, files, ...totals };
}

export function runMigrateCommand(
  args: string[],
  cwd = process.cwd(),
  write: (line: string) => void = (line) => console.log(line),
): number {
  const json = args.includes("--json");
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        from: { type: "string", default: "playwright" },
        out: { type: "string" },
        "dry-run": { type: "boolean" },
        write: { type: "boolean" },
        "no-config": { type: "boolean" },
        overwrite: { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      write(json ? JSON.stringify(createMachineSuccess("migrate", { usage })) : usage);
      return 0;
    }
    if (values.from !== "playwright") throw new Error("Only --from playwright is supported.");
    if (positionals.length > 1) throw new Error("Expected one target directory.");
    if (values["dry-run"] && values.write) throw new Error("Choose either --dry-run or --write.");
    const root = resolve(cwd, positionals[0] ?? ".");
    const report = migrate({
      root,
      out: resolve(cwd, values.out ?? root),
      dryRun: Boolean(values["dry-run"]),
      overwrite: Boolean(values.overwrite),
      skipConfig: Boolean(values["no-config"]),
    });
    if (json) write(JSON.stringify(createMachineSuccess("migrate", report)));
    else {
      for (const file of report.files) {
        write(`${file.status}  ${file.source} → ${file.output}`);
        if (file.status !== "skipped") {
          for (const todo of file.todos) write(`  ${file.source}:${todo.line}  ${todo.reason}`);
        }
      }
      write(
        `${report.dryRun ? "Dry run. " : ""}${report.flowsConverted} flows, ${report.locatorsConverted} locators, ${report.actionsConverted} actions, ${report.assertionsConverted} assertions, ${report.todos} TODOs.`,
      );
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (json)
      write(
        JSON.stringify(
          createMachineFailure("migrate", {
            errorCode: "MIGRATION_FAILED",
            message,
            suggestedFix: "Check the paths and options with spana migrate --help.",
            docsUrl: buildDocsUrl("/cli/commands"),
          }),
        ),
      );
    else console.error(`spana migrate: ${message}`);
    return 1;
  }
}
