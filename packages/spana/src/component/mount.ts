import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { flow, type FlowConfig, type FlowContext, type FlowDefinition } from "../api/flow.js";
import { DriverError } from "../errors.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { byCss } from "../schemas/selector.js";
import {
  detectFramework,
  generateHarnessHtml,
  generateMountModule,
  ROOT_ID,
  toScriptJson,
  type HarnessSpec,
  type MountRequest,
} from "./adapters.js";
import type {
  ComponentFramework,
  ComponentHost,
  ComponentProps,
  MountDefaults,
  MountedComponent,
  MountOptions,
} from "./types.js";
import {
  harnessPath,
  inlinePath,
  mountPath,
  packageMajor,
  sharedComponentServer,
  type ComponentEntry,
  type ComponentServer,
} from "./vite-server.js";

let nextId = 0;

const DEFAULT_INLINE_LANG: Record<ComponentFramework, string> = {
  react: "jsx",
  vue: "vue",
  svelte: "svelte",
  angular: "ts",
  html: "js",
};

function resolveFramework<Props extends ComponentProps>(
  options: MountOptions<Props>,
): ComponentFramework {
  if (options.framework) return options.framework;
  if (typeof options.component === "function") return "html";
  const detected = detectFramework(options.component);
  if (detected) return detected;
  const what =
    typeof options.component === "string" ? `"${options.component}"` : "the inline component";
  throw new DriverError({
    message: `mount(): cannot detect the framework of ${what}; set options.framework.`,
  });
}

// A scheme has 2+ characters, so `C:\repo\x.tsx` stays a path.
const isUrl = (path: string): boolean => /^[a-z][a-z\d+.-]+:/i.test(path) || path.startsWith("/@");

/** URLs pass through; paths resolve against `rootDir`. */
const serverFileUrl =
  (server: ComponentServer) =>
  (path: string): string =>
    isUrl(path) ? path : server.fileUrl(resolve(server.rootDir, path));

interface Built {
  readonly spec: HarnessSpec;
  readonly inline?: ComponentEntry["inline"];
}

function buildSpec<Props extends ComponentProps>(
  id: string,
  framework: ComponentFramework,
  options: MountOptions<Props>,
  server: ComponentServer,
  svelteLegacy: boolean,
): Built {
  const fileUrl = serverFileUrl(server);
  const base = {
    framework,
    exportName: options.exportName ?? "default",
    props: options.props ?? {},
    slots: options.slots ?? {},
    svelteLegacy,
    ...(options.providers ? { providersUrl: fileUrl(options.providers) } : {}),
  };
  const { component } = options;
  if (typeof component === "function") {
    return { spec: { ...base, factorySource: component.toString() } };
  }
  if (typeof component === "string") {
    return framework === "html" && component.trimStart().startsWith("<")
      ? { spec: { ...base, template: component } }
      : { spec: { ...base, componentUrl: fileUrl(component) } };
  }
  const lang = component.lang ?? DEFAULT_INLINE_LANG[framework];
  if (server.mode === "static" && lang !== "js") {
    throw new DriverError({
      message: `mount(): inline ${lang} source needs Vite; install vite in ${server.rootDir} or use lang "js".`,
    });
  }
  return {
    spec: { ...base, componentUrl: inlinePath(id, lang) },
    inline: { lang, source: component.source },
  };
}

function splitStyles(styles: MountDefaults["styles"], fileUrl: (path: string) => string) {
  const list = styles === undefined ? [] : typeof styles === "string" ? [styles] : [...styles];
  return {
    css: list.filter((style) => style.includes("{")),
    stylesheets: list.filter((style) => !style.includes("{")).map(fileUrl),
  };
}

const READY = `window.__spanaComponent ? "mounted" : window.__spanaMountError ? "error" : false`;

async function waitForMount<T extends string>(
  host: ComponentHost<T>,
  timeout: number,
): Promise<void> {
  const state = await host.app.waitForFunction<string | false>(READY, undefined, { timeout });
  if (state !== "error") return;
  const message = await host.app.evaluate<string>("String(window.__spanaMountError)");
  throw new DriverError({ message: `mount(): the component failed to mount: ${message}` });
}

/** Same key, same shell: a mount may reuse the live page only when these did not change. */
function harnessKey(origin: string, options: Pick<MountOptions, "headHtml" | "importMap">): string {
  const shell = JSON.stringify([origin, options.headHtml ?? "", options.importMap ?? null]);
  return createHash("sha1").update(shell).digest("hex");
}

/**
 * Mount a component into the harness page and return handles to drive it. The first mount
 * opens the page; later ones reuse it (see `reusePage`).
 */
