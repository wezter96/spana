import type { PromiseApp } from "../api/app.js";
import type {
  PromiseExpectation,
  PromiseExpectFn,
  ScreenshotAssertionOptions,
} from "../api/expect.js";
import type { Selector } from "../schemas/selector.js";

export type ComponentFramework = "react" | "vue" | "svelte" | "angular" | "html";

export type ComponentProps = Record<string, unknown>;

/** Component source written inline. `jsx`/`tsx`/`vue`/`svelte` need Vite to compile it. */
export interface InlineComponent {
  readonly source: string;
  /** File extension the source is compiled as. Default: `jsx` for React, `vue`, `svelte`, `js` for HTML. */
  readonly lang?: "js" | "ts" | "jsx" | "tsx" | "vue" | "svelte";
}

/**
 * HTML only: `(props) => string | Node`, sent to the browser with `Function#toString()`.
 * It must not close over Node-side variables.
 */
export type HtmlComponentFactory<Props extends ComponentProps = ComponentProps> = (
  props: Props,
) => string | object;

export interface MountOptions<Props extends ComponentProps = ComponentProps> {
  /**
   * Default: detected from the component path (`.tsx`/`.jsx` React, `.vue`, `.svelte`,
   * `.component.ts` Angular, `.html` or `<…>` HTML).
   */
  framework?: ComponentFramework;
  /**
   * A module path (relative to `rootDir`), inline source, an HTML template (`"<my-el></my-el>"`),
   * or an HTML factory function.
   */
  component: string | InlineComponent | HtmlComponentFactory<Props>;
  /** Export to mount. Default: `"default"`. */
  exportName?: string;
  /** JSON-serializable props. */
  props?: Props;
  /** Slot name → HTML (`default` is the children / default slot). */
  slots?: Record<string, string>;
  /** CSS text (contains `{`) or stylesheet paths/URLs. */
  styles?: string | readonly string[];
  /** Raw HTML appended to the harness `<head>`. */
  headHtml?: string;
  /** Viewport set before the component page opens. */
  viewport?: { width: number; height: number };
  /**
   * Module path whose default export wraps the component: React — a component rendering
   * `children`; Vue — a plugin passed to `app.use`; Svelte — a function returning the `context`
   * Map; Angular — an array of providers (or a function returning one) for `createApplication`;
   * HTML — a function called with the root element before mounting.
   */
  providers?: string;
  /** Bare specifier → URL import map, for pre-built ESM served without Vite. */
  importMap?: Record<string, string>;
  /** Project root that holds the framework packages and Vite. Default: `process.cwd()`. */
  rootDir?: string;
  /**
   * Inline Vite config (merged over Spana's), a path to a Vite config file, or `false` to serve
   * plain ESM without Vite. Default: inline defaults, no config file; `false` for `html`.
   */
  viteConfig?: Record<string, unknown> | string | false;
  /**
   * Mount into the harness page already open on the same server, without reloading it: the
   * previous component is unmounted and its styles removed first. The page reloads anyway when
   * `headHtml` or `importMap` changed. `false` always opens a fresh page. Default: `true`.
   */
  reusePage?: boolean;
  /** Max ms to wait for the component to mount. Default: 10000. */
  timeout?: number;
}

/** Options shared by every mount of a mounter or component flow. */
export type MountDefaults = Omit<MountOptions, "component" | "exportName" | "props" | "slots">;

/** What `mount()` needs from a flow context or `createCdpApp()` handle. */
export interface ComponentHost<T extends string = string> {
  readonly app: PromiseApp<T>;
  readonly expect: PromiseExpectFn<T>;
}

export interface MountedComponent<
  Props extends ComponentProps = ComponentProps,
  T extends string = string,
> {
  readonly app: PromiseApp<T>;
  readonly expect: PromiseExpectFn<T>;
  /** Selector for the mount root, `#spana-ct-root`. */
  readonly root: Selector;
  /** Harness page URL. */
  readonly url: string;
  /** Merge `nextProps` into the live props and re-render in place, without reloading the page. */
  rerender(nextProps: Partial<Props>): Promise<void>;
  /** Unmount the component and empty the root. */
  unmount(): Promise<void>;
  /** Compare a shot of the mount root with its baseline. */
  toMatchScreenshot(name: string, options?: ScreenshotAssertionOptions<T>): Promise<void>;
  /** Run axe against the mount root. */
  toPassAccessibilityAudit(
    options?: Parameters<PromiseExpectation<T>["toPassAccessibilityAudit"]>[0],
  ): Promise<void>;
}
