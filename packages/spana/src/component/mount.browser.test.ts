import { afterAll, beforeAll, describe, expect as bunExpect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseWebHierarchy } from "../drivers/playwright-parser.js";
import { executeFlow } from "../core/engine.js";
import { createCdpApp, type DirectCdpAppHandle } from "../index.js";
import {
  componentFlow,
  createComponentMounter,
  disposeComponentServers,
  type ComponentMount,
} from "./index.js";
import { sharedComponentServer } from "./vite-server.js";

// Vite and React come from apps/studio; the React fixtures live in a temp dir inside the
// workspace, so Vite's default fs.allow (the workspace root) serves them and `dedupe` resolves
// react. Everything else lives under the OS temp dir, where no Vite resolves: the plain server.
const STUDIO_ROOT = join(import.meta.dir, "../../../../apps/studio");
const reactRoot = mkdtempSync(join(import.meta.dir, "../../.spana-ct-test-"));
const tempRoot = mkdtempSync(join(tmpdir(), "spana-ct-"));

function write(root: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
}

const REACT_FILES = {
  "react/Counter.tsx": `import { useState } from "react";
export function Counter(props: { label: string }) {
  const [count, setCount] = useState(0);
  return <button data-testid="counter" onClick={() => setCount(count + 1)}>{props.label}: {count}</button>;
}`,
  "react/Providers.tsx": `import type { ReactNode } from "react";
export default function Providers(props: { children: ReactNode }) {
  return <section data-testid="provider">{props.children}</section>;
}`,
};

const WEB_COMPONENT_FILES = {
  "wc/counter-el.js": `export class CounterEl extends HTMLElement {
  static observedAttributes = ["label"];
  count = 0;
  constructor() {
    super();
    this.attachShadow({ mode: "open" }).innerHTML = '<button data-testid="wc-button"></button><slot></slot>';
    this.shadowRoot.querySelector("button").addEventListener("click", () => { this.count++; this.paint(); });
  }
  connectedCallback() { this.paint(); }
  attributeChangedCallback() { this.paint(); }
  paint() { this.shadowRoot.querySelector("button").textContent = (this.getAttribute("label") ?? "?") + ": " + this.count; }
}
customElements.define("counter-el", CounterEl);`,
};

// Tiny stand-ins with the same API shape as vue / svelte, enough to run the generated harness.
const SHIM_FILES = {
  "shims/vue.js": `const apps = new Set();
let pending;
export function reactive(target) {
  return new Proxy(target, { set(t, k, v) { t[k] = v; pending ??= Promise.resolve().then(() => { pending = undefined; apps.forEach((a) => a.render()); }); return true; } });
}
export const nextTick = () => pending ?? Promise.resolve();
export const h = (type, props, children) => ({ type, props: props ?? {}, children });
function toDom(node) {
  if (typeof node === "string") return document.createTextNode(node);
  if (typeof node.type !== "string") return toDom(node.type.render(node.props, node.children ?? {}));
  const el = document.createElement(node.type);
  for (const [k, v] of Object.entries(node.props)) k === "innerHTML" ? (el.innerHTML = v) : el.setAttribute(k, v);
  for (const child of [].concat(node.children ?? [])) el.append(toDom(child));
  return el;
}
export function createApp(component) {
  const app = {
    use(plugin) { (typeof plugin === "function" ? plugin : plugin.install)(app); return app; },
    mount(el) { app.el = el; apps.add(app); app.render(); },
    render() { app.el.replaceChildren(toDom(component.render())); },
    unmount() { apps.delete(app); app.el.replaceChildren(); },
  };
  return app;
}`,
  "vue/Greeting.js": `import { h } from "vue";
export default { render: (props, slots) => h("p", { "data-testid": "vue-greeting" }, ["Hello " + props.name + " ", slots.default()]) };`,
  "vue/plugin.js": `export default (app) => { document.body.dataset.vuePlugin = "installed"; };`,
  "shims/svelte4.js": `export const tick = () => Promise.resolve();`,
  "svelte/Badge4.js": `export default class Badge4 {
  constructor({ target, props }) { this.target = target; this.props = props; this.el = document.createElement("span"); this.el.dataset.testid = "badge"; target.append(this.el); this.paint(); }
  paint() { this.el.textContent = "v4 " + this.props.text; }
  $set(next) { Object.assign(this.props, next); this.paint(); }
  $destroy() { this.el.remove(); }
}`,
  "shims/svelte5.js": `export const tick = () => Promise.resolve();
export const createRawSnippet = (fn) => fn;
export function mount(component, { target, props }) { return component(target, props); }
export function unmount(exports) { exports.destroy(); }`,
  "shims/svelte-legacy.js": `export function createClassComponent({ component, target, props }) {
  const state = { ...props };
  let exports = component(target, state);
  return { $set(next) { Object.assign(state, next); exports.update(); }, $destroy() { exports.destroy(); } };
}`,
  "svelte/Badge5.js": `export default function Badge5(target, props) {
  const el = document.createElement("span");
  el.dataset.testid = "badge";
  const paint = () => { el.innerHTML = "v5 " + props.text + (props.children ? " " + props.children().render() : ""); };
  paint();
  target.append(el);
  return { update: paint, destroy: () => el.remove() };
}`,
};

