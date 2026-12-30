import type { Selector } from "../schemas/selector.js";
import { ARIA_SNAPSHOT_HELPERS } from "./aria-snapshot-script.js";
import { serializeSelectorForDom } from "./dom-channel-serialize.js";
import { SHARED_DOM_TRAVERSAL_HELPERS } from "./dom-channel-traversal.js";
import {
  SPANA_RUNTIME_MISSING_SENTINEL,
  type InjectedRuntimeMethod,
} from "./dom-channel-runtime-script.js";

/**
 * Self-contained DOM query script evaluated over CDP / WebKit Inspector when
 * `spana-bridge` is not injected. Pierces open Shadow DOM & same-origin iframes.
 */
export function buildDomQueryScript(selector: Selector): string {
  const serialized = JSON.stringify(serializeSelectorForDom(selector));
  return `(function(sel) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    return findAcrossRoots(sel).map(toMatch);
  })(${serialized})`;
}

/**
 * Self-contained DOM scroll-into-view script that centers the matched element
 * in the viewport and returns its fresh post-scroll `DomElementMatch`.
 */
/**
 * Scroll the element matching `selector` (an iframe) into view when no part of it is inside the
 * viewport. Chrome throttles animation frames in an off-screen cross-origin frame, so the in-frame
 * stability wait would stall until its timeout (1.32). Returns true when it scrolled.
 */
export function buildDomRevealScript(selector: Selector): string {
  const serialized = JSON.stringify(serializeSelectorForDom(selector));
  return `(function(sel) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    var vw = window.innerWidth || document.documentElement.clientWidth || 0;
    var vh = window.innerHeight || document.documentElement.clientHeight || 0;
    var vp = vw > 0 && vh > 0 ? [vw, vh] : null;
    var hits = findAcrossRoots(sel);
    if (hits.length === 0) return { scrolled: false, viewport: vp };
    var el = hits[hits.length - 1].el;
    if (!el || typeof el.getBoundingClientRect !== "function") return { scrolled: false, viewport: vp };
    var r = el.getBoundingClientRect();
    if (r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw) return { scrolled: false, viewport: vp };
    try {
      el.scrollIntoView({ block: r.height > vh ? "start" : "center", inline: "nearest", behavior: "instant" });
    } catch (e) { try { el.scrollIntoView(true); } catch (e2) {} }
    return { scrolled: true, viewport: vp };
  })(${serialized})`;
}

export function buildDomScrollIntoViewScript(selector: Selector): string {
  const serialized = JSON.stringify(serializeSelectorForDom(selector));
  return `(function(sel) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    var hits = findAcrossRoots(sel);
    if (hits.length === 0) return null;
    var hit = hits[hits.length - 1];
    if (typeof hit.el.scrollIntoView === "function") {
      try { hit.el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); }
      catch (e) { try { hit.el.scrollIntoView(true); } catch (e2) {} }
    }
    return toMatch(hit);
  })(${serialized})`;
}

/**
 * Self-contained DOM synthetic tap script for `tapMode: "dom"`.
 * Pierces open Shadow DOM & same-origin iframes.
 */
export function buildDomTapScript(selector: Selector): string {
  const serialized = JSON.stringify(serializeSelectorForDom(selector));
  return `(function(sel) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    var hits = findAcrossRoots(sel, "strict");
    var usable = [];
    for (var i = 0; i < hits.length; i++) {
      if (isHitVisible(hits[i]) && isHitEnabled(hits[i])) usable.push(hits[i]);
    }
    if (usable.length === 0) return false;
    var hit = usable[pickActionIndex(usable, function(h) { return h.el; })];
    var el = hit.el;
    if (typeof el.scrollIntoView === "function") {
      try { el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); } catch (e) {}
    }
    if (!el.isConnected) return false;
    var postMatch = toMatch(hit);
    if (!postMatch.visible || !postMatch.enabled) return false;
    var rect = el.getBoundingClientRect();
    var cx = rect.left + rect.width / 2;
    var cy = rect.top + rect.height / 2;
    var init = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy };
    try { el.dispatchEvent(new PointerEvent("pointerdown", init)); } catch (e) {}
    try { el.dispatchEvent(new MouseEvent("mousedown", init)); } catch (e) {}
    if (typeof el.focus === "function") { try { el.focus(); } catch (e) {} }
    try { el.dispatchEvent(new PointerEvent("pointerup", init)); } catch (e) {}
    try { el.dispatchEvent(new MouseEvent("mouseup", init)); } catch (e) {}
    if (typeof el.click === "function") { el.click(); }
    else { el.dispatchEvent(new MouseEvent("click", init)); }
    return true;
  })(${serialized})`;
}

