import { describe, expect, test } from "bun:test";
import {
  detectFramework,
  generateHarnessHtml,
  generateMountModule,
  toScriptJson,
  type HarnessSpec,
} from "./adapters.js";

const transpiler = new Bun.Transpiler({ loader: "js" });

/** Throws on a syntax error in the generated module. */
const parse = (code: string) => transpiler.scan(code);

const spec = (overrides: Partial<HarnessSpec>): HarnessSpec => ({
  framework: "react",
  componentUrl: "/@fs/app/Button.tsx",
  exportName: "default",
  props: {},
  slots: {},
  ...overrides,
});

describe("detectFramework", () => {
  test.each([
    ["./Button.tsx", "react"],
    ["./Button.jsx", "react"],
    ["src/Card.vue", "vue"],
    ["src/Card.SVELTE", "svelte"],
    ["./widget.html", "html"],
    ["  <my-counter></my-counter>", "html"],
    ["src/app/button.component.ts", "angular"],
    ["C:\\repo\\src\\Card.Component.TS", "angular"],
  ] as const)("%s → %s", (component, framework) => {
    expect(detectFramework(component)).toBe(framework);
  });

  test("ambiguous paths and inline source without lang are undetected", () => {
    expect(detectFramework("./button.js")).toBeUndefined();
    expect(detectFramework("./button.service.ts")).toBeUndefined();
    expect(detectFramework({ source: "export default 1" })).toBeUndefined();
    expect(detectFramework({ source: "<template></template>", lang: "vue" })).toBe("vue");
  });
});

describe("toScriptJson", () => {
  test("cannot close a script tag or break a JS string with line separators", () => {
    const json = toScriptJson({
      label: "</script><script>alert(1)</script>",
      sep: "a\u2028b\u2029c",
    });
    expect(json).not.toContain("</script");
    expect(json).not.toContain("\u2028");
    expect(json).not.toContain("\u2029");
    expect(JSON.parse(json)).toEqual({
      label: "</script><script>alert(1)</script>",
      sep: "a\u2028b\u2029c",
    });
  });
});

