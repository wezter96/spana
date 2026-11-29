# Changelog

## 0.20.0

Feedback from a team porting ~500 Playwright tests, and bugs found by wez-outreach on 0.17.0.
Several defaults change; see [Migrating from 0.17](#migrating-from-017) below.

### Behaviour changes

- **A missing screenshot baseline fails.** Without `--update-baselines`, `toMatchScreenshot` used
  to record a missing baseline and pass, so a CI run with a missing, misnamed or uncommitted
  baseline (or a renamed flow, whose name is part of the path) checked nothing. It now fails with
  the expected baseline path and writes the shot to
  `<outputDir>/<flow>-<platform>-<name>-actual.png` for review, as Playwright does. Record baselines
  with `--update-baselines`, or set `visualRegression.missingBaseline: "write"` to get the old
  behaviour (record and pass).
- **`navigationTimeout` defaults to 30 s.** It used to fall back to `defaults.waitTimeout`, so a
  suite with a 5 s element wait gave document loads and history navigations 5 s too (and, on the
  Playwright engine, overrode Playwright's own `goto` default). Navigations (`openLink`,
  `launchApp`, `reload`, `back`, `forward`, `waitForLoadState`) now get
  `execution.web.navigationTimeout ?? 30000`, independent of `waitTimeout`.
- **`failFastWhenIdle` only ends a wait when nothing can still change the page.** Idle now means:
  no DOM mutation, animation or network activity for `idleQuietMs` (the 150 ms cap on the quiet
  window after a request is gone; `defaults.idleQuietMs` is new). On Direct CDP the network is
  watched over `Network.*` events, which also see requests made before spana's runtime was
  injected, and an open `EventSource` or `WebSocket` keeps the page busy (the server may push the
  UI under test at any moment), except a dev server's hot-reload channel (Vite, webpack, Next.js,
  esbuild, livereload). Its messages and frames count as activity. UI shown by a `setTimeout` that
  fires later than `idleQuietMs` is not waited for: raise `idleQuietMs` for such pages.
- **No fetch/XHR wrapper in every page.** 0.18 wrapped `window.fetch` and
  `XMLHttpRequest.prototype.send` in every page to count requests, so `fetch.toString()` changed and
  app or init-script wrappers stacked on spana's. Direct CDP no longer wraps anything; other DOM
  channels (Playwright engine, bridge, WebKit) install the wrapper only on a page where a
  `failFastWhenIdle` wait runs.
- **`check()` / `toBeChecked()` follow labels.** An element inside a `<label>` (or the label itself)
  reports the checked state of the label's control, Playwright's "follow-label" retargeting. On
  `<label for="o2"><span>Plain</span><input id="o2" type="radio"></label>`, `check(label)` used to
  check the radio and then fail with "clicked element but it did not become checked".
- **Actions prefer an opaque match.** When several elements match an action's selector, an element
  with `opacity: 0` on itself or an ancestor (a closed menu kept in the layout) is only picked when
  no opaque one matches; spana used to take the last match, so a tap could land on the invisible
  menu item. `toBeVisible()` / `isVisible()` still count `opacity: 0` as visible, as Playwright does.
- **`app.evaluate()` across a navigation runs the function at most once.** Spana now knows
  whether the function had started when a navigation destroyed the document (a binding call at
  its start). If it had not (it was still queued while the new document committed), it runs on the
  new document instead of failing with `Execution context was destroyed`, the intermittent
  failure suites saw on `locator.evaluate*` helpers. If it had started, the error now says the page
  navigated while the function was running and that it was not re-run: it may have side effects,
  and Playwright surfaces the same failure. Wait for the navigation (`app.waitForURL()` /
  `app.waitForLoadState()`) before evaluating. Direct CDP only.
- **The published `.d.ts` files no longer need `effect` or `zod`.** effect's declarations that the
  public types reach are shipped in `dist/vendor/effect` (1.4 MB), and the config validator is typed
  without zod. A project that passes spana's `Effect` values (raw drivers) to its own `effect`
  functions now sees two copies of the effect types and may need a cast; the Promise APIs are
  unaffected. The Playwright-engine declarations still import `playwright-core` types (an optional
  peer).