/**
 * Self-contained MutationObserver-reactive DOM wait script with full single-round-trip
 * Playwright-grade actionability checks when `forAction: true`:
 *   1. App-ready signal (`window.__SPANA_APP_READY__`) when defined.
 *   2. Visible + enabled match (piercing open Shadow DOM & same-origin iframes).
 *   3. Auto-scroll offscreen targets into viewport (`scrollIntoView({ behavior: "instant" })`).
 *   4. Deep `elementFromPoint` hit-test verifying no overlay/backdrop/modal obscures the target.
 *   5. 2-rAF bounding-box stability check (≤ 1px movement; bypassed when `stableFrames === 0` or
 *      `instantAnimations` style is active).
 * Retries seamlessly inside the page via `MutationObserver` + `rAF` in ONE single round trip!
 */

export type SelectOptionInput =
  | string
  | string[]
  | { value?: string; label?: string; index?: number }
  | Array<{ value?: string; label?: string; index?: number }>;

/** Build an in-page script selecting `<option>`(s) on a `<select>` element by value, label, or index. */
export function buildDomSelectOptionScript(selector: Selector, option: SelectOptionInput): string {
  const serializedSel = JSON.stringify(serializeSelectorForDom(selector));
  const specs = (Array.isArray(option) ? option : [option]).map((item) =>
    typeof item === "string" ? { valueOrLabel: item } : item,
  );
  const serializedSpecs = JSON.stringify(specs);
  return `(function(sel, specs) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    var hits = findAcrossRoots(sel);
    if (hits.length === 0) return { ok: false, error: "Select element not found" };
    var el = null;
    for (var hi = 0; hi < hits.length; hi++) {
      if (hits[hi] && hits[hi].el && hits[hi].el.tagName === "SELECT") { el = hits[hi].el; break; }
    }
    if (!el) el = hits[0].el;
    if (!el || el.tagName !== "SELECT") return { ok: false, error: "Matched element is not a <select>" };
    var opts = Array.prototype.slice.call(el.options || []);
    var matchedIndices = [];
    for (var s = 0; s < specs.length; s++) {
      var sp = specs[s];
      var foundIdx = -1;
      if (typeof sp.index === "number") {
        if (sp.index >= 0 && sp.index < opts.length) foundIdx = sp.index;
      } else if (typeof sp.value === "string") {
        for (var i = 0; i < opts.length; i++) { if (opts[i].value === sp.value) { foundIdx = i; break; } }
      } else if (typeof sp.label === "string") {
        for (var j = 0; j < opts.length; j++) { if ((opts[j].label || opts[j].text || "").trim() === sp.label.trim()) { foundIdx = j; break; } }
      } else if (typeof sp.valueOrLabel === "string") {
        for (var k = 0; k < opts.length; k++) { if (opts[k].value === sp.valueOrLabel) { foundIdx = k; break; } }
        if (foundIdx === -1) {
          for (var m = 0; m < opts.length; m++) { if ((opts[m].label || opts[m].text || "").trim() === sp.valueOrLabel.trim()) { foundIdx = m; break; } }
        }
      }
      if (foundIdx === -1) return { ok: false, error: "Option not found: " + JSON.stringify(sp) };
      matchedIndices.push(foundIdx);
    }
    if (el.multiple) {
      for (var n = 0; n < opts.length; n++) opts[n].selected = matchedIndices.indexOf(n) !== -1;
    } else if (matchedIndices.length > 0) {
      el.selectedIndex = matchedIndices[0];
    }
    el.dispatchEvent(new Event("input", { bubbles: true, cancelable: true }));
    el.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
    var selected = [];
    for (var p = 0; p < opts.length; p++) { if (opts[p].selected) selected.push(opts[p].value); }
    return { ok: true, selected: selected };
  })(${serializedSel}, ${serializedSpecs})`;
}