describe("generateMountModule", () => {
  test("every framework produces a parseable module with the shared bridge", () => {
    for (const framework of ["react", "vue", "svelte", "angular", "html"] as const) {
      const code = generateMountModule(spec({ framework, props: { label: "Hi" } }));
      expect(() => parse(code)).not.toThrow();
      expect(code).toContain("window.__spanaComponent = bridge");
      expect(code).toContain("window.__spanaReset = () => bridge.unmount()");
      expect(code).toContain("window.__spanaMountError");
      expect(code).toContain('document.getElementById("spana-ct-root")');
      expect(code).toContain('let props = {"label":"Hi"}');
    }
  });

  test("React: createRoot, flushSync render, providers wrap the element", () => {
    const code = generateMountModule(
      spec({ providersUrl: "/@fs/app/Providers.tsx", slots: { default: "<b>x</b>" } }),
    );
    const imports = parse(code).imports.map((entry) => entry.path);
    expect(imports).toEqual(
      expect.arrayContaining(["react", "react-dom/client", "react-dom", "/@fs/app/Button.tsx"]),
    );
    expect(imports).toContain("/@fs/app/Providers.tsx");
    expect(code).toContain("createElement(Providers, null, element)");
    expect(code).toContain("flushSync(");
    expect(code).toContain("reactRoot.unmount()");
  });

  test("Vue: reactive props, slots, app.use(providers), nextTick on rerender", () => {
    const code = generateMountModule(
      spec({ framework: "vue", componentUrl: "/c.vue", providersUrl: "/p.js" }),
    );
    expect(parse(code).imports.map((entry) => entry.path)).toContain("vue");
    expect(code).toContain("reactive({ ...props })");
    expect(code).toContain("app.use(Providers)");
    expect(code).toContain("await nextTick()");
    expect(code).toContain("app.unmount()");
  });

  test("Svelte: imports svelte/legacy only when Svelte 5 is known to be installed", () => {
    const modern = generateMountModule(spec({ framework: "svelte", svelteLegacy: true }));
    const unknown = generateMountModule(spec({ framework: "svelte" }));
    expect(parse(modern).imports.map((entry) => entry.path)).toContain("svelte/legacy");
    expect(parse(unknown).imports.map((entry) => entry.path)).not.toContain("svelte/legacy");
    for (const code of [modern, unknown]) {
      expect(code).toContain("svelte.mount(Component, options)");
      expect(code).toContain("new Component(options)");
      expect(code).toContain("instance.$set(next)");
    }
  });

  test("Angular: createApplication + createComponent, setInput rerender, destroy", () => {
    const code = generateMountModule(
      spec({
        framework: "angular",
        componentUrl: "/src/btn.component.ts",
        providersUrl: "/src/providers.ts",
        slots: { default: "<b>x</b>" },
      }),
    );
    const imports = parse(code).imports.map((entry) => entry.path);
    expect(imports).toEqual(
      expect.arrayContaining([
        "@angular/core",
        "@angular/platform-browser",
        "/src/btn.component.ts",
      ]),
    );
    expect(code).toContain("createApplication({ providers: [");
    expect(code).toContain(
      "ngCore.createComponent(Component, { environmentInjector: appRef.injector",
    );
    expect(code).toContain("projectableNodes: projected()");
    expect(code).toContain("appRef.attachView(compRef.hostView)");
    expect(code).toContain("compRef.setInput(key, value)");
    expect(code).toContain("appRef.tick()");
    expect(code).toContain("compRef.destroy(); appRef.destroy();");
    // Never the root itself as host: destroy() would remove it.
    expect(code).toContain('root.appendChild(document.createElement("div"))');
  });

  test("HTML: templates and factories need no component import", () => {
    const template = generateMountModule(
      spec({ framework: "html", componentUrl: undefined, template: "<x-a></x-a>" }),
    );
    expect(parse(template).imports).toEqual([]);
    expect(template).toContain('const Component = "\\u003cx-a>\\u003c/x-a>"');
    const factory = generateMountModule(
      spec({ framework: "html", componentUrl: undefined, factorySource: "(p) => `<b>${p.n}</b>`" }),
    );
    expect(() => parse(factory)).not.toThrow();
    expect(factory).toContain("const Component = ((p) => `<b>${p.n}</b>`)");
  });

  test("a named export is read from the module namespace", () => {
    const code = generateMountModule(spec({ exportName: "Counter" }));
    expect(code).toContain('__component["Counter"]');
    expect(code).toContain('has no export \\"Counter\\"');
  });
});

describe("generateHarnessHtml", () => {
  const html = generateHarnessHtml({
    key: "k</script>1",
    headHtml: '<meta name="x">',
    importMap: { vue: "/shims/vue.js" },
  });

  test("the shell: import map first, key and boot id stamped, no styles or module script", () => {
    expect(html.indexOf('type="importmap"')).toBeLessThan(html.indexOf("__spanaMount"));
    expect(html).toContain('{"imports":{"vue":"/shims/vue.js"}}');
    expect(html).toContain('window.__spanaHarnessKey = "k\\u003c/script>1"');
    expect(html).toContain("window.__spanaHarnessBootId = ");
    expect(html).toContain('<meta name="x">');
    expect(html).toContain('<div id="spana-ct-root"></div>');
    expect(html).not.toContain('type="module"');
    expect(html).not.toContain("<style");
  });

  test("__spanaMount resets the last mount, swaps styles and imports the next module", () => {
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
    expect(() => parse(script)).not.toThrow();
    expect(script).toContain("await window.__spanaReset?.()");
    expect(script).toContain("delete window.__spanaComponent");
    expect(script).toContain("delete window.__spanaMountError");
    expect(script).toContain('querySelectorAll("[data-spana-ct-style]")');
    expect(script).toContain("import(mountUrl)");
  });
});
