# Changelog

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
