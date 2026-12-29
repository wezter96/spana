import { PAGE_NATIVE } from "../drivers/virtual-clock.js";
import type { ComponentFramework, ComponentProps, InlineComponent } from "./types.js";

/** Browser-side description of one mount, turned into the harness page and its mount module. */
export interface HarnessSpec {
  readonly framework: ComponentFramework;
  /** URL of the component module. Absent when `template` or `factorySource` is set. */
  readonly componentUrl?: string | undefined;
  /** HTML only: template markup mounted as-is. */
  readonly template?: string;
  /** HTML only: `(props) => string | Node` source. */
  readonly factorySource?: string;
  readonly exportName: string;
  readonly props: ComponentProps;
  readonly slots: Record<string, string>;
  readonly providersUrl?: string;
  /** Svelte: `svelte/legacy` is installed (Svelte 5), so props stay reactive through `$set`. */
  readonly svelteLegacy?: boolean;
}

/** The page shell: only what a mount cannot change without a reload. */
export interface HarnessPage {
  /** Stamped on `window.__spanaHarnessKey`; a mount with another key reloads the page. */
  readonly key: string;
  readonly headHtml?: string;
  readonly importMap?: Record<string, string>;
}

/** What one mount adds to a live harness page. */
export interface MountRequest {
  readonly mountUrl: string;
  readonly css: readonly string[];
  readonly stylesheets: readonly string[];
}

export const ROOT_ID = "spana-ct-root";

