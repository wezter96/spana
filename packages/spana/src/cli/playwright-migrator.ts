import type { BrowserClock, PromiseApp } from "../api/app.js";
import type { NegatedPromiseExpectation, PollMatchers } from "../api/expect.js";
import { Syntax, type Edit, type Span } from "./playwright-syntax.js";

const TODO = "// TODO(spana-migrate): ";
const unquote = (text: string) => text.replaceAll(/^["'`]|["'`]$/g, "");
const isString = (text: string) => /^["'`]/.test(text) && !text.includes("${");

class Migration extends Syntax {
  readonly todos: { line: number; reason: string; snippet: string }[] = [];
  readonly edits: Edit[] = [];
  readonly helpers = new Set<string>();
  readonly constants = new Map<string, Span>();
  private readonly lineStarts = [0];
  flowsConverted = 0;
  locatorsConverted = 0;
  actionsConverted = 0;
  assertionsConverted = 0;

  warn(index: number, message: string): string {
    const offset = this.offset(index);
    const reason = message.replaceAll(/[\r\n\u2028\u2029]+/g, " ");
    if (this.todos.length === 0) {
      for (const match of this.source.matchAll(/\r\n|[\n\r\u2028\u2029]/g))
        this.lineStarts.push(match.index + match[0].length);
    }
    let line = 1;
    let high = this.lineStarts.length;
    while (line < high) {
      const mid = Math.floor((line + high) / 2);
      if ((this.lineStarts[mid] ?? 0) <= offset) line = mid + 1;
      else high = mid;
    }
    const snippet =
      this.source.slice(offset, offset + 160).split(/\r\n|[\n\r\u2028\u2029]/)[0] ?? "";
    this.todos.push({ line, reason, snippet });
    return TODO + reason + "\n";
  }

  result(code = this.source) {
    const { flowsConverted, locatorsConverted, actionsConverted, assertionsConverted, todos } =
      this;
    return {
      code,
      changed: code !== this.source,
      flowsConverted,
      locatorsConverted,
      actionsConverted,
      assertionsConverted,
      todos,
    };
  }

  fields(span: Span | undefined, prefix: string, allowed: string[]): Map<string, Span> {
    const out = new Map<string, Span>();
    if (!span) return out;
    if (this.at(span.start) !== "{" || this.next(span.start) !== span.end) {
      this.warn(span.start, `Review dynamic ${prefix} configuration.`);
      return out;
    }
    for (const { start, end } of this.parts(span.start)) {
      const key = unquote(this.at(start));
      if (allowed.includes(key) && end === start + 1) {
        out.set(key, { start, end });
      } else if (!allowed.includes(key) || this.at(start + 1) !== ":") {
        this.warn(start, `Map Playwright option ${prefix}${key === "." ? "..." : key} manually.`);
      } else {
        out.set(key, { start: start + 2, end });
      }
    }
    return out;
  }

  literal(
    fields: Map<string, Span>,
    key: string,
    kind: "number" | "string" | "boolean" = "string",
  ): string | undefined {
    const field = fields.get(key);
    if (!field) return undefined;
    const value = this.constants.get(this.raw(field)) ?? field;
    const raw = this.raw(value);
    // Whitelist primitive expressions only. Never copy a config preamble or
    // evaluate any of its imports, calls or interpolations.
    if (
      kind === "string" &&
      isString(this.at(value.end - 1)) &&
      /^process\.env\.\w+\s*(?:\|\||\?\?)$/.test(
        this.raw({ start: value.start, end: value.end - 1 }),
      )
    )
      return raw;
    if (kind === "number" && /^Number\(process\.env\.\w+\s*(?:\|\||\?\?)\s*[1-9]\d*\)$/.test(raw))
      return raw;
    if (
      kind === "number" &&
      /^(?:process\.env\.CI\s*\?\s*\d(?:_?\d)*\s*:\s*)?\d(?:_?\d)*$/.test(raw) &&
      (key === "retries" || !/(?:^|[?:]\s*)0(?:\s*:|$)/.test(raw))
    )
      return raw;
    if (kind === "boolean" && /^(?:true|false|!?process\.env\.CI)$/.test(raw))
      return raw === "process.env.CI" ? "Boolean(process.env.CI)" : raw;
    if (kind === "string" && value.end === value.start + 1 && isString(raw)) return raw;
    this.warn(field.start, `Set ${key} manually (dynamic or unsupported value).`);
    return undefined;
  }
}

function object(fields: Record<string, string | undefined>): string {
  const values = Object.entries(fields).flatMap(([key, value]) =>
    value === undefined ? [] : [`${key}: ${value}`],
  );
  return `{ ${values.join(", ")} }`;
}

function projectList(m: Migration, projects: Span): string | undefined {
  if (m.at(projects.start) !== "[" || m.next(projects.start) !== projects.end) {
    m.warn(projects.start, "Map dynamic Playwright projects manually.");
    return undefined;
  }
  const output: string[] = [];
  for (const part of m.parts(projects.start)) {
    const project = m.fields(part, "projects.", ["name", "use", "testDir", "workers", "retries"]);
    const name = m.literal(project, "name");
    if (!name) {
      m.warn(part.start, "Give each project a static name.");
      continue;
    }
    const use = m.fields(project.get("use"), "projects.use.", [
      "browserName",
      "baseURL",
      "storageState",
    ]);
    const browserName = m.literal(use, "browserName");
    const browser = unquote(browserName ?? name).toLowerCase();
    const known = ["chromium", "firefox", "webkit"].includes(browser);
    if (!known && browserName) m.warn(part.start, "Review unsupported browserName.");
    const playwright = browser === "firefox" || browser === "webkit";
    if (playwright)
      m.warn(
        part.start,
        `Verify ${browser} with engine: "playwright" and install playwright-core.`,
      );
    output.push(
      object({
        name,
        browser: known ? JSON.stringify(browser) : undefined,
        baseUrl: m.literal(use, "baseURL"),
        storageState: m.literal(use, "storageState"),
        flowDir: m.literal(project, "testDir"),
        workers: m.literal(project, "workers", "number"),
        retries: m.literal(project, "retries", "number"),
        use: playwright ? '{ engine: "playwright" }' : undefined,
      }),
    );
  }
  return output.length ? `[\n    ${output.join(",\n    ")},\n  ]` : undefined;
}

export function migratePlaywrightConfig(source: string, filePath: string) {
  const m = new Migration(source);
  let open = -1;
  for (let i = 0; i < m.length; i = m.next(i)) {
    if (m.at(i) === "const" && m.at(i + 2) === "=") {
      const start = i + 3;
      let end = start;
      while (end < m.length && ![";", "const", "export"].includes(m.at(end))) end = m.next(end);
      m.constants.set(m.at(i + 1), { start, end });
    }
    if (m.at(i) === "from" && unquote(m.at(i + 1)) === "spana-test") {
      return { ...m.result(), flowTimeout: undefined };
    }
    if (m.at(i) === "defineConfig" && m.at(i + 1) === "(") {
      open = i + 2;
      break;
    }
    if (m.at(i) === "default" && m.at(i + 1) === "{") open = i + 1;
  }
  if (open < 0 || m.at(open) !== "{" || m.close(open) < 0) {
    m.warn(0, `Review ${filePath} manually. Expected defineConfig({ ... }).`);
  }
  const config = m.fields(open >= 0 ? { start: open, end: m.next(open) } : undefined, "", [
    "testDir",
    "workers",
    "retries",
    "timeout",
    "use",
    "webServer",
    "projects",
  ]);
  const use = m.fields(config.get("use"), "use.", [
    "baseURL",
    "headless",
    "actionTimeout",
    "viewport",
  ]);
  const dimensions = m.fields(use.get("viewport"), "use.viewport.", ["width", "height"]);
  const width = m.literal(dimensions, "width", "number");
  const height = m.literal(dimensions, "height", "number");
  const viewport = width && height ? object({ width, height }) : undefined;
  const server = m.fields(config.get("webServer"), "webServer.", [
    "command",
    "url",
    "port",
    "timeout",
    "reuseExistingServer",
  ]);
  const baseURL = m.literal(use, "baseURL");
  const command = m.literal(server, "command");
  const url = m.literal(server, "url");
  if (config.has("webServer") && !command)
    m.warn(config.get("webServer")?.start ?? 0, "Provide a webServer.command.");
  const flowTimeout = m.literal(config, "timeout", "number");
  const workers = m.literal(config, "workers", "number");
  const retries = m.literal(config, "retries", "number");
  const waitTimeout = m.literal(use, "actionTimeout", "number");
  const headless = m.literal(use, "headless", "boolean");
  const projects = config.get("projects");
  const lines = [
    'platforms: ["web"]',
    `flowDir: ${m.literal(config, "testDir") ?? '"."'}`,
    baseURL && `apps: { web: { url: ${baseURL} } }`,
    (workers || retries || waitTimeout) && `defaults: ${object({ workers, retries, waitTimeout })}`,
    // Playwright's page fixture starts each test in a new, blank browser context.
    `execution: { web: ${object({ freshContextPerFlow: "true", contextIsolation: '"fresh"', autoLaunch: "false", headless, viewport })} }`,
    command &&
      `webServer: ${object({
        command,
        url,
        port: m.literal(server, "port", "number"),
        timeout: m.literal(server, "timeout", "number"),
        reuseExistingServer: m.literal(server, "reuseExistingServer", "boolean"),
      })}`,
  ];
  const mapped = projects && projectList(m, projects);
  if (mapped) lines.push(`projects: ${mapped}`);
  const notes = m.todos.map(({ line, reason }) => `${TODO}${reason} (line ${line})\n`).join("");
  const settings = flowTimeout ? `// Per-file flow settings use timeout: ${flowTimeout} ms.\n` : "";
  const code = `import { defineConfig } from "spana-test";\n\n${notes}${settings}export default defineConfig({\n  ${lines.filter(Boolean).join(",\n  ")},\n});\n`;
  return { ...m.result(code), flowTimeout };
}

interface Call extends Span {
  method: string;
  args: Span[];
}

function call(m: Syntax, start: number): Call | undefined {
  const close = m.close(start + 1);
  if (m.at(start + 1) !== "(" || close < 0) return undefined;
  return { start, end: close + 1, method: m.at(start), args: m.parts(start + 1) };
}

function member(m: Syntax, index: number): Call | undefined {
  return m.at(index) === "." ? call(m, index + 1) : undefined;
}

const builders = new Map([
  ["getByRole", "byRole"],
  ["getByLabel", "byLabel"],
  ["getByPlaceholder", "byPlaceholder"],
  ["getByTitle", "byTitle"],
  ["getByAltText", "byAltText"],
  ["locator", "byCss"],
  ["frameLocator", "byCss"],
]);

function compatibleOptions(m: Syntax, part: Span | undefined, keys: string[]): boolean {
  if (!part) return true;
  return (
    m.at(part.start) === "{" &&
    m.next(part.start) === part.end &&
    m.parts(part.start).every(({ start }) => keys.includes(unquote(m.at(start))))
  );
}

function selector(m: Migration, item: Call): string | undefined {
  const { method, args } = item;
  const [first, second] = args;
  if (!first || args.length > 2) return undefined;
  const value = m.raw(first);
  if (method === "getByTestId" && !second && !value.startsWith("/")) return `{ testID: ${value} }`;
  if (method === "getByText" && compatibleOptions(m, second, ["exact"])) {
    const exact = second && m.parts(second.start)[0];
    return `{ text: ${value}${exact ? ", " + m.raw(exact) : ""} }`;
  }
  const builder = builders.get(method);
  if (!builder) return undefined;
  let allowed = ["exact"];
  if (method === "getByRole")
    allowed = [
      "name",
      "exact",
      "level",
      "pressed",
      "checked",
      "selected",
      "expanded",
      "disabled",
      "includeHidden",
    ];
  if (method === "locator") allowed = ["hasText", "hasNotText"];
  if (!compatibleOptions(m, second, allowed)) return undefined;
  m.helpers.add(builder);
  return `${builder}(${args.map((arg) => m.raw(arg)).join(", ")})`;
}

type Scope = "within" | "inFrame";

function locator(m: Migration, start: number, variables: Map<string, Scope>) {
  let code = variables.has(m.at(start)) ? m.at(start) : "";
  let scope: Scope = variables.get(code) ?? "within";
  let end = start + 1;
  let count = 0;
  for (let item = member(m, end); item; item = member(m, end)) {
    const { method, args } = item;
    if (
      code &&
      (((method === "first" || method === "last") && !args.length) ||
        (method === "nth" && args.length === 1))
    ) {
      m.helpers.add("nth");
      code = `nth(${code}, ${args[0] ? m.raw(args[0]) : method === "first" ? "0" : "-1"})`;
    } else {
      const child = selector(m, item);
      if (!child) break;
      if (code) m.helpers.add(scope);
      code = code ? `${scope}(${code}, ${child})` : child;
      scope = method === "frameLocator" ? "inFrame" : "within";
    }
    end = item.end;
    count++;
  }
  return { code, end, count, scope };
}

const actions = new Map<string, keyof PromiseApp>([
  ["click", "tap"],
  ["fill", "fill"],
  ["clear", "clear"],
  ["hover", "hover"],
  ["check", "check"],
  ["uncheck", "uncheck"],
  ["selectOption", "selectOption"],
  ["focus", "focus"],
  ["blur", "blur"],
  ["textContent", "getText"],
  ["isVisible", "isVisible"],
]);
const clock: ReadonlySet<string> = new Set<keyof BrowserClock>([
  "install",
  "setFixedTime",
  "pauseAt",
  "fastForward",
  "runFor",
  "resume",
]);
const matcherArity: ReadonlyMap<string, number> = new Map<keyof NegatedPromiseExpectation, number>([
  ["toBeVisible", 0],
  ["toBeHidden", 0],
  ["toHaveText", 1],
  ["toContainText", 1],
  ["toHaveValue", 1],
  ["toBeEnabled", 0],
  ["toBeDisabled", 0],
  ["toHaveAttribute", 2],
  ["toHaveCount", 1],
  ["toBeChecked", 0],
  ["toBeAttached", 0],
  ["toBeFocused", 0],
  ["toBeEditable", 0],
  ["toBeEmpty", 0],
  ["toHaveClass", 1],
  ["toHaveCSS", 2],
]);
const scalarArity: ReadonlyMap<string, number> = new Map<keyof PollMatchers<unknown>, number>([
  ["toBe", 1],
  ["toEqual", 1],
  ["toBeTruthy", 0],
  ["toBeFalsy", 0],
  ["toContain", 1],
]);

function elementAction(m: Migration, item: Call, target: string): string | undefined {
  const { method, args } = item;
  const appMethod = actions.get(method);
  if (!appMethod && method !== "press" && method !== "type") return undefined;
  const parts = args.slice();
  let sel = target;
  if (!sel) {
    const css = parts.shift();
    if (!css) return undefined;
    m.helpers.add("byCss");
    sel = `byCss(${m.raw(css)})`;
  }
  if (method === "press" || method === "type") {
    if (
      !parts[0] ||
      parts.length > 2 ||
      (parts[1] && method === "press") ||
      !compatibleOptions(m, parts[1], ["delay"])
    )
      return undefined;
    const fn = method === "press" ? "pressKey" : "type";
    return `app.focus(${sel}).then(() => app.${fn}(${parts.map((arg) => m.raw(arg)).join(", ")}))`;
  }
  const required = method === "fill" || method === "selectOption" ? 1 : 0;
  if (
    !appMethod ||
    parts.length < required ||
    parts.length > required + 1 ||
    !compatibleOptions(
      m,
      parts[required],
      method === "isVisible" ? ["timeout"] : ["timeout", "force"],
    )
  )
    return undefined;
  return `app.${appMethod}(${[sel, ...parts.map((arg) => m.raw(arg))].join(", ")})`;
}

function pageAction(m: Migration, item: Call): string | undefined {
  const { method, args } = item;
  const [first, second] = args;
  const inner = args.map((arg) => m.raw(arg)).join(", ");
  if (method === "goto" && args.length === 1) return `app.openLink(${inner})`;
  if (method === "setViewportSize" && args.length === 1) return `app.setViewport(${inner})`;
  if (method === "evaluate" && first) return `app.evaluate(${inner})`;
  if (method === "route" && first && second && args.length === 2) {
    // Spana handlers read the request through route.request().
    const params = m.at(second.start) === "async" ? second.start + 1 : second.start;
    if (m.at(params) === "(" && m.parts(params).length > 1) return undefined;
    if (m.at(first.start) === "(" || m.at(first.start + 1) === "=>") return undefined;
    return `app.route(${inner})`;
  }
  if (
    method === "waitForURL" &&
    first &&
    args.length <= 2 &&
    compatibleOptions(m, second, ["timeout"])
  )
    return `app.waitForURL(${inner})`;
  if (method === "screenshot" && !second && compatibleOptions(m, first, ["path", "fullPage"])) {
    const props = m.fields(first, "screenshot.", ["path", "fullPage"]);
    const path = props.get("path");
    const full = props.get("fullPage");
    const name = path ? m.raw(path) : full ? "undefined" : "";
    return `app.takeScreenshot(${name}${full ? `, { fullPage: ${m.raw(full)} }` : ""})`;
  }
  return elementAction(m, item, "");
}

interface Body {
  page: string;
  expect: string;
  test: string;
  variables: Map<string, Scope>;
  context: Set<string>;
}

function assertion(m: Migration, body: Body, start: number): Edit | undefined {
  const expect = call(m, start);
  const arg = expect?.args[0];
  if (!expect || !arg || expect.args.length !== 1) return undefined;
  const negated = m.at(expect.end + 1) === "not";
  const matcher = member(m, expect.end + (negated ? 2 : 0));
  if (!matcher) return undefined;
  const { method, args, end } = matcher;
  const root = m.at(arg.start);
  const prefix = m.at(start - 1) === "await" ? "" : "await ";
  let tail = m.raw({ start: matcher.start + 1, end });
  let targetMethod = method;
  if (
    root === body.page &&
    member(m, arg.start + 1)?.method === "url" &&
    arg.end === arg.start + 5 &&
    !negated &&
    method === "toContain" &&
    args.length === 1
  ) {
    body.context.add("expect");
    m.assertionsConverted++;
    return { start, end, code: `${prefix}expect.toHaveURL${tail}` };
  }
  if (
    arg.end === arg.start + 1 &&
    root !== body.page &&
    !body.variables.has(root) &&
    /^[\w$]+$/.test(root) &&
    args.length === scalarArity.get(method)
  ) {
    body.context.add("expect");
    m.assertionsConverted++;
    return {
      start,
      end,
      code: `${prefix}expect.poll(() => ${root})${negated ? ".not" : ""}.${method}${tail}`,
    };
  }
  if (root !== body.page && !body.variables.has(root)) return undefined;
  const loc = locator(m, arg.start, body.variables);
  if (loc.end !== arg.end) return undefined;
  let subject = "expect";
  if (!loc.code) {
    if (
      negated ||
      (method !== "toHaveURL" && method !== "toHaveTitle") ||
      !args.length ||
      args.length > 2 ||
      !compatibleOptions(m, args[1], ["timeout"])
    )
      return undefined;
  } else {
    const n = matcherArity.get(method);
    if (
      n === undefined ||
      args.length > n + 1 ||
      args.length < (method === "toHaveAttribute" ? 1 : n) ||
      !compatibleOptions(
        m,
        args[n],
        method === "toContainText" ? ["timeout", "ignoreCase"] : ["timeout"],
      )
    )
      return undefined;
    if (args[0] && m.at(args[0].start) === "[") return undefined;
    if (method === "toContainText" && args[0] && m.at(args[0].start).startsWith("/")) {
      if (!compatibleOptions(m, args[1], ["timeout"])) return undefined;
      targetMethod = "toMatchText";
    }
    if (method === "toHaveAttribute" && args[0] && args[1] && m.at(args[1].start) === "{") {
      if (args.length > 2 || !compatibleOptions(m, args[1], ["timeout"])) return undefined;
      tail = `(${m.raw(args[0])}, undefined, ${m.raw(args[1])})`;
    }
    subject += `(${loc.code})${negated ? ".not" : ""}`;
  }
  m.locatorsConverted += loc.count;
  m.assertionsConverted++;
  body.context.add("expect");
  return { start, end, code: `${subject}.${targetMethod}${tail}` };
}

function action(m: Migration, body: Body, start: number): Edit | undefined {
  const loc = locator(m, start, body.variables);
  const isClock = !loc.code && m.at(loc.end) === "." && m.at(loc.end + 1) === "clock";
  const item = member(m, loc.end + (isClock ? 2 : 0));
  if (!item && loc.code && m.at(loc.end) !== ".") {
    if (m.at(start - 1) === "=" && m.at(start - 3) === "const")
      body.variables.set(m.at(start - 2), loc.scope);
    m.locatorsConverted += loc.count;
    return { start, end: loc.end, code: loc.code };
  }
  if (!item || m.at(item.end) === ".") return undefined;
  let code: string | undefined;
  if (isClock) {
    if (
      clock.has(item.method) &&
      !(["runFor", "fastForward"].includes(item.method) && isString(m.at(item.start + 2)))
    ) {
      code = `app.clock.${m.raw(item)}`;
    }
  } else {
    code = loc.code ? elementAction(m, item, loc.code) : pageAction(m, item);
  }
  if (!code) return undefined;
  m.actionsConverted++;
  m.locatorsConverted += loc.count;
  body.context.add("app");
  return { start, end: item.end, code };
}

function commented(code: string): string {
  return "// " + code.replaceAll(/\r\n|[\n\r\u2028\u2029]/g, "\n// ") + "\n";
}

function chainEnd(m: Migration, start: number): number {
  let end = start + 1;
  while (end < m.length) {
    if (m.at(end) === "." || (m.at(end) === "?" && m.at(end + 1) === ".")) {
      end += m.at(end) === "?" ? 3 : 2;
    } else if (m.at(end) === "(" || m.at(end) === "[") {
      end = m.next(end);
    } else break;
  }
  return Math.min(end, m.length);
}

interface Names {
  test: string;
  expect: string;
}

function rewriteBody(m: Migration, names: Names, params: number, block: Span): void {
  const body: Body = { ...names, page: "", variables: new Map(), context: new Set() };
  const unsupported = new Set<string>();
  let notes = "";
  for (const arg of m.parts(params)) {
    const fixtures = m.at(arg.start) === "{" ? m.parts(arg.start) : [arg];
    for (const fixture of fixtures) {
      const key = m.at(fixture.start);
      const local = m.at(fixture.start + 1) === ":" ? m.at(fixture.start + 2) : key;
      if (key === "page") body.page = local;
      else {
        notes += m.warn(fixture.start, `Replace Playwright fixture ${key}.`);
        unsupported.add(local);
      }
    }
  }

  for (let i = block.start; i < block.end; i++) {
    const root = m.at(i);
    if (m.at(i - 1) === "." || m.at(i + 1) === ":") continue;
    const isAction = root === body.page || (body.variables.has(root) && m.at(i + 1) === ".");
    if (!isAction && root !== body.expect && root !== body.test && !unsupported.has(root)) continue;
    const imports = new Set(m.helpers);
    let edit: Edit | undefined;
    if (isAction) edit = action(m, body, i);
    else if (root === body.expect) edit = assertion(m, body, i);
    else if (root === body.test && member(m, i + 1)?.method === "skip") {
      m.helpers.add("flow");
      edit = { start: i, end: i + 1, code: "flow" };
    }
    if (!edit) {
      for (const name of m.helpers) if (!imports.has(name)) m.helpers.delete(name);
      const end = Math.min(chainEnd(m, i), block.end);
      const original = m.raw({ start: i, end });
      const method = m.at(i + 1) === "." ? "." + m.at(i + 2) : "";
      const note = m.warn(i, `Convert ${root}${method} manually.`);
      // A missed action/assertion must never turn a failing test into a pass.
      edit = {
        start: i,
        end,
        code: `(() => {\n${note}${commented(original)}throw new Error("Incomplete Playwright migration");\n})()`,
      };
    }
    m.edits.push(edit);
    i = edit.end - 1;
  }
  const context = ["app", "expect"].filter((key) => body.context.has(key));
  m.edits.push({
    start: m.at(params - 1) === "async" ? params - 1 : params,
    end: m.next(params),
    code: notes + (context.length ? `async ({ ${context.join(", ")} })` : "async ()"),
  });
}

const modifiers = new Set(["skip", "only", "fixme", "fail"]);
const hooks = new Set(["beforeEach", "afterEach", "beforeAll", "afterAll"]);

function declarations(m: Migration, names: Names, block: Span): Call[] {
  const items: Call[] = [];
  for (let i = block.start; i < block.end; i = m.next(i)) {
    if (m.at(i) !== names.test || m.at(i - 1) === ".") continue;
    const direct = call(m, i);
    const item = direct ?? member(m, i + 1);
    if (item) {
      items.push({ ...item, start: i, method: direct ? "flow" : item.method });
      i = item.end - 1;
    } else if (m.at(i + 1) === ".") {
      const end = chainEnd(m, i);
      items.push({ start: i, end, method: m.at(i + 2), args: [] });
      i = end - 1;
    }
  }
  return items;
}

function rewriteDeclaration(
  m: Migration,
  names: Names,
  item: Call,
  builder: boolean,
  prefix: string,
  depth: number,
): boolean {
  const { start, end, method, args } = item;
  const group = method === "describe";
  const hook = hooks.has(method);
  const callback = args.at(-1);
  const asyncFn = callback && m.at(callback.start) === "async";
  const params = (callback?.start ?? end) + (asyncFn ? 1 : 0);
  const arrow = m.next(params);
  const braces = m.at(arrow + 1) === "{";
  if (
    !callback ||
    args.length !== (hook ? 1 : 2) ||
    (!group && !hook && method !== "flow" && !modifiers.has(method)) ||
    m.at(params) !== "(" ||
    m.at(arrow) !== "=>" ||
    (group && (!braces || asyncFn)) ||
    depth > 64
  ) {
    const note = m.warn(start, `Convert ${names.test}.${method} manually.`);
    m.edits.push({ start, end, code: note + commented(m.raw(item)) });
    return false;
  }
  const open = method === "flow" ? start + 1 : start + 3;
  const fn = group ? "suite" : method;
  if (!builder) m.helpers.add(group ? "suite" : "flow");
  const callee = builder ? `s.${fn}` : modifiers.has(method) ? `flow.${method}` : fn;
  m.edits.push({ start, end: open, code: prefix + callee });
  const body = { start: arrow + (braces ? 2 : 1), end: callback.end - (braces ? 1 : 0) };
  if (group) {
    const nested = declarations(m, names, body);
    m.edits.push({ start: params, end: arrow, code: nested.length ? "(s)" : "()" });
    for (const child of nested) rewriteDeclaration(m, names, child, true, "", depth + 1);
  } else {
    if (!hook) m.flowsConverted++;
    if (!braces) {
      m.edits.push({
        start: body.start,
        end: body.start,
        code: m.at(body.start) === "await" ? "{ " : "{ await ",
      });
      m.edits.push({ start: body.end, end: body.end, code: "; }" });
    }
    rewriteBody(m, names, params, body);
  }
  return true;
}

interface FlowOptions {
  flowTimeout?: string | undefined;
  importPath?: (specifier: string) => string;
}

function playwrightImports(m: Migration, options: FlowOptions) {
  const names: Names = { test: "", expect: "" };
  const imports: Span[] = [];
  for (let i = 0; i < m.length; i = m.next(i)) {
    const esm = m.at(i) === "import";
    if (options.importPath && (esm || m.at(i) === "from") && /^['"]\.\.?\//.test(m.at(i + 1))) {
      const original = unquote(m.at(i + 1));
      const path = options.importPath(original);
      if (path !== original) m.edits.push({ start: i + 1, end: i + 2, code: JSON.stringify(path) });
    }
    if ((!esm && m.at(i) !== "const") || m.at(i + 1) !== "{") continue;
    const after = m.next(i + 1);
    const module = esm ? after + 1 : after + 3;
    if (unquote(m.at(module)) !== "@playwright/test") continue;
    if (esm ? m.at(after) !== "from" : m.at(after + 1) !== "require") continue;
    let end = module + (esm ? 1 : 2);
    if (m.at(end) === ";") end++;
    imports.push({ start: i, end });
    for (const { start, end: stop } of m.parts(i + 1)) {
      const exported = m.at(start);
      if (exported === "test" || exported === "expect") names[exported] = m.at(stop - 1);
      else m.warn(start, `Replace Playwright import ${exported}.`);
    }
  }
  return { names, imports };
}

export function migratePlaywrightTestSource(
  source: string,
  filePath: string,
  options: FlowOptions = {},
) {
  const m = new Migration(source);
  const { names, imports } = playwrightImports(m, options);
  if (!names.test) return m.result();
  const notes = m.todos.map(({ reason }) => TODO + reason + "\n").join("");
  const items = declarations(m, names, { start: 0, end: m.length });
  const first = items[0];
  const last = items.at(-1);
  const extension = items.find((item) => item.method === "extend");
  if (extension || !first || !last) {
    let start = 0;
    while (start < m.length && !(m.at(start) === names.test && call(m, start))) start++;
    if (!extension && start === m.length) return m.result();
    const note = m.warn(
      extension?.start ?? start,
      extension
        ? `Port ${names.test}.extend fixtures before migrating this file.`
        : "Review dynamically registered tests.",
    );
    return m.result(
      `import { flow } from "spana-test";\n\n${notes}${note}export default flow.fixme(${JSON.stringify(filePath)}, async () => {});\n\n${commented(source)}`,
    );
  }

  // Hooks belong to the suite builder. Independent top-level flows keep
  // their original names, even with intervening helper declarations.
  let suffix = "";
  if (items.some((item) => hooks.has(item.method))) {
    const title =
      filePath
        .split(/[/\\]/)
        .at(-1)
        ?.replace(/\.(spec|test)\.[^.]+$/, "") ?? "Migrated";
    m.helpers.add("suite");
    m.edits.push({
      start: first.start,
      end: first.start,
      code: `export default suite(${JSON.stringify(title)}, (s) => {\n`,
    });
    for (const item of items) rewriteDeclaration(m, names, item, true, "", 0);
    m.edits.push({ start: last.end, end: last.end, code: ";\n})" });
  } else {
    const exports: string[] = [];
    for (const item of items) {
      const variable = `migrated${exports.length + 1}`;
      const prefix = items.length === 1 ? "export default " : `const ${variable} = `;
      if (rewriteDeclaration(m, names, item, false, prefix, 0)) {
        exports.push((item.method === "describe" ? "..." : "") + variable);
      }
    }
    if (items.length !== 1 || exports.length === 0)
      suffix = `\nexport default [${exports.join(", ")}];\n`;
  }
  const helpers = [...m.helpers].join(", ");
  const header = helpers ? `import { ${helpers} } from "spana-test";` : "";
  const settings = options.flowTimeout
    ? `\nexport const settings = { timeout: ${options.flowTimeout} };`
    : "";
  for (const span of imports) {
    m.edits.push({ ...span, code: span === imports[0] ? notes + header + settings : "" });
  }
  return m.result(m.render(m.edits) + suffix);
}