/** Build an in-page script that focuses the matched element cleanly. */
export function buildDomFocusScript(selector: Selector): string {
  const serializedSel = JSON.stringify(serializeSelectorForDom(selector));
  return `(function(sel) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    var hits = findAcrossRoots(sel);
    if (hits.length === 0) return false;
    var el = hits[hits.length - 1].el;
    if (typeof el.focus === "function") { el.focus(); return true; }
    return false;
  })(${serializedSel})`;
}

/**
 * Playwright's fill for a `[contenteditable]` target: no pointer action and no hit test. The last
 * visible, enabled match is scrolled into view, focused and its contents selected, so the caller's
 * insertText replaces them. Returns "selected", "not-editable" (an input or other element: use the
 * caller's other paths) or "none" (no visible, enabled match yet).
 */
export function buildDomSelectEditableContentsScript(selector: Selector): string {
  const serializedSel = JSON.stringify(serializeSelectorForDom(selector));
  return `(function(sel) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    if (!isAppReady()) return "none";
    var hits = findAcrossRoots(sel, "strict");
    for (var i = hits.length - 1; i >= 0; i--) {
      var h = hits[i];
      if (!isHitVisible(h) || !isHitEnabled(h)) continue;
      var el = h.el;
      if (!el.isContentEditable) return "not-editable";
      if (!isFullyInViewport(h)) ensureInViewport(h);
      if (typeof el.focus === "function") { try { el.focus(); } catch (e) {} }
      var doc = el.ownerDocument || document;
      var win = doc.defaultView || window;
      var range = doc.createRange();
      range.selectNodeContents(el);
      var selection = win.getSelection();
      if (!selection) return "not-editable";
      selection.removeAllRanges();
      selection.addRange(range);
      return "selected";
    }
    return "none";
  })(${serializedSel})`;
}

/** Build an in-page script that arms the moving-target tap guard directly on the matched selector element. */
export function buildDomArmTapGuardBySelectorScript(selector: Selector): string {
  const script = buildDomArmTapGuardInDocumentScript(selector);
  const framed = typeof selector === "object" && "frame" in selector && Boolean(selector.frame);
  return framed ? `(${script}) || ${FRAME_TAP_MISS_GUARD_SCRIPT}` : script;
}

/**
 * The target of a framed tap is in a cross-origin frame the page cannot reach. A trusted press in
 * the top document then means the click never went into the frame: the browser's hit test still
 * had the frame at its old place after a scroll (1.32). Stop it and flag a miss so the tap retries.
 */
const FRAME_TAP_MISS_GUARD_SCRIPT = `(function() {
  if (window.__spanaTapGuardCleanup) window.__spanaTapGuardCleanup();
  window.__spanaTapMissed = false;
  var types = ["pointerdown", "mousedown", "mouseup", "click"];
  var cleanup = function() {
    for (var i = 0; i < types.length; i++) window.removeEventListener(types[i], onEvt, true);
    if (window.__spanaTapGuardCleanup === cleanup) delete window.__spanaTapGuardCleanup;
  };
  var onEvt = function(e) {
    if (!e.isTrusted) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    window.__spanaTapMissed = true;
    if (e.type === "click") cleanup();
  };
  for (var i = 0; i < types.length; i++) window.addEventListener(types[i], onEvt, true);
  window.__spanaTapGuardCleanup = cleanup;
  return true;
})()`;