// Stand-ins for @angular/core and @angular/platform-browser with the calls the adapter makes.
const ANGULAR_FILES = {
  "shims/angular-core.js": `export const provideZonelessChangeDetection = () => ({ provide: "ZONELESS", useValue: true });
export function createComponent(Component, { environmentInjector, hostElement, projectableNodes }) {
  const inputs = {};
  return {
    hostView: { check: () => Component.render(hostElement, inputs, environmentInjector, projectableNodes) },
    setInput(key, value) { inputs[key] = value; },
    // Like Angular, destroying the component removes its host element.
    destroy() { hostElement.remove(); },
  };
}`,
  "shims/angular-platform-browser.js": `export async function createApplication({ providers }) {
  const views = new Set();
  return {
    injector: { get: (token) => providers.find((p) => p.provide === token)?.useValue },
    attachView: (view) => views.add(view),
    tick: () => views.forEach((view) => view.check()),
    destroy: () => views.clear(),
  };
}`,
  "angular/greeting.component.js": `export class GreetingComponent {
  static render(host, inputs, injector, projected) {
    host.innerHTML = '<p data-testid="ng-greeting"></p>';
    const p = host.firstChild;
    p.textContent = injector.get("GREETING") + " " + inputs.name + (injector.get("ZONELESS") ? " zoneless " : " ");
    p.append(...(projected?.[0] ?? []));
  }
}`,
  "angular/providers.js": `export default [{ provide: "GREETING", useValue: "Hello" }];`,
};
const ANGULAR_IMPORTS = {
  "@angular/core": "/shims/angular-core.js",
  "@angular/platform-browser": "/shims/angular-platform-browser.js",
};

const svelte5Root = join(tempRoot, "svelte5-project");

const rootHtml = (session: DirectCdpAppHandle) =>
  session.app.evaluate<string>("document.getElementById('spana-ct-root').innerHTML");