/** JSON safe to embed in a script: no `</script>`, no raw U+2028/U+2029. */
export function toScriptJson(value: unknown): string {
  return (JSON.stringify(value) ?? "undefined")
    .replaceAll("<", "\\u003c")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

const ANGULAR_COMPONENT = /\.component\.ts$/i;

const EXTENSION_FRAMEWORKS: Record<string, ComponentFramework> = {
  tsx: "react",
  jsx: "react",
  vue: "vue",
  svelte: "svelte",
  html: "html",
  htm: "html",
};

/** Framework from a component path, inline `lang`, or HTML template; `undefined` when unknown. */
export function detectFramework(
  component: string | InlineComponent,
): ComponentFramework | undefined {
  if (typeof component !== "string") {
    return component.lang ? EXTENSION_FRAMEWORKS[component.lang] : undefined;
  }
  if (component.trimStart().startsWith("<")) return "html";
  if (ANGULAR_COMPONENT.test(component)) return "angular";
  const extension = /\.([a-z]+)$/i.exec(component)?.[1]?.toLowerCase();
  return extension ? EXTENSION_FRAMEWORKS[extension] : undefined;
}

function componentImports(spec: HarnessSpec): string {
  return [
    spec.componentUrl ? `import * as __component from ${toScriptJson(spec.componentUrl)};` : "",
    spec.providersUrl ? `import * as __providers from ${toScriptJson(spec.providersUrl)};` : "",
  ].join("\n");
}

function componentValue(spec: HarnessSpec): string {
  if (spec.template !== undefined) return toScriptJson(spec.template);
  if (spec.factorySource !== undefined) return `(${spec.factorySource})`;
  return `__component[${toScriptJson(spec.exportName)}]`;
}

/** Shared prelude: root, props, slots, the component and its providers. */
function prelude(spec: HarnessSpec): string {
  return `
const root = document.getElementById(${toScriptJson(ROOT_ID)});
let props = ${toScriptJson(spec.props)};
const slots = ${toScriptJson(spec.slots)};
const Component = ${componentValue(spec)};
const Providers = ${spec.providersUrl ? "__providers.default" : "undefined"};
if (Component === undefined) throw new Error(${toScriptJson(`Component module has no export "${spec.exportName}"`)});`;
}

/**
 * Shared bridge: `window.__spanaComponent` (`rerender`, `unmount`, `props`) and
 * `window.__spanaReset` for hydrated / hot-cache page reuse. Adapters define `start`,
 * `update(next)` and `stop`.
 */
const BRIDGE = `
let mounted = false;
const bridge = {
  get props() { return props; },
  async rerender(next) {
    props = { ...props, ...next };
    if (mounted) await update(next);
    else { await start(); mounted = true; }
  },
  async unmount() {
    try { if (mounted) { mounted = false; await stop(); } } finally { root.replaceChildren(); }
  },
};
window.__spanaReset = () => bridge.unmount();
try {
  await start();
  mounted = true;
  window.__spanaComponent = bridge;
} catch (error) {
  window.__spanaMountError = String((error && error.stack) || error);
}`;

function reactAdapter(): string {
  return `
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
let reactRoot;
const slotElement = (html) => createElement("span", { dangerouslySetInnerHTML: { __html: html } });
function render() {
  const named = {};
  for (const [name, html] of Object.entries(slots)) if (name !== "default") named[name] = slotElement(html);
  const children = slots.default === undefined ? undefined : slotElement(slots.default);
  const element = createElement(Component, { ...props, ...named }, children);
  flushSync(() => reactRoot.render(Providers ? createElement(Providers, null, element) : element));
}
const start = () => { reactRoot = createRoot(root); render(); };
const update = render;
const stop = () => reactRoot.unmount();`;
}

function vueAdapter(): string {
  return `
import { createApp, h, nextTick, reactive } from "vue";
const state = reactive({ ...props });
const slotFns = Object.fromEntries(Object.entries(slots).map(([name, html]) => [
  name,
  () => (html.includes("<") ? h("span", { innerHTML: html }) : html),
]));
let app;
const start = () => {
  Object.assign(state, props);
  app = createApp({ render: () => h(Component, { ...state }, slotFns) });
  if (Providers) app.use(Providers);
  app.mount(root);
};
const update = async (next) => { Object.assign(state, next); await nextTick(); };
const stop = () => app.unmount();`;
}

function svelteAdapter(spec: HarnessSpec): string {
  return `
import * as svelte from "svelte";
${spec.svelteLegacy ? 'import { createClassComponent } from "svelte/legacy";' : "const createClassComponent = undefined;"}
const context = Providers ? await Providers() : undefined;
const snippets = () => {
  const names = Object.keys(slots);
  if (names.length === 0) return {};
  if (typeof svelte.createRawSnippet !== "function") throw new Error("slots need Svelte 5 (createRawSnippet)");
  return Object.fromEntries(names.map((name) => [
    name === "default" ? "children" : name,
    svelte.createRawSnippet(() => ({ render: () => "<span>" + slots[name] + "</span>" })),
  ]));
};
let instance;
const start = () => {
  const options = { target: root, props: { ...props, ...snippets() }, context };
  if (createClassComponent) instance = createClassComponent({ component: Component, ...options });
  else if (typeof svelte.mount === "function") instance = { exports: svelte.mount(Component, options) };
  else instance = new Component(options);
};
// shortcut: Svelte 5 without svelte/legacy remounts on rerender (component state resets); install svelte in rootDir to keep it.
const update = async (next) => {
  if (typeof instance.$set === "function") instance.$set(next);
  else { await stop(); start(); }
  await svelte.tick();
};
const stop = () => (typeof instance.$destroy === "function" ? instance.$destroy() : svelte.unmount(instance.exports));`;
}

function htmlAdapter(): string {
  return `
let element;
const applyProps = (target) => {
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) target.removeAttribute(key);
    else if (typeof value === "object" || typeof value === "function") target[key] = value;
    else target.setAttribute(key, value === true ? "" : String(value));
  }
};
const appendSlots = (target) => {
  for (const [name, html] of Object.entries(slots)) {
    const template = document.createElement("template");
    template.innerHTML = html;
    for (const node of [...template.content.childNodes]) {
      if (name === "default") { target.append(node); continue; }
      if (node.nodeType === Node.TEXT_NODE && !node.textContent.trim()) continue;
      const slotted = node.nodeType === Node.ELEMENT_NODE ? node : Object.assign(document.createElement("span"), { textContent: node.textContent });
      slotted.setAttribute("slot", name);
      target.append(slotted);
    }
  }
};
const isElementClass = typeof Component === "function" && Component.prototype instanceof HTMLElement;
const tagFor = (ElementClass) => {
  const known = customElements.getName ? customElements.getName(ElementClass) : null;
  if (known) return known;
  const tag = "spana-ct-" + Math.random().toString(36).slice(2, 10);
  customElements.define(tag, ElementClass);
  return tag;
};
const render = () => {
  if (element) { applyProps(element); return; }
  if (typeof Component === "string") {
    root.innerHTML = Component;
    element = root.firstElementChild;
  } else if (isElementClass) {
    element = document.createElement(tagFor(Component));
  } else {
    const output = Component({ ...props });
    if (typeof output === "string") root.innerHTML = output;
    else root.replaceChildren(output);
    return;
  }
  if (!element) return;
  applyProps(element);
  appendSlots(element);
  if (!element.isConnected) root.append(element);
};
let provided = false;
const start = async () => {
  if (Providers && !provided) { provided = true; await Providers(root); }
  render();
};
const update = render;
const stop = () => { element = undefined; };`;
}

function angularAdapter(): string {
  return `
import * as ngCore from "@angular/core";
import { createApplication } from "@angular/platform-browser";
// No zone.js loaded: run zoneless, change detection is driven by appRef.tick() below.
const zoneless = globalThis.Zone ? undefined : (ngCore.provideZonelessChangeDetection ?? ngCore.provideExperimentalZonelessChangeDetection);
const provided = Providers ? (typeof Providers === "function" ? await Providers() : Providers) : [];
let appRef;
let compRef;
const projected = () => {
  if (slots.default === undefined) return undefined;
  const template = document.createElement("template");
  template.innerHTML = slots.default;
  return [[...template.content.childNodes]];
};
const setInputs = (next) => { for (const [key, value] of Object.entries(next)) compRef.setInput(key, value); };
const start = async () => {
  appRef = await createApplication({ providers: [...(zoneless ? [zoneless()] : []), ...[].concat(provided)] });
  // A child host: destroying the component must not take #spana-ct-root with it.
  const hostElement = root.appendChild(document.createElement("div"));
  compRef = ngCore.createComponent(Component, { environmentInjector: appRef.injector, hostElement, projectableNodes: projected() });
  appRef.attachView(compRef.hostView);
  setInputs(props);
  appRef.tick();
};
const update = (next) => { setInputs(next); appRef.tick(); };
const stop = () => { compRef.destroy(); appRef.destroy(); };`;
}

const ADAPTERS: Record<ComponentFramework, (spec: HarnessSpec) => string> = {
  react: reactAdapter,
  vue: vueAdapter,
  svelte: svelteAdapter,
  angular: angularAdapter,
  html: htmlAdapter,
};

/** The ES module that mounts `spec` into `#spana-ct-root` and registers the bridge. */
export function generateMountModule(spec: HarnessSpec): string {
  return [componentImports(spec), prelude(spec), ADAPTERS[spec.framework](spec), BRIDGE, ""].join(
    "\n",
  );
}

const ERROR_CAPTURE = `window.addEventListener("error", (event) => { window.__spanaMountError ??= String((event.error && event.error.stack) || event.message); });`;

/**
 * `window.__spanaMount(request)`: reset the previous mount and its styles, add this mount's
 * styles, then `import()` its module into the live document. Every mount, the first included,
 * goes through it, so a reused page and a fresh one run the same code.
 */
const MOUNT_FUNCTION = `window.__spanaMount = async ({ mountUrl, css, stylesheets }) => {
  try { await window.__spanaReset?.(); } catch {}
  delete window.__spanaComponent;
  delete window.__spanaMountError;
  delete window.__spanaReset;
  document.getElementById(${toScriptJson(ROOT_ID)}).replaceChildren();
  for (const node of document.querySelectorAll("[data-spana-ct-style]")) node.remove();
  const loads = stylesheets.map((href) => new Promise((done) => {
    const link = Object.assign(document.createElement("link"), { rel: "stylesheet", href, onload: done, onerror: done });
    link.dataset.spanaCtStyle = "";
    document.head.append(link);
  }));
  for (const text of css) {
    const style = Object.assign(document.createElement("style"), { textContent: text });
    style.dataset.spanaCtStyle = "";
    document.head.append(style);
  }
  await Promise.all(loads);
  const loaded = import(mountUrl).catch((error) => {
    window.__spanaMountError ??= "Failed to load " + mountUrl + ": " + String((error && error.stack) || error);
  });
  // Most mounts finish here, in this one round trip; slow ones (a cold Vite compile) are left to waitForMount.
  await Promise.race([loaded, new Promise((done) => ${PAGE_NATIVE}.setTimeout(done, 2000))]);
};`;

/** The harness shell: import map, head HTML, the root element and `window.__spanaMount`. */
export function generateHarnessHtml(page: HarnessPage): string {
  const boot = `window.__spanaHarnessBootId = Date.now().toString(36) + Math.random().toString(36).slice(2);
window.__spanaHarnessKey = ${toScriptJson(page.key)};
${ERROR_CAPTURE}
${MOUNT_FUNCTION}`;
  const head = [
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    "<title>Spana component</title>",
    page.importMap
      ? `<script type="importmap">${toScriptJson({ imports: page.importMap })}</script>`
      : "",
    `<script>${boot}</script>`,
    page.headHtml ?? "",
  ].filter(Boolean);
  return `<!doctype html>
<html lang="en">
<head>
${head.join("\n")}
</head>
<body>
<div id="${ROOT_ID}"></div>
</body>
</html>
`;
}