function buildDomArmTapGuardInDocumentScript(selector: Selector): string {
  const serialized = JSON.stringify(serializeSelectorForDom(selector));
  return `(function(sel) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    try {
      var hits = findAcrossRoots(sel, "strict");
      var visible = [];
      for (var i = 0; i < hits.length; i++) {
        if (isHitVisible(hits[i])) visible.push(hits[i]);
      }
      var target = visible.length > 0 ? visible[visible.length - 1] : hits[hits.length - 1];
      if (!target || !target.el || target.el.nodeType !== 1) return false;
      var el = target.el;
      var win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      var doc = el.ownerDocument || document;
      if (window.__spanaTapGuardCleanup) window.__spanaTapGuardCleanup();
      window.__spanaTapMissed = false;
      var matchTarget = function(t) { return isSameOrDescendant(el, t); };
      var cleanup = function() {
        win.removeEventListener("pointerdown", onEvt, true);
        win.removeEventListener("mousedown", onEvt, true);
        win.removeEventListener("mousedown", onPressDone, false);
        win.removeEventListener("pointerdown", onPressStart, true);
        win.removeEventListener("mousedown", onPressStart, true);
        win.removeEventListener("pointerup", onReleaseStart, true);
        win.removeEventListener("mouseup", onReleaseStart, true);
        if (removalObserver) removalObserver.disconnect();
        win.removeEventListener("mouseup", onMouseUp, true);
        win.removeEventListener("click", onEvt, true);
        if (window.__spanaTapGuardCleanup === cleanup) delete window.__spanaTapGuardCleanup;
      };
      // Bubble phase on the window: runs after the page's own press handlers. Still attached
      // then means the press did not replace the target (2.38 replica rule). A page handler that
      // stops propagation hides this listener, so a MutationObserver (which the page cannot stop)
      // also records whether the target went away during the press or later (0.26).
      var attachedAfterPress = null;
      var onPressDone = function(e) {
        if (e.isTrusted) attachedAfterPress = el.isConnected;
      };
      var pressing = false;
      var removedDuringPress = null;
      var removalObserver = null;
      try {
        removalObserver = new MutationObserver(function() {
          if (removedDuringPress === null && !el.isConnected) removedDuringPress = pressing;
        });
        removalObserver.observe(doc, { childList: true, subtree: true });
        var elRoot = el.getRootNode ? el.getRootNode() : doc;
        if (elRoot && elRoot !== doc && elRoot.nodeType === 11) removalObserver.observe(elRoot, { childList: true, subtree: true });
      } catch (moErr) {}
      var onPressStart = function(e) {
        if (!e.isTrusted || pressing) return;
        pressing = true;
        // The press is over when its task is: the next task, or the release, whichever comes first.
        spanaNative().setTimeout(function() { pressing = false; }, 0);
      };
      var onReleaseStart = function(e) {
        if (e.isTrusted) pressing = false;
      };
      var onMouseUp = function(e) {
        if (!e.isTrusted) return;
        // Content inserted between press and release moves the target away from the point: the
        // click then goes to a common ancestor. Flag it and keep listening to stop that click
        // (2.38). A target that went away, or is covered by what the press opened, is not a miss.
        if (el.isConnected && !window.__spanaTapMissed) {
          var ur = el.getBoundingClientRect();
          if ((e.clientX < ur.left || e.clientX > ur.right || e.clientY < ur.top || e.clientY > ur.bottom) && !matchTarget(e.target)) {
            e.stopImmediatePropagation();
            e.preventDefault();
            window.__spanaTapMissed = true;
          }
        } else if (!el.isConnected && (removedDuringPress === false || (removedDuringPress === null && attachedAfterPress === true)) && !window.__spanaTapMissed) {
          // Detached at release: removed by the press itself is an activation, but replaced by a
          // re-render (a keyed list inserting above it) is not: then a replica (same selector, tag and
          // text) exists, and the click reaches neither node (2.38).
          var replaced = false;
          try {
            var now = findAcrossRoots(sel);
            for (var ri = 0; ri < now.length && !replaced; ri++) {
              var cand = now[ri].el;
                if (cand && cand !== el && cand.tagName === el.tagName && (cand.textContent || "").trim() === (el.textContent || "").trim()) replaced = true;
            }
          } catch (re) {}
          if (replaced) {
            e.stopImmediatePropagation();
            e.preventDefault();
            window.__spanaTapMissed = true;
          }
        }
        if (window.__spanaTapMissed) return;
        Promise.resolve().then(cleanup);
      };
      var onEvt = function(e) {
        if (!e.isTrusted) return;
        var hit = deepElementFromPoint(doc, e.clientX, e.clientY) || e.target;
        if (!matchTarget(hit) && !matchTarget(e.target)) {
          e.stopImmediatePropagation();
          e.preventDefault();
          window.__spanaTapMissed = true;
          if (e.type === "click") cleanup();
        } else if (e.type === "click") {
          cleanup();
        }
      };
      win.addEventListener("pointerdown", onEvt, true);
      win.addEventListener("mousedown", onEvt, true);
      win.addEventListener("mousedown", onPressDone, false);
      win.addEventListener("pointerdown", onPressStart, true);
      win.addEventListener("mousedown", onPressStart, true);
      win.addEventListener("pointerup", onReleaseStart, true);
      win.addEventListener("mouseup", onReleaseStart, true);
      win.addEventListener("mouseup", onMouseUp, true);
      win.addEventListener("click", onEvt, true);
      window.__spanaTapGuardCleanup = cleanup;
      return true;
    } catch (e) { return false; }
  })(${serialized})`;
}