### New

- **`expect.toMatchScreenshot(name, opts)`** compares the whole viewport, or the whole page with
  `fullPage: true`, like `expect.toHaveURL`. `expect({ css: "html" })` cropped to the root
  element's box.
- **`toBeInViewport({ ratio })`**: the minimum share of the element's area inside the viewport
  (`1` = all of it), as in Playwright. A failure reports the share it saw (`50% in viewport`).
- **`buildInfo.gitSha`** (exported) and `spana --version` give the commit the package was built
  from; the published `package.json` carries `gitHead`.

### Fixes

- **`toMatchScreenshot({ mask })` masked only the first match of each selector.** Every visible
  match is masked now, as Playwright's `mask: [locator]` does. With `fullPage: true` the masks are
  also placed at the right spot when the page is scrolled (they were off by the scroll offset).
- **Taps on a box that escapes an `overflow` ancestor.** The visible part of the target was clipped
  by every `overflow: hidden/clip/auto` ancestor, including ones a `position: absolute` box escapes
  (static ancestors between it and its positioned containing block), so no click point was found
  and the tap failed with "Element not found". The clip walk now follows the containing-block
  chain: a `fixed` box is clipped only by a transformed/contained ancestor, a top-layer
  `<dialog>`/popover by none. (0.19.1 fixed the `position: fixed` case wez-outreach hit on 0.17.0.)
- **A tap scrolls only when no point of the target is clear.** When the centre and corners of the
  target are covered (a toast, a sticky bar), spana now also tries a 5×5 grid over its visible box
  before scrolling it into a clear spot, so a popover that closes on scroll stays open. When the
  target is covered everywhere a scroll is still needed; a popover that closes on scroll then
  closes, as it does under Playwright (which scrolls on retry).
- Regression tests only (already fixed in 0.19.1): `byRole` names include visually hidden
  (`sr-only`) text (`<button>Lägg till<span class="sr-only"> Galleri</span></button>` is
  "Lägg till Galleri"), and text matchers read elements below the fold, including in a
  `content-visibility: auto` section (2.30 did not reproduce).

### Migrating from 0.17

Behaviour that changed between 0.17.0 and 0.20.0 and can make a suite written for 0.17 fail:

- **Screenshots:** a missing baseline fails (0.20); record with `--update-baselines` or set
  `visualRegression.missingBaseline: "write"`. `mask` covers every match (0.20).
- **Navigations throw on timeout** (0.18): `openLink`, `launchApp`, `reload`, `back`/`forward` and
  `waitForLoadState` used to go on silently. `Page.navigate` is bounded by `navigationTimeout`
  (was `evaluateTimeout`, 10 s), and the Playwright engine's `goto`/`goBack`/`goForward`/`reload`
  get `timeout: navigationTimeout`. Since 0.20 `navigationTimeout` defaults to 30 s instead of
  `defaults.waitTimeout`.
- **Visibility and roles back to Playwright semantics** (0.18): content under an `aria-hidden`
  ancestor is visible again (as in 0.15); role selectors skip `inert` subtrees; hierarchy-fallback
  names come from descendants. Flows adapted to 0.17's behaviour may need their workaround removed.
  `opacity: 0` still counts as visible; since 0.20 actions prefer an opaque match.
- **Name from content** (0.19.1): children are joined with a space unless their `display` is
  `inline` (flex/grid items, absolutely positioned `sr-only` spans), as in Chrome and Playwright.
- **`hasText` no longer matches an `<option>`'s `value`** (0.19.1), only its text; button-like
  `<input>`s still match by value.
- **`toBeVisible` / `toBeHidden`** use the in-page reactive wait on web (0.18), so
  `failFastWhenIdle` ends them early too. Since 0.20 "idle" also requires a quiet network
  (no open EventSource/WebSocket on Direct CDP) for `idleQuietMs`.