export async function mountComponent<
  Props extends ComponentProps = ComponentProps,
  T extends string = string,
>(host: ComponentHost<T>, options: MountOptions<Props>): Promise<MountedComponent<Props, T>> {
  const framework = resolveFramework(options);
  const rootDir = resolve(options.rootDir ?? process.cwd());
  const viteConfig = options.viteConfig ?? (framework === "html" ? false : undefined);
  const server = await sharedComponentServer({ rootDir, viteConfig });
  const id = String(++nextId);
  const svelteLegacy =
    framework === "svelte" && ((await packageMajor(rootDir, "svelte")) ?? 0) >= 5;
  const { spec, inline } = buildSpec(id, framework, options, server, svelteLegacy);
  const key = harnessKey(server.origin, options);
  const html = generateHarnessHtml({
    key,
    ...(options.headHtml ? { headHtml: options.headHtml } : {}),
    ...(options.importMap ? { importMap: options.importMap } : {}),
  });
  server.register(id, { html, module: generateMountModule(spec), ...(inline ? { inline } : {}) });

  if (options.viewport) await host.app.setViewport(options.viewport);
  const url = `${server.origin}${harnessPath(id)}`;
  // Read from the live document, so a navigation or context reset elsewhere is never missed.
  const reuse =
    options.reusePage !== false &&
    (await host.app.evaluate<boolean>(`window.__spanaHarnessKey === ${toScriptJson(key)}`));
  if (!reuse) await host.app.openLink(url);
  const request: MountRequest = {
    mountUrl: mountPath(id),
    ...splitStyles(options.styles, serverFileUrl(server)),
  };
  await host.app.evaluate(`window.__spanaMount(${toScriptJson(request)})`);
  await waitForMount(host, options.timeout ?? 10_000);

  const root = byCss<T>(`#${ROOT_ID}`);
  return {
    app: host.app,
    expect: host.expect,
    root,
    url,
    rerender: async (nextProps) => {
      await host.app.evaluate(`window.__spanaComponent.rerender(${toScriptJson(nextProps)})`);
    },
    unmount: async () => {
      await host.app.evaluate("window.__spanaComponent.unmount()");
    },
    toMatchScreenshot: (name, screenshotOptions) =>
      host.expect(root).toMatchScreenshot(name, screenshotOptions),
    toPassAccessibilityAudit: (auditOptions) =>
      host.expect(root).toPassAccessibilityAudit(auditOptions),
  };
}

export type ComponentMount<T extends string = string> = <
  Props extends ComponentProps = ComponentProps,
>(
  options: MountOptions<Props>,
) => Promise<MountedComponent<Props, T>>;

/** A `mount(options)` bound to `host`, with `defaults` (e.g. `rootDir`, `styles`) applied to every mount. */
export function createComponentMounter<T extends string = string>(
  host: ComponentHost<T>,
  defaults: MountDefaults = {},
): ComponentMount<T> {
  return (options) => mountComponent(host, { ...defaults, ...options });
}

export interface ComponentFlowContext<
  T extends string = string,
  R extends string = string,
> extends FlowContext<T, R> {
  readonly mount: ComponentMount<T>;
}

export interface ComponentFlowConfig<R extends string = string> extends FlowConfig<R> {
  /** Defaults for every `mount()` in this flow (e.g. `rootDir`, `viteConfig`, `providers`). */
  readonly mountDefaults?: MountDefaults;
}

/** `flow()` with a `mount` helper in the context. `autoLaunch` defaults to `false`. */
export function componentFlow<T extends string = string, R extends string = string>(
  name: string,
  configOrFn: ComponentFlowConfig<R> | ((ctx: ComponentFlowContext<T, R>) => Promise<void>),
  maybeFn?: (ctx: ComponentFlowContext<T, R>) => Promise<void>,
): FlowDefinition<T, R> {
  const config = typeof configOrFn === "function" ? {} : configOrFn;
  const fn = typeof configOrFn === "function" ? configOrFn : maybeFn;
  if (!fn) throw new DriverError({ message: `componentFlow("${name}") requires a flow function` });
  const { mountDefaults, ...flowConfig } = config;
  return flow<T, R>(name, { autoLaunch: false, ...flowConfig }, (ctx) => {
    const componentCtx = uncheckedCast<ComponentFlowContext<T, R>>(ctx);
    Object.defineProperty(componentCtx, "mount", {
      value: createComponentMounter(ctx, mountDefaults),
      configurable: true,
    });
    return fn(componentCtx);
  });
}