/** Build an in-page diagnostic script reporting why an existing element failed actionability (covered/disabled/hidden/pointer-events/unstable). */
export function buildDomActionabilityDiagScript(selector: Selector): string {
  const serialized = JSON.stringify(serializeSelectorForDom(selector));
  return `(function(sel) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    var detachedAfterScroll = Boolean(typeof window !== "undefined" && window.__spanaLastScrollDetached);
    var lastActionFailure = typeof window !== "undefined" && typeof window.__spanaLastActionDiag === "string" ? window.__spanaLastActionDiag : undefined;
    if (typeof window !== "undefined") {
      try { delete window.__spanaLastScrollDetached; } catch (e) {}
      try { delete window.__spanaLastActionDiag; } catch (e) {}
    }
    var hits = findAcrossRoots(sel);
    if (hits.length === 0) return { found: false, matchCount: 0, visibleCount: 0, detachedAfterScroll: detachedAfterScroll || undefined, lastActionFailure: lastActionFailure };
    var visibleCount = 0;
    for (var i = 0; i < hits.length; i++) {
      if (isHitVisible(hits[i])) visibleCount += 1;
    }
    var target = hits[hits.length - 1];
    var m = toMatch(target);
    var rawRect = target.el && target.el.getBoundingClientRect ? target.el.getBoundingClientRect() : null;
    var win = (target.el && target.el.ownerDocument && target.el.ownerDocument.defaultView) || window;
    var cs = target.el && target.el.nodeType === 1 && win && win.getComputedStyle ? win.getComputedStyle(target.el) : null;
    var pointerEventsNone = Boolean(cs && cs.pointerEvents === "none");
    if (!m.visible) {
      var hiddenReason = getVisibilityFailureReason(target.el, rawRect) || undefined;
      return { found: true, visible: false, enabled: m.enabled, hiddenReason: hiddenReason, pointerEventsNone: pointerEventsNone || undefined, matchCount: hits.length, visibleCount: visibleCount, detachedAfterScroll: detachedAfterScroll || undefined, lastActionFailure: lastActionFailure };
    }
    if (!m.enabled) return { found: true, visible: true, enabled: false, pointerEventsNone: pointerEventsNone || undefined, matchCount: hits.length, visibleCount: visibleCount, detachedAfterScroll: detachedAfterScroll || undefined, lastActionFailure: lastActionFailure };
    var blocker = getHitTestBlocker(target);
    return { found: true, visible: true, enabled: true, obstructedBy: blocker || undefined, pointerEventsNone: pointerEventsNone || undefined, matchCount: hits.length, visibleCount: visibleCount, detachedAfterScroll: detachedAfterScroll || undefined, lastActionFailure: lastActionFailure };
  })(${serialized})`;
}