- **fetch/XHR wrapper:** 0.18 and 0.19 wrapped `fetch` and `XMLHttpRequest.prototype.send` in every
  page; 0.20 does not on Direct CDP, and elsewhere only where a `failFastWhenIdle` wait runs.
- **Tap guard** (0.18) also covers frame-scoped selectors, `settleTimeout > 0` and `tapMode: "dom"`;
  a DOM tap picks the last visible, enabled match (an opaque one first since 0.20). Clicks land on
  the exact centre again (0.19.1), and a covered target is clicked on any clear point of a 5×5
  grid before spana scrolls it (0.20).
- **`check()` / `toBeChecked()`** follow labels to their control (0.20).
- **Error text:** `Last error:` is now `Last DOM channel error:`, with new hint lines and a
  `pointer-events: none` message (0.18). `app.evaluate()` interrupted by a navigation says so
  (0.20).
- **Downloads:** the download behaviour is set once per context, at the first
  `waitForDownload`/`downloadFile` (0.18).
- **Permissions:** Playwright/W3C names are mapped to CDP names (`camera` → `videoCapture`, …) (0.18).
- **`--processes` with `hooks.beforeAll`/`afterAll`** launches a browser in the parent process (0.18).
- **No required dependencies** (0.19): `playwright-core`, `axe-core` and `effect` are optional
  peers and effect is bundled. A config without `engine` runs Chromium on Direct CDP when
  `playwright-core` is absent; Firefox/WebKit, `engine: "playwright"`, `wsEndpoint`, `channel`,
  `artifacts.har` and Electron need `playwright-core`; `toPassAccessibilityAudit` throws without
  `axe-core`. Since 0.20 the type declarations do not need `effect` (see above).
- **CHANGELOG and build info:** this file ships from 0.19.1; `buildInfo.gitSha`, `spana --version`
  and `package.json`'s `gitHead` give the commit from 0.20.

## 0.19.1

Fixes regressions from 0.17.0 / 0.18.0 that broke suites moving up from 0.15.0, and an OOPIF wait stall.

- **`byRole(role, { name })` with flex/grid children.** Name-from-content put a space only between
  children whose tag is a block element (`div`, `p`, …), so a flex button made of `<span>`s
  (`Carls Café AB` + `Join as support`) got the name `Carls Café ABJoin as support` and matched
  nothing. Children now get a space unless their computed `display` is `inline`, the rule Chrome and
  Playwright use (flex and grid items are blockified). Broken since 0.17.0.
- **Clicks inside a modal `<dialog>` failed with `hit-test failed`.** When finding the visible part of
  the target, the action check clipped it by every `overflow` ancestor, including the ones outside a
  `position: fixed` box such as a modal `<dialog>` or popover in the top layer. If the dialog's
  element sits in a short `overflow: hidden/auto` container, the visible area came out empty, so no
  click point was found. The walk now stops at a `position: fixed` box (its own overflow still
  clips). The faulty clipping dates from 0.17.0, but a failed hit-test was ignored there for targets
  already in the viewport; 0.18.0 made that failure fatal.
- **`hasText` matched an `<option>`'s `value`.** The `hasText` / `hasNotText` filter fell back to
  `el.value` for every element, so `getByText(/voucher:/)` found options whose value is
  `voucher:<id>`. Only a button-like `<input>` (`button`, `submit`, `reset`) is matched by its value
  now. Broken since 0.17.0.
- **Clicks land on the exact center again.** The click point was rounded to whole pixels before it
  was tried, which moves it by up to 0.5px. On a two-line auto-growing textarea the center sits on
  the line boundary, so a click put the caret at the end of line 1 instead of line 2. Spana now tries
  the exact center first, as 0.15.0 and Playwright do, and the rounded points only after that.
  Broken since 0.17.0.
- **No 5 s stall per step in a cross-origin iframe.** `fill` and text/value assertions on an element
  inside an OOPIF first waited their whole timeout in the main frame, which cannot see into it, and
  only then tried the iframe. They now go straight to the iframe that holds the element.
