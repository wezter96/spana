import { Predicate } from "effect";
import { flow } from "spana-test";
import type { FlowContext, Platform } from "spana-test";
import { navigateToHomeScreen } from "./support/navigation.js";

type RouteFlowCtx = Pick<FlowContext, "app" | "expect" | "platform">;

interface RouteSpec {
  name: string;
  path: string;
  selector: { testID: string };
  /** testID of the drawer item for iOS navigation. null = not in drawer. */
  drawerItem?: string;
  /** Extra steps after drawer navigation (e.g. tapping a tab). */
  afterDrawer?: (app: FlowContext["app"], expect: FlowContext["expect"]) => Promise<void>;
  /**
   * Expo Router's grouped tabs index collapses to "/" on native, so the internal
   * file-system path is not a stable Android deep link target.
   */
  androidNavigation?: "deepLink" | "drawer";
}

const WEB_BASE_URL = "http://127.0.0.1:8081";

const routeSpecs: RouteSpec[] = [
  { name: "home", path: "/", selector: { testID: "home-title" } },
  {
    name: "tabs-home",
    path: "/(drawer)/(tabs)",
    selector: { testID: "tab-one-title" },
    drawerItem: "drawer-tabs-item",
    androidNavigation: "drawer",
  },
  {
    name: "tabs-explore",
    path: "/two",
    selector: { testID: "tab-two-title" },
    drawerItem: "drawer-tabs-item",
    afterDrawer: async (app) => {
      // Navigate to the explore tab after opening the tabs screen
      await app.tap({ testID: "tabs-explore-tab" });
    },
  },
  {
    name: "modal",
    path: "/modal",
    selector: { testID: "modal-title" },
    drawerItem: "drawer-tabs-item",
    afterDrawer: async (app, expect) => {
      // Wait for tabs screen to fully load, then open modal
      await expect({ testID: "tab-one-title" }).toBeVisible({ timeout: 10_000 });
      await app.tap({ testID: "modal-open-button" });
    },
  },
  {
    name: "playground",
    path: "/playground",
    selector: { testID: "playground-title" },
    drawerItem: "drawer-playground-item",
  },
];

function routeHref(platform: Platform, route: RouteSpec): string {
  if (platform === "web") {
    return `${WEB_BASE_URL}${route.path}`;
  }

  const normalizedPath = route.path === "/" ? "" : route.path.replace(/^\/+/, "");
  return `spana://${normalizedPath}`;
}

async function openDrawerRoute(
  ctx: Pick<FlowContext, "app" | "expect">,
  drawerItem: string,
  afterDrawer?: RouteSpec["afterDrawer"],
): Promise<void> {
  await ctx.app.tap({ accessibilityLabel: "Show navigation menu" });
  await ctx.expect({ testID: drawerItem }).toBeVisible({ timeout: 5_000 });
  await ctx.app.tap({ testID: drawerItem });
  if (afterDrawer) {
    await afterDrawer(ctx.app, ctx.expect);
  }
}

async function navigateAndroidRoute(ctx: RouteFlowCtx, route: RouteSpec): Promise<void> {
  if (route.androidNavigation === "drawer" && route.drawerItem) {
    await navigateToHomeScreen(ctx);
    await ctx.expect({ accessibilityLabel: "Show navigation menu" }).toBeVisible({
      timeout: 10_000,
    });
    await openDrawerRoute(ctx, route.drawerItem, route.afterDrawer);
    return;
  }

  // Force clear state to reset scroll position and navigation stack.
  await ctx.app.launch({ deepLink: routeHref(ctx.platform, route), clearState: true });
}

async function navigateIosRoute(ctx: RouteFlowCtx, route: RouteSpec): Promise<void> {
  // Navigate via drawer menu — WDA's openUrl breaks session for custom URL schemes.
  // clearState ensures each route starts from a fresh home screen.
  await ctx.app.launch({ clearState: true });
  await ctx.expect({ accessibilityLabel: "Show navigation menu" }).toBeVisible({
    timeout: 10_000,
  });
  // For root "/" route, go directly to home
  if (route.path === "/") {
    await ctx.expect(route.selector).toBeVisible({ timeout: 10_000 });
    return;
  }
  if (route.drawerItem) {
    await openDrawerRoute(ctx, route.drawerItem, route.afterDrawer);
  }
}

async function navigateToRoute(ctx: RouteFlowCtx, route: RouteSpec): Promise<void> {
  if (ctx.platform === "android") {
    await navigateAndroidRoute(ctx, route);
    return;
  }
  if (ctx.platform === "ios") {
    await navigateIosRoute(ctx, route);
    return;
  }
  await ctx.app.openLink(routeHref(ctx.platform, route));
}

async function captureRouteScreenshot(
  ctx: RouteFlowCtx,
  route: RouteSpec,
): Promise<string | undefined> {
  try {
    await navigateToRoute(ctx, route);
    await ctx.expect(route.selector).toBeVisible({ timeout: 15_000 });
    await ctx.app.takeScreenshot(route.name);
    return undefined;
  } catch (error) {
    try {
      await ctx.app.takeScreenshot(`${route.name}-failure`);
    } catch {
      // Ignore secondary screenshot failures so the flow can continue.
    }
    return `${route.name}: ${Predicate.isError(error) ? error.message : String(error)}`;
  }
}

async function captureAllRoutes(
  ctx: RouteFlowCtx,
  routes: readonly RouteSpec[],
  index: number,
  failures: string[],
): Promise<string[]> {
  const route = routes[index];
  if (!route) return failures;
  const failure = await captureRouteScreenshot(ctx, route);
  if (failure) {
    failures.push(failure);
  }
  return captureAllRoutes(ctx, routes, index + 1, failures);
}

export default flow(
  "Framework app - capture screenshots for direct route jumps",
  {
    tags: ["e2e", "framework-app", "screenshots"],
    platforms: ["web", "android", "ios"],
    autoLaunch: false,
    timeout: 90_000,
    artifacts: {
      captureOnSuccess: true,
    },
  },
  async ({ app, expect, platform }) => {
    const failures = await captureAllRoutes({ app, expect, platform }, routeSpecs, 0, []);

    if (failures.length > 0) {
      throw new Error(`Direct route screenshot flow failed:\n- ${failures.join("\n- ")}`);
    }
  },
);