/** Build an in-page script returning the matching DOM Element (used for CDP `DOM.setFileInputFiles`). */
export function buildDomFindElementScript(selector: Selector): string {
  const serialized = JSON.stringify(serializeSelectorForDom(selector));
  return `(function(sel) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    var hits = findAcrossRoots(sel);
    if (hits.length === 0) return null;
    return hits[hits.length - 1].el;
  })(${serialized})`;
}

/**
 * The element `uploadFile()` sets files on: the matched `<input type=file>` itself, the control of
 * the `<label>` it is in (Playwright's setInputFiles retargeting), or the file input inside it (a
 * dropzone wrapper). Anything else — a button that opens a hidden input — is returned as-is for the
 * file-chooser path. `null` when nothing matches yet.
 */
export function buildDomFindUploadTargetScript(selector: Selector): string {
  const serialized = JSON.stringify(serializeSelectorForDom(selector));
  return `(function(sel) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    var hits = findAcrossRoots(sel);
    if (hits.length === 0) return null;
    var el = hits[hits.length - 1].el;
    var isFile = function(n) { return !!n && n.tagName && n.tagName.toUpperCase() === "INPUT" && String(n.type).toLowerCase() === "file"; };
    if (isFile(el)) return el;
    var label = el.closest ? el.closest("label") : null;
    if (label && isFile(label.control)) return label.control;
    var inner = el.querySelector ? el.querySelector("input[type=file]") : null;
    if (isFile(inner)) return inner;
    return el;
  })(${serialized})`;
}

/**
 * `$eval` / `$$eval`: runs `fnSource` on the first element (or on every element) the selector
 * matches, counting hidden ones too (Playwright's slices). Resolves to `{ value }`, or to
 * `{ missing: true }` from `$eval` while nothing matches yet.
 */
export function buildDomEvalOnSelectorScript(
  selector: Selector,
  fnSource: string,
  arg: unknown,
  all: boolean,
): string {
  const serialized = JSON.stringify(serializeSelectorForDom(selector));
  const argLiteral = arg === undefined ? "undefined" : JSON.stringify(arg);
  return `(function(sel, arg) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    var els = [];
    var hits = findAcrossRoots(sel, false);
    for (var i = 0; i < hits.length; i++) if (hits[i].el) els.push(hits[i].el);
    ${all ? "" : "if (els.length === 0) return { missing: true };"}
    return Promise.resolve((${fnSource})(${all ? "els" : "els[0]"}, arg)).then(function(value) {
      return { value: value };
    });
  })(${serialized}, ${argLiteral})`;
}

/** Build a ~70-byte call to the pre-injected `window.__spanaRt` runtime. */
export function buildInjectedCallScript(method: InjectedRuntimeMethod, ...args: unknown[]): string {
  const serializedArgs = args.map((arg) => JSON.stringify(serializeSelectorForDom(arg))).join(",");
  return `window.__spanaRt?window.__spanaRt.${method}(${serializedArgs}):${JSON.stringify(SPANA_RUNTIME_MISSING_SENTINEL)}`;
}

/**
 * ARIA snapshot (YAML) of the element matching `selector`, for `toMatchAriaSnapshot()` on Direct
 * CDP. Follows the tree and render rules of Playwright's ariaSnapshot.ts (Apache-2.0) so a baseline
 * written on one engine matches on the other. Returns `{ ok: false }` when nothing matches.
 */
export function buildDomAriaSnapshotScript(selector: Selector): string {
  const serialized = JSON.stringify(serializeSelectorForDom(selector));
  return `(function(sel) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    ${ARIA_SNAPSHOT_HELPERS}
    var hits = findAcrossRoots(sel);
    if (hits.length === 0) return { ok: false };
    return { ok: true, yaml: ariaSnapshotOf(hits[0].el) };
  })(${serialized})`;
}
