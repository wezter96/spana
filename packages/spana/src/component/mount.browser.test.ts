import { afterAll, beforeAll, describe, expect as bunExpect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

const svelte5Root = join(tempRoot, "svelte5-project");

const rootHtml = (session: DirectCdpAppHandle) =>
  session.app.evaluate<string>("document.getElementById('spana-ct-root').innerHTML");

describe("component testing: mount() in Direct CDP Chromium", () => {
  let session: DirectCdpAppHandle;
  let mount: ComponentMount;

  beforeAll(async () => {
    write(reactRoot, REACT_FILES);
    write(tempRoot, { ...WEB_COMPONENT_FILES, ...SHIM_FILES });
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