describe("component testing: mount() in Direct CDP Chromium", () => {
  let session: DirectCdpAppHandle;
  let mount: ComponentMount;

  beforeAll(async () => {
    write(reactRoot, REACT_FILES);
    write(tempRoot, { ...WEB_COMPONENT_FILES, ...SHIM_FILES, ...ANGULAR_FILES });
    // Svelte 5 is detected from rootDir's installed svelte, which picks the svelte/legacy path.
    write(svelte5Root, {
      "node_modules/svelte/package.json": '{ "name": "svelte", "version": "5.0.0" }',
      "shims/svelte5.js": SHIM_FILES["shims/svelte5.js"],
      "shims/svelte-legacy.js": SHIM_FILES["shims/svelte-legacy.js"],
      "Badge5.js": SHIM_FILES["svelte/Badge5.js"],
    });
    // Start the shared Vite server up front so the React test measures mounting, not Vite boot.
    [session] = await Promise.all([
      createCdpApp({ headless: true }),
      sharedComponentServer({ rootDir: STUDIO_ROOT }),
    ]);
    mount = createComponentMounter(session, { rootDir: tempRoot });
  });

  afterAll(async () => {
    await session?.close();
    await disposeComponentServers();
    rmSync(reactRoot, { recursive: true, force: true });
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test("React through Vite: state, live rerender without reload, providers, unmount", async () => {
    const counter = await mount({
      component: join(reactRoot, "react/Counter.tsx"),
      exportName: "Counter",
      props: { label: "Clicks" },
      providers: join(reactRoot, "react/Providers.tsx"),
      rootDir: STUDIO_ROOT,
      styles: "button { font-size: 18px; }",
      viewport: { width: 640, height: 480 },
    });
    bunExpect(counter.url).toContain("/@spana-ct/harness.html?id=");
    await session.expect({ testID: "provider" }).toBeVisible();
    await session.expect({ testID: "counter" }).toHaveText("Clicks: 0");
    await session.app.tap({ testID: "counter" });
    await session.expect({ testID: "counter" }).toHaveText("Clicks: 1");

    await session.app.evaluate("window.__noReload = 'kept'");
    await counter.rerender({ label: "Updated" });
    await session.expect({ testID: "counter" }).toHaveText("Updated: 1");
    bunExpect(await session.app.evaluate<string>("window.__noReload")).toBe("kept");
    bunExpect(await session.app.evaluate<number>("window.innerWidth")).toBe(640);
    await counter.toPassAccessibilityAudit({ severity: "serious" });

    await counter.unmount();
    bunExpect(await rootHtml(session)).toBe("");

    // A second Vite mount imports into the same document; component state starts over.
    const bootId = await session.app.evaluate<string>("window.__spanaHarnessBootId");
    await mount({
      component: join(reactRoot, "react/Counter.tsx"),
      exportName: "Counter",
      props: { label: "Second" },
      rootDir: STUDIO_ROOT,
    });
    await session.expect({ testID: "counter" }).toHaveText("Second: 0");
    bunExpect(await session.app.evaluate<string>("window.__spanaHarnessBootId")).toBe(bootId);
    bunExpect(await session.app.evaluate<string>("window.__noReload")).toBe("kept");
  });

  test("Web Component without Vite: shadow DOM, attribute rerender, slots, unmount", async () => {
    const widget = await mount({
      framework: "html",
      component: "./wc/counter-el.js",
      exportName: "CounterEl",
      props: { label: "Count" },
      slots: { default: "<em data-testid='wc-slot'>slotted</em>" },
    });
    await session.expect({ testID: "wc-button" }).toHaveText("Count: 0");
    await session.app.tap({ testID: "wc-button" });
    await session.expect({ testID: "wc-button" }).toHaveText("Count: 1");
    await session.expect({ testID: "wc-slot" }).toHaveText("slotted");

    await session.app.evaluate("window.__noReload = 'kept'");
    await widget.rerender({ label: "Updated" });
    await session.expect({ testID: "wc-button" }).toHaveText("Updated: 1");
    bunExpect(await session.app.evaluate<string>("window.__noReload")).toBe("kept");

    // The hydrated-mode reset hook empties the root; the next rerender mounts again.
    await session.app.evaluate("window.__spanaReset()");
    bunExpect(await rootHtml(session)).toBe("");
    await widget.rerender({ label: "Again" });
    await session.expect({ testID: "wc-button" }).toHaveText("Again: 0");

    await widget.unmount();
    bunExpect(await rootHtml(session)).toBe("");
  });

  test("HTML template and factory mounts; a missing export fails fast with its reason", async () => {
    await mount({
      component: "<counter-el></counter-el>",
      headHtml: '<script type="module" src="/wc/counter-el.js"></script>',
      props: { label: "Tpl" },
    });
    await session.expect({ testID: "wc-button" }).toHaveText("Tpl: 0");

    const factory = await mount<{ n: number }>({
      component: (props) => `<output data-testid="out">${props.n * 2}</output>`,
      props: { n: 21 },
    });
    await session.expect({ testID: "out" }).toHaveText("42");
    await factory.rerender({ n: 5 });
    await session.expect({ testID: "out" }).toHaveText("10");

    const failure = await mount({
      framework: "html",
      component: "./wc/counter-el.js",
      exportName: "Nope",
    }).then(
      () => "mounted",
      (error: unknown) => String(error),
    );
    bunExpect(failure).toContain('Component module has no export "Nope"');
  });

  test("Vue 3 harness runs: reactive props, slots, plugin providers, unmount", async () => {
    const greeting = await mount({
      framework: "vue",
      component: "./vue/Greeting.js",
      props: { name: "Ada" },
      slots: { default: "<b>!</b>" },
      providers: "./vue/plugin.js",
      importMap: { vue: "/shims/vue.js" },
    });
    await session.expect({ testID: "vue-greeting" }).toHaveText("Hello Ada !");
    bunExpect(await session.app.evaluate<string>("document.body.dataset.vuePlugin")).toBe(
      "installed",
    );
    await greeting.rerender({ name: "Grace" });
    await session.expect({ testID: "vue-greeting" }).toHaveText("Hello Grace !");
    await greeting.unmount();
    bunExpect(await rootHtml(session)).toBe("");
  });

  test("Svelte 4 harness runs: new Component, $set rerender, $destroy", async () => {
    const badge = await mount({
      framework: "svelte",
      component: "./svelte/Badge4.js",
      props: { text: "one" },
      importMap: { svelte: "/shims/svelte4.js" },
    });
    await session.expect({ testID: "badge" }).toHaveText("v4 one");
    await badge.rerender({ text: "two" });
    await session.expect({ testID: "badge" }).toHaveText("v4 two");
    await badge.unmount();
    bunExpect(await rootHtml(session)).toBe("");
  });

  test("Svelte 5 harness runs: createClassComponent, snippets, $set rerender, unmount", async () => {
    const badge = await mount({
      framework: "svelte",
      component: "./Badge5.js",
      rootDir: svelte5Root,
      props: { text: "one" },
      slots: { default: "<i>kid</i>" },
      importMap: { svelte: "/shims/svelte5.js", "svelte/legacy": "/shims/svelte-legacy.js" },
    });
    await session.expect({ testID: "badge" }).toHaveText("v5 one kid");
    await badge.rerender({ text: "two" });
    await session.expect({ testID: "badge" }).toHaveText("v5 two kid");
    await badge.unmount();
    bunExpect(await rootHtml(session)).toBe("");
  });

  test("Angular standalone harness runs: providers, setInput rerender, destroy keeps the root", async () => {
    const greeting = await mount({
      framework: "angular",
      component: "./angular/greeting.component.js",
      exportName: "GreetingComponent",
      props: { name: "Ada" },
      slots: { default: "<i>kid</i>" },
      providers: "./angular/providers.js",
      importMap: ANGULAR_IMPORTS,
    });
    await session.expect({ testID: "ng-greeting" }).toHaveText("Hello Ada zoneless kid");
    await greeting.rerender({ name: "Grace" });
    await session.expect({ testID: "ng-greeting" }).toHaveText("Hello Grace zoneless kid");
    await greeting.unmount();
    bunExpect(await rootHtml(session)).toBe("");

    // The root survives destroy(), so the next mount reuses the page.
    await mount({
      framework: "angular",
      component: "./angular/greeting.component.js",
      exportName: "GreetingComponent",
      props: { name: "again" },
      providers: "./angular/providers.js",
      importMap: ANGULAR_IMPORTS,
    });
    await session.expect({ testID: "ng-greeting" }).toHaveText("Hello again zoneless");
  });

  test("sequential mounts reuse the live page and leave nothing of the last mount behind", async () => {
    const bootId = () => session.app.evaluate<string>("window.__spanaHarnessBootId");
    const swatch = (props: { label: string }) =>
      `<output data-testid="swatch" class="swatch">${props.label}</output>`;
    await mount({
      component: swatch,
      props: { label: "first" },
      styles: ".swatch { color: rgb(255, 0, 0); }",
    });
    const firstBoot = await bootId();
    await session.expect({ testID: "swatch" }).toHaveText("first");
    await session.app.evaluate("window.__sameDocument = 'yes'");

    const started = performance.now();
    await mount({ component: swatch, props: { label: "second" } });
    const reusedMs = performance.now() - started;
    bunExpect(await bootId()).toBe(firstBoot);
    bunExpect(await session.app.evaluate<string>("window.__sameDocument")).toBe("yes");
    // Clean state: only the second mount's DOM, no styles from the first, the new props.
    bunExpect(await rootHtml(session)).toBe(
      '<output data-testid="swatch" class="swatch">second</output>',
    );
    bunExpect(
      await session.app.evaluate<string>(
        "getComputedStyle(document.querySelector('.swatch')).color",
      ),
    ).toBe("rgb(0, 0, 0)");
    bunExpect(
      await session.app.evaluate<number>(
        "document.querySelectorAll('[data-spana-ct-style]').length",
      ),
    ).toBe(0);
    bunExpect(
      await session.app.evaluate<{ label: string }>("window.__spanaComponent.props"),
    ).toEqual({ label: "second" });

    const times: number[] = [];
    for (let i = 0; i < 7; i++) {
      const t0 = performance.now();
      await mount({ component: swatch, props: { label: `n${i}` } });
      times.push(performance.now() - t0);
    }
    bunExpect(await bootId()).toBe(firstBoot);
    const median = times.toSorted((a, b) => a - b)[3] ?? Number.NaN;
    console.log(
      `reused mount: first ${reusedMs.toFixed(1)} ms, median of 7 ${median.toFixed(1)} ms`,
    );

    await mount({ component: swatch, props: { label: "fresh" }, reusePage: false });
    const freshBoot = await bootId();
    bunExpect(freshBoot).not.toBe(firstBoot);
    bunExpect(
      await session.app.evaluate<string | undefined>("window.__sameDocument"),
    ).toBeUndefined();
    await mount({ component: swatch, props: { label: "head" }, headHtml: "<meta name='x'>" });
    bunExpect(await bootId()).not.toBe(freshBoot);
    await session.expect({ testID: "swatch" }).toHaveText("head");
  });

  test("toMatchScreenshot: writes a baseline, matches it, fails after a visual rerender", async () => {
    const baselinesDir = join(tempRoot, "baselines");
    const box = await mount<{ color: string }>({
      component: (props) =>
        `<div data-testid="box" style="width:120px;height:48px;background:${props.color}"></div>`,
      props: { color: "rgb(0, 128, 0)" },
      styles: "body { margin: 0; } #spana-ct-root { width: 160px; padding: 8px; }",
    });
    await box.toMatchScreenshot("component-btn", { updateBaselines: true, baselinesDir });
    bunExpect(existsSync(join(baselinesDir, "unknown-web", "component-btn.png"))).toBe(true);
    await box.toMatchScreenshot("component-btn", { baselinesDir });

    await box.rerender({ color: "rgb(0, 0, 255)" });
    const failure = await box.toMatchScreenshot("component-btn", { baselinesDir }).then(
      () => "matched",
      (error: unknown) => String(error),
    );
    bunExpect(failure).toContain('Screenshot mismatch for "component-btn"');
  });

  test("componentFlow injects mount() into a flow run by the engine", async () => {
    const definition = componentFlow(
      "badge flow",
      { tags: ["ct"], mountDefaults: { rootDir: tempRoot } },
      async ({ mount: mountInFlow, expect }) => {
        await mountInFlow({ component: "<output data-testid='flow-out'>in flow</output>" });
        await expect({ testID: "flow-out" }).toHaveText("in flow");
      },
    );
    bunExpect(definition.config.autoLaunch).toBe(false);
    bunExpect(definition.config).not.toHaveProperty("mountDefaults");
    bunExpect(definition.config.tags).toEqual(["ct"]);
    const result = await executeFlow(definition, session.driver, {
      appId: "about:blank",
      platform: "web",
      coordinatorConfig: { parse: parseWebHierarchy, platform: "web" },
    });
    bunExpect(result.error?.message).toBeUndefined();
    bunExpect(result.status).toBe("passed");
  });
});
