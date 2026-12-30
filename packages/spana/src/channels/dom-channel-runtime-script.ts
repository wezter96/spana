import { SPANA_WASM_HOOK_SCRIPT } from "../drivers/wasm-utils.js";
import { SHARED_DOM_TRAVERSAL_HELPERS } from "./dom-channel-traversal.js";
import { DEFAULT_FILL_VERIFY_FALLBACK_MS } from "./dom-channel-wait-scripts.js";

/**
 * Sentinel returned by compact `buildInjectedCallScript()` expressions when
 * `window.__spanaRt` has not yet been installed in the current JS execution context.
 */
export const SPANA_RUNTIME_MISSING_SENTINEL = "__SPANA_RT_MISSING__";

/**
 * Persistent in-page Spana DOM runtime installed ONCE per document via
 * `Page.addScriptToEvaluateOnNewDocument` (or lazily on first call).
 * Cuts per-action CDP `Runtime.evaluate` payload by ~100× (~8 KB → ~70 bytes)
 * and lets V8 TurboFan JIT-compile the selector & actionability helpers once.
 */
function compactInjectedScript(source: string): string {
  const bunObj: unknown = Reflect.get(globalThis, "Bun");
  if (bunObj && typeof bunObj === "object") {
    const TranspilerCtor: unknown = Reflect.get(bunObj, "Transpiler");
    if (typeof TranspilerCtor === "function") {
      try {
        const transpiler: unknown = Reflect.construct(TranspilerCtor, [
          { loader: "js", minifyWhitespace: true },
        ]);
        if (transpiler && typeof transpiler === "object") {
          const transformSync: unknown = Reflect.get(transpiler, "transformSync");
          if (typeof transformSync === "function") {
            const out: unknown = Reflect.apply(transformSync, transpiler, [source]);
            if (typeof out === "string" && out.length > 0) return out;
          }
        }
      } catch {
        // Fallback to raw source if transpiler is unavailable or fails
      }
    }
  }
  return source;
}

declare const __SPANA_RUNTIME_MIN__: string | undefined;

/** The build puts in a minified copy, because the browser parses this script on every page load. */
export const SPANA_INJECTED_RUNTIME_SCRIPT =
  typeof __SPANA_RUNTIME_MIN__ === "string"
    ? __SPANA_RUNTIME_MIN__
    : compactInjectedScript(`(function() {
  if (typeof window === "undefined") return true;
  if (typeof location === "undefined" || location.href !== "about:blank") {
    ${SPANA_WASM_HOOK_SCRIPT}
    try {
      if (
        typeof navigator !== "undefined" &&
        navigator.storage &&
        typeof navigator.storage.getDirectory === "function" &&
        !navigator.storage.__spanaOpfsHooked
      ) {
        var origGetDirectory = navigator.storage.getDirectory;
        navigator.storage.getDirectory = function() {
          window.__spanaOpfsUsed = true;
          return origGetDirectory.apply(this, arguments);
        };
        navigator.storage.__spanaOpfsHooked = true;
      }
    } catch (e) {}
    try {
      if (
        typeof window.requestAnimationFrame === "function" &&
        !window.__spanaRafHooked
      ) {
        var __origRaf = window.requestAnimationFrame.bind(window);
        var __origCancelRaf = typeof window.cancelAnimationFrame === "function"
          ? window.cancelAnimationFrame.bind(window)
          : null;
        var __rafPending = new Set();
        // app.clock may have run first: then __origRaf is its fake one, and this is already native.
        if (!window.__spanaOrigRaf) window.__spanaOrigRaf = __origRaf;
        window.__spanaPendingRafs = 0;
        window.requestAnimationFrame = function(cb) {
          if (typeof cb !== "function") return __origRaf(cb);
          var id = __origRaf(function(ts) {
            if (__rafPending.delete(id)) {
              window.__spanaPendingRafs = __rafPending.size;
            }
            return cb(ts);
          });
          __rafPending.add(id);
          window.__spanaPendingRafs = __rafPending.size;
          return id;
        };
        if (__origCancelRaf) {
          window.cancelAnimationFrame = function(id) {
            if (__rafPending.delete(id)) {
              window.__spanaPendingRafs = __rafPending.size;
            }
            return __origCancelRaf(id);
          };
        }
        window.__spanaRafHooked = true;
      }
    } catch (e) {}
  }
  if (window.__spanaRt) return true;
  ${SHARED_DOM_TRAVERSAL_HELPERS}

  function query(sel) {
    return findAcrossRoots(sel).map(toMatch);
  }

  function scrollIntoView(sel) {
    var hits = findAcrossRoots(sel);
    if (hits.length === 0) return null;
    var hit = hits[hits.length - 1];
    if (typeof hit.el.scrollIntoView === "function") {
      try { hit.el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); }
      catch (e) { try { hit.el.scrollIntoView(true); } catch (e2) {} }
    }
    return toMatch(hit);
  }

  function tap(sel) {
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
  }

  function waitForSelector(sel, opts) {
    opts = opts || {};
    var timeoutMs = Math.max(10, Math.round(opts.timeoutMs != null ? opts.timeoutMs : 5000));
    var forAction = Boolean(opts.forAction);
    var force = Boolean(opts.force);
    var failFastWhenIdle = Boolean(opts.failFastWhenIdle);
    var idleQuietMs = Math.max(50, Math.round(opts.idleQuietMs != null ? opts.idleQuietMs : 250));
    var reqStableFrames = force ? 0 : (opts.stableFrames !== undefined ? (opts.stableFrames < 0 ? -1 : Math.round(opts.stableFrames)) : (forAction ? -1 : 0));
    var checkHitTest = force ? false : (opts.checkHitTest !== undefined ? Boolean(opts.checkHitTest) : forAction);
    var waitForAppReady = opts.waitForAppReady !== undefined ? Boolean(opts.waitForAppReady) : true;
    var armTapGuard = Boolean(opts.armTapGuard && forAction && !force);
    var tapGuardToken = Number(opts.tapGuardToken) || 0;
    var allowHidden = Boolean(!forAction && opts.includeHidden);
    if (failFastWhenIdle && !opts.hostTracksNetwork) ensureNetworkTracker();
    var instantAnim = Boolean(typeof document !== "undefined" && document.getElementById && document.getElementById("__spana_instant_anim"));
    var explicitStableFrames = (instantAnim || force) ? 0 : reqStableFrames;

    function armTapGuardOnEl(el) {
      if (!armTapGuard || !el || el.nodeType !== 1) return;
      try {
        var win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
        var doc = el.ownerDocument || document;
        if (window.__spanaTapGuardCleanup) window.__spanaTapGuardCleanup();
        window.__spanaTapMissed = false;
        var matchTarget = function(t) {
          return isSameOrDescendant(el, t);
        };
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
          if (el.isConnected && !window.__spanaTapMissed && !matchTarget(e.target)) {
            var ur = el.getBoundingClientRect();
            if (e.clientX < ur.left || e.clientX > ur.right || e.clientY < ur.top || e.clientY > ur.bottom) {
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
          reportLanded();
        };
        // The host's binding (CDP only) hears a tap that landed as soon as it lands, instead of
        // asking afterwards. Without it the host still asks, so a missing call only costs time.
        // A task later, so the click's default action already ran: a navigation it started is
        // reported to the host before this is.
        var sendLanded = function() {
          try { if (typeof window.__spanaTapLanded === "function") window.__spanaTapLanded(String(tapGuardToken)); } catch (re) {}
        };
        var reportLanded = function() {
          spanaNative().setTimeout(sendLanded, 0);
        };
        var onEvt = function(e) {
          if (!e.isTrusted) return;
          if (!matchTarget(e.target)) {
            var hit = deepElementFromPoint(doc, e.clientX, e.clientY) || e.target;
            if (!matchTarget(hit)) {
              e.stopImmediatePropagation();
              e.preventDefault();
              window.__spanaTapMissed = true;
              if (e.type === "click") cleanup();
              return;
            }
          }
          if (e.type === "click") {
            cleanup();
            if (!window.__spanaTapMissed) Promise.resolve().then(sendLanded);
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
      } catch (e) {}
    }

    function recordActionFailure(reason) {
      if (!forAction) return;
      try { window.__spanaLastActionDiag = reason; } catch (e) {}
    }

    function findCandidates() {
      if (waitForAppReady && !isAppReady()) { recordActionFailure("waiting for app ready (__SPANA_APP_READY__)"); return null; }
      if (forAction && !force && hasActiveViewTransition()) { recordActionFailure("active CSS view transition in progress"); return null; }
      var rawHits = findAcrossRoots(sel, "strict");
      if (rawHits.length === 0) {
        recordActionFailure(scrolledToUnobscure ? "element went away after spana scrolled to unobscure it (a popover or menu that closes on scroll?)" : null);
        return null;
      }
      var ready = [];
      var lastFail = null;
      for (var i = 0; i < rawHits.length; i++) {
        var h = rawHits[i];
        // An action builds the full match once, for the element it picks.
        var m = forAction ? { visible: isHitVisible(h), enabled: isHitEnabled(h) } : toMatch(h);
        if (!allowHidden && !m.visible) { lastFail = getVisibilityFailureReason(h.el, h.el && h.el.getBoundingClientRect ? h.el.getBoundingClientRect() : null) || "not visible"; continue; }
        if (forAction && !force && !m.enabled) { lastFail = "element is disabled"; continue; }
        ready.push({ hit: h, match: m });
      }
      if (ready.length === 0) recordActionFailure(lastFail);
      return ready.length > 0 ? ready : null;
    }

    // An in-viewport target whose hit test is blocked is scrolled only once it stayed blocked for
    // a few frames: a scroll can close a popover that closes on scroll (1.18).
    var blockedInViewportSince = 0;
    var scrolledToUnobscure = false;
    function checkActionableNow() {
      var ready = findCandidates();
      if (!ready) return null;
      if (!forAction) return ready.map(function(r) { return r.match; });
      var target = ready.length > 1 ? ready[pickActionIndex(ready, function(r) { return r.hit.el; })] : ready[0];
      var alreadyInViewport = isFullyInViewport(target.hit);
      var didScroll = alreadyInViewport ? false : ensureInViewport(target.hit);
      if (!force && checkHitTest && !isHitTestClear(target.hit)) {
        var nowMs = spanaNative().Date.now();
        if (alreadyInViewport && !blockedInViewportSince) blockedInViewportSince = nowMs;
        if (!alreadyInViewport || (nowMs - blockedInViewportSince >= 150 && canScrollToUnobscure(target.hit))) {
          scrolledToUnobscure = true;
          if (scrollToUnobscure(target.hit)) {
            didScroll = true;
          }
          if (!target.hit.el.isConnected) { recordActionFailure("element detached from DOM after spana scrolled to unobscure it"); return null; }
        }
        if (!isHitTestClear(target.hit)) {
          var blocker = getHitTestBlocker(target.hit);
          recordActionFailure(blocker ? ("hit-test blocked by " + blocker) : "hit-test failed (element not receiving pointer events at click point)");
          return null;
        }
      }
      var updated = toMatch(target.hit);
      if (!updated.visible) { recordActionFailure("element became hidden after scroll"); return null; }
      if (!force && !updated.enabled) { recordActionFailure("element became disabled"); return null; }
      recordActionFailure(null);
      return { hits: ready, target: target, match: updated, didScroll: didScroll };
    }

    function neededStableFrames(candidate) {
      if (force || !forAction || typeof requestAnimationFrame !== "function") return 0;
      if (explicitStableFrames >= 0) return explicitStableFrames;
      if (hasActiveAnimation(candidate.target.hit.el)) return 2;
      if (typeof window !== "undefined" && window.__spanaPendingRafs > 0) return 2;
      if (candidate.didScroll) return 1;
      return 0;
    }

    var imm = checkActionableNow();
    if (imm) {
      if (!forAction) return imm;
      if (neededStableFrames(imm) <= 0) {
        armTapGuardOnEl(imm.target.hit.el);
        return [imm.match];
      }
    }

    return new Promise(function(resolve) {
      var done = false;
      var observer = null;
      var timeoutTimer = null;
      var fallbackInterval = null;
      var idleTimer = null;
      var rafId = null;
      var checkingStability = false;

      function finish(result) {
        if (done) return;
        done = true;
        if (observer) { try { observer.disconnect(); } catch (e) {} }
        if (timeoutTimer) spanaNative().clearTimeout(timeoutTimer);
        if (fallbackInterval) spanaNative().clearInterval(fallbackInterval);
        if (idleTimer) spanaNative().clearTimeout(idleTimer);
        if (rafId !== null && typeof cancelAnimationFrame === "function") {
          try { cancelAnimationFrame(rafId); } catch (e) {}
        }
        resolve(result);
      }

      function armIdleTimer() {
        if (!failFastWhenIdle) return;
        if (idleTimer) spanaNative().clearTimeout(idleTimer);
        idleTimer = spanaNative().setTimeout(function() {
          var rootEl = document.body || document.documentElement;
          if (
            document.readyState === "complete" &&
            (!waitForAppReady || isAppReady()) &&
            !hasActiveAnimation(rootEl) &&
            !hasInflightNetwork(idleQuietMs)
          ) {
            var hit = checkActionableNow();
            if (hit && forAction) armTapGuardOnEl(hit.target.hit.el);
            finish(hit ? (forAction ? [hit.match] : hit) : []);
          } else {
            armIdleTimer();
          }
        }, idleQuietMs);
      }

      function verifyStability(candidate) {
        if (done || checkingStability) return;
        var framesToWait = neededStableFrames(candidate);
        if (!forAction || framesToWait <= 0 || typeof requestAnimationFrame !== "function") {
          if (forAction) armTapGuardOnEl(candidate.target.hit.el);
          finish(forAction ? [candidate.match] : candidate);
          return;
        }
        checkingStability = true;
        var el = candidate.target.hit.el;
        var lastRect = candidate.match.rect;
        var remainingFrames = framesToWait;

        function step() {
          if (done) return;
          if (!el.isConnected) { checkingStability = false; scheduleAttempt(); return; }
          if (checkHitTest && !isHitTestClear(candidate.target.hit)) { checkingStability = false; scheduleAttempt(); return; }
          var cur = toMatch(candidate.target.hit);
          if (!cur.visible || !cur.enabled) { checkingStability = false; scheduleAttempt(); return; }
          var dx = Math.abs(cur.rect.x - lastRect.x);
          var dy = Math.abs(cur.rect.y - lastRect.y);
          var dw = Math.abs(cur.rect.width - lastRect.width);
          var dh = Math.abs(cur.rect.height - lastRect.height);
          if (dx <= 1 && dy <= 1 && dw <= 1 && dh <= 1) {
            remainingFrames -= 1;
            if (remainingFrames <= 0) { armTapGuardOnEl(el); finish([cur]); return; }
          } else {
            recordActionFailure("element bounding box unstable (still moving)");
            remainingFrames = framesToWait;
            lastRect = cur.rect;
          }
          var __schedRaf = (typeof window !== "undefined" && window.__spanaOrigRaf) || requestAnimationFrame;
          rafId = __schedRaf(step);
        }
        var __initRaf = (typeof window !== "undefined" && window.__spanaOrigRaf) || requestAnimationFrame;
        rafId = __initRaf(step);
      }

      function attempt() {
        if (done || checkingStability) return;
        var hit = checkActionableNow();
        if (hit) {
          if (forAction) verifyStability(hit);
          else finish(hit);
          return;
        }
      }

      var scheduled = false;
      function scheduleAttempt() {
        if (done || checkingStability) return;
        armIdleTimer();
        if (scheduled) return;
        scheduled = true;
        Promise.resolve().then(function() { scheduled = false; attempt(); });
      }

      timeoutTimer = spanaNative().setTimeout(function() {
        var finalHit = checkActionableNow();
        if (finalHit && forAction) armTapGuardOnEl(finalHit.target.hit.el);
        finish(finalHit ? (forAction ? [finalHit.match] : finalHit) : []);
      }, timeoutMs);
      fallbackInterval = spanaNative().setInterval(attempt, forAction ? 40 : 120);
      if (typeof MutationObserver !== "undefined") {
        var root = document.documentElement || document.body || document;
        if (root) {
          observer = new MutationObserver(scheduleAttempt);
          observer.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
        }
      }
      armIdleTimer();
      attempt();
    });
  }

  function waitForHidden(sel, opts) {
    opts = opts || {};
    var timeoutMs = Math.max(10, Math.round(opts.timeoutMs != null ? opts.timeoutMs : 5000));
    function isHiddenNow() {
      var hits = findAcrossRoots(sel, false);
      for (var i = 0; i < hits.length; i++) {
        if (isHitVisible(hits[i])) return false;
      }
      return true;
    }
    if (isHiddenNow()) return true;
    return new Promise(function(resolve) {
      var done = false;
      var observer = null;
      var timeoutTimer = null;
      var fallbackInterval = null;
      function finish(val) {
        if (done) return;
        done = true;
        if (observer) { try { observer.disconnect(); } catch (e) {} }
        if (timeoutTimer) spanaNative().clearTimeout(timeoutTimer);
        if (fallbackInterval) spanaNative().clearInterval(fallbackInterval);
        resolve(val);
      }
      function onChange() { if (isHiddenNow()) finish(true); }
      timeoutTimer = spanaNative().setTimeout(function() { finish(isHiddenNow()); }, timeoutMs);
      fallbackInterval = spanaNative().setInterval(onChange, 120);
      if (typeof MutationObserver !== "undefined") {
        var root = document.documentElement || document.body || document;
        if (root) {
          observer = new MutationObserver(onChange);
          observer.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
        }
      }
    });
  }

  function waitForMatch(sel, opts) {
    opts = opts || {};
    var timeoutMs = Math.max(10, Math.round(opts.timeoutMs != null ? opts.timeoutMs : 5000));
    var kind = opts.kind;
    var expected = opts.expected !== undefined ? opts.expected : null;
    var expectedCount = opts.expectedCount !== undefined ? opts.expectedCount : null;
    var viewportRatio = opts.viewportRatio || 0;
    var attributeName = opts.attributeName !== undefined ? opts.attributeName : null;
    var cssProperty = opts.cssProperty !== undefined ? opts.cssProperty : null;
    var patternSource = opts.patternSource !== undefined ? opts.patternSource : null;
    var patternFlags = opts.patternFlags || "";
    var negate = Boolean(opts.negate);
    var visibleOnly = Boolean(opts.visibleOnly);
    var ignoreCase = Boolean(opts.ignoreCase);
    var propertyName = opts.propertyName !== undefined ? opts.propertyName : null;
    var expectedValue = opts.expectedValue !== undefined ? opts.expectedValue : null;
    var lastActual = undefined;
    var regex = patternSource !== null ? new RegExp(patternSource, patternFlags) : null;
    var allowHidden = kind === "text" || kind === "containsText" || kind === "matchesText" || kind === "value" || kind === "attribute" || kind === "attached" || kind === "jsProperty";

    // Every kind but the exact and partial text checks and "enabled", the common ones.
    function checkOtherKind(h, m) {
      var matched = false;
      var actualVal = undefined;
      if (kind === "matchesText") {
        var rawRe2 = m.textContent !== undefined ? m.textContent : (m.text || "");
        var actualRe = normWs(rawRe2);
        actualVal = actualRe;
        matched = Boolean(regex && (regex.test(rawRe2) || regex.test(actualRe)));
      } else if (kind === "value") {
        var val = m.value !== undefined ? m.value : "";
        actualVal = val;
        matched = regex ? regex.test(val) : (val === expected);
      } else if (kind === "attribute" && attributeName !== null) {
        var attrVal = m.attributes ? m.attributes[attributeName] : undefined;
        actualVal = attrVal;
        matched = regex
          ? (attrVal !== undefined && regex.test(attrVal))
          : (expected === null ? attrVal !== undefined : attrVal === expected);
      } else if (kind === "accessibilityLabel") {
        var lbl = m.accessibilityLabel;
        actualVal = lbl;
        matched = expected === null ? (lbl !== undefined && lbl.length > 0) : lbl === expected;
      } else if (kind === "accessibleName") {
        var accName = normWs(m.accessibleName || m.accessibilityLabel || m.text || "");
        actualVal = accName;
        matched = regex ? (regex.test(m.accessibleName || m.accessibilityLabel || m.text || "") || regex.test(accName)) : (expected === null ? accName.length > 0 : accName === normWs(expected));
      } else if (kind === "accessibleDescription") {
        var accDesc = normWs(m.accessibleDescription || "");
        actualVal = accDesc;
        matched = regex ? (regex.test(m.accessibleDescription || "") || regex.test(accDesc)) : (expected === null ? accDesc.length > 0 : accDesc === normWs(expected));
      } else if (kind === "focused") {
        actualVal = m.focused ? "focused" : "not focused";
        matched = Boolean(m.focused);
      } else if (kind === "checked") {
        actualVal = m.checked ? "checked" : "unchecked";
        matched = Boolean(m.checked);
      } else if (kind === "role") {
        var elRole2 = m.role || getImplicitRole(h.el) || "generic";
        actualVal = elRole2;
        matched = expected !== null && elRole2.toLowerCase() === String(expected).toLowerCase();
      } else if (kind === "editable") {
        actualVal = m.editable ? "editable" : "not editable";
        matched = Boolean(m.editable);
      } else if (kind === "empty") {
        actualVal = m.empty ? "empty" : (m.value || m.textContent || "non-empty");
        matched = Boolean(m.empty);
      } else if (kind === "inViewport") {
        var vpW = window.innerWidth || document.documentElement.clientWidth || 0;
        var vpH = window.innerHeight || document.documentElement.clientHeight || 0;
        var r = m.rect;
        var visW = Math.min(r.x + r.width, vpW) - Math.max(r.x, 0);
        var visH = Math.min(r.y + r.height, vpH) - Math.max(r.y, 0);
        var vpShare = r.width > 0 && r.height > 0 && visW > 0 && visH > 0 ? (visW * visH) / (r.width * r.height) : 0;
        var inVp = viewportRatio > 0 ? vpShare > viewportRatio - 1e-9 : vpShare > 0;
        actualVal = vpShare > 0 ? (Math.round(vpShare * 100) + "% in viewport") : "outside viewport";
        matched = inVp;
      } else if (kind === "jsProperty" && propertyName !== null) {
        var propNode = h.el;
        var rawProp = propNode ? propNode[propertyName] : undefined;
        actualVal = typeof rawProp === "string" ? rawProp : JSON.stringify(rawProp);
        matched = JSON.stringify(rawProp) === JSON.stringify(expectedValue);
      } else if (kind === "class") {
        var cls = m.className || "";
        actualVal = cls;
        if (regex) {
          matched = regex.test(cls);
        } else if (expected !== null) {
          var tokens = cls.trim().split(/\\s+/).filter(Boolean);
          var expectedTokens = String(expected).trim().split(/\\s+/).filter(Boolean);
          matched = expectedTokens.length > 0 && expectedTokens.every(function(tok) { return tokens.indexOf(tok) !== -1; });
        }
      } else if (kind === "css" && cssProperty !== null) {
        var elNode = h.el;
        var winObj = (elNode.ownerDocument && elNode.ownerDocument.defaultView) || window;
        var cssVal = winObj && winObj.getComputedStyle ? winObj.getComputedStyle(elNode).getPropertyValue(cssProperty).trim() : "";
        actualVal = cssVal;
        matched = regex ? regex.test(cssVal) : (expected !== null && cssVal === String(expected).trim());
      }
      return { matched: matched, actual: actualVal };
    }
    function evaluateMatch() {
      if (kind === "url") {
        var href = typeof window !== "undefined" && window.location ? String(window.location.href || "") : "";
        lastActual = href;
        var urlOk = regex
          ? regex.test(href)
          : (expected !== null && (href === expected || href.indexOf(String(expected)) !== -1));
        if (negate ? !urlOk : urlOk) return { matched: true, actual: href };
        return null;
      }
      if (kind === "title") {
        var docTitle = String(typeof document !== "undefined" ? (document.title || "") : "");
        lastActual = docTitle;
        var titleOk = regex ? regex.test(docTitle) : (expected !== null && docTitle === String(expected));
        if (negate ? !titleOk : titleOk) return { matched: true, actual: docTitle };
        return null;
      }

      var pvMode = (kind === "attached" || (kind === "count" && !visibleOnly)) ? false : (visibleOnly ? "strict" : "prefer");
      var hits = findAcrossRoots(sel, pvMode);

      if (kind === "count") {
        var matchedCount = 0;
        if (visibleOnly) {
          for (var ci = 0; ci < hits.length; ci++) {
            if (isHitVisible(hits[ci])) matchedCount++;
          }
        } else {
          matchedCount = hits.length;
        }
        lastActual = String(matchedCount);
        var countOk = expectedCount !== null && matchedCount === expectedCount;
        if (negate ? !countOk : countOk) {
          return { matched: true, actual: String(matchedCount) };
        }
        return null;
      }
      if (kind === "attached") {
        var isAttached = hits.length > 0;
        lastActual = isAttached ? "attached" : "detached";
        if (negate ? !isAttached : isAttached) return { matched: true, actual: lastActual };
        return null;
      }

      var anyVisible2 = false;
      var hiddenFallback2 = [];
      var checkMatch2 = function(h, m) {
        var matched = false;
        var actualVal = undefined;
        if (kind === "text") {
          var normTxt = normWs(m.textContent !== undefined ? m.textContent : (m.text || ""));
          actualVal = normTxt;
          matched = normTxt === (expected !== null ? normWs(expected) : expected);
        } else if (kind === "containsText") {
          var actual = normWs(m.textContent !== undefined ? m.textContent : (m.text || ""));
          actualVal = actual;
          var needle = expected !== null ? normWs(expected) : "";
          matched = expected !== null && (ignoreCase
            ? actual.toLowerCase().indexOf(needle.toLowerCase()) !== -1
            : actual.indexOf(needle) !== -1);
        } else if (kind === "enabled") {
          matched = m.enabled !== false;
          actualVal = matched ? "enabled" : "disabled";
        } else {
          var other = checkOtherKind(h, m);
          matched = other.matched;
          actualVal = other.actual;
        }
        lastActual = actualVal;
        if (negate ? !matched : matched) return { matched: true, actual: actualVal };
        return null;
      };
      for (var i = hits.length - 1; i >= 0; i--) {
        var m = toMatchFor(hits[i], kind);
        if (!allowHidden && !m.visible) {
          if (kind === "enabled" || kind === "checked") hiddenFallback2.push({ h: hits[i], m: m });
          continue;
        }
        if (m.visible) anyVisible2 = true;
        var resHit2 = checkMatch2(hits[i], m);
        if (resHit2) return resHit2;
      }
      if (!anyVisible2 && hiddenFallback2.length > 0) {
        for (var hi2 = 0; hi2 < hiddenFallback2.length; hi2++) {
          var hRes2 = checkMatch2(hiddenFallback2[hi2].h, hiddenFallback2[hi2].m);
          if (hRes2) return hRes2;
        }
      }
      return null;
    }

    var immediate = evaluateMatch();
    if (immediate) return immediate;

    return new Promise(function(resolve) {
      var done = false;
      var observer = null;
      var timeoutTimer = null;
      var fallbackInterval = null;
      var scheduled = false;
      function finish(res) {
        if (done) return;
        done = true;
        if (observer) { try { observer.disconnect(); } catch (e) {} }
        if (timeoutTimer) spanaNative().clearTimeout(timeoutTimer);
        if (fallbackInterval) spanaNative().clearInterval(fallbackInterval);
        if (typeof document !== "undefined") {
          document.removeEventListener("input", onChange, true);
          document.removeEventListener("change", onChange, true);
          document.removeEventListener("focusin", onChange, true);
          document.removeEventListener("focusout", onChange, true);
        }
        if (typeof window !== "undefined") {
          window.removeEventListener("popstate", onChange);
          window.removeEventListener("hashchange", onChange);
        }
        resolve(res);
      }
      function onChange() {
        if (done || scheduled) return;
        scheduled = true;
        Promise.resolve().then(function() {
          scheduled = false;
          if (done) return;
          var res = evaluateMatch();
          if (res) finish(res);
        });
      }
      timeoutTimer = spanaNative().setTimeout(function() {
        var finalRes = evaluateMatch();
        finish(finalRes || { matched: false, actual: lastActual });
      }, timeoutMs);
      fallbackInterval = spanaNative().setInterval(onChange, kind === "url" ? 50 : 120);
      if (typeof document !== "undefined") {
        document.addEventListener("input", onChange, true);
        document.addEventListener("change", onChange, true);
        document.addEventListener("focusin", onChange, true);
        document.addEventListener("focusout", onChange, true);
      }
      if (typeof window !== "undefined") {
        window.addEventListener("popstate", onChange);
        window.addEventListener("hashchange", onChange);
      }
      if (typeof MutationObserver !== "undefined") {
        var root = document.documentElement || document.body || document;
        if (root) {
          observer = new MutationObserver(onChange);
          observer.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
        }
      }
    });
  }

  function fill(sel, val, opts) {
    opts = opts || {};
    var timeoutMs = Math.max(10, Math.round(opts.timeoutMs != null ? opts.timeoutMs : 5000));
    var checkHitTest = opts.checkHitTest !== undefined ? Boolean(opts.checkHitTest) : false;
    var verifyDelayMs = opts.verifyDelayMs !== undefined ? Math.max(0, Math.round(opts.verifyDelayMs)) : -1;
    function writeValue(el) {
      if (el.isContentEditable) return null;
      if (typeof el.focus === "function") { try { el.focus(); } catch (e) {} }
      var tag = el.tagName;
      var win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      if (tag === "INPUT" || tag === "TEXTAREA") {
        var proto = tag === "TEXTAREA"
          ? (win.HTMLTextAreaElement && win.HTMLTextAreaElement.prototype)
          : (win.HTMLInputElement && win.HTMLInputElement.prototype);
        var desc = proto ? Object.getOwnPropertyDescriptor(proto, "value") : null;
        if (desc && typeof desc.set === "function") {
          try { desc.set.call(el, val); } catch (e) { el.value = val; }
        }
        else el.value = val;
        if (el._valueTracker && typeof el._valueTracker.setValue === "function") {
          try { el._valueTracker.setValue(val === "" ? " " : ""); } catch (e) {}
        }
      } else if (tag === "SELECT") {
        el.value = val;
      } else {
        el.value = val;
      }
      var asyncScheduled = false;
      var macrotaskScheduled = Boolean(el._valueTracker);
      var spyTimers = verifyDelayMs < 0 && win;
      var origSetTimeout = spyTimers ? win.setTimeout : null;
      var origRaf = spyTimers ? win.requestAnimationFrame : null;
      var mpProto = spyTimers && typeof MessagePort === "function" ? MessagePort.prototype : null;
      var origPostMessage = mpProto && typeof mpProto.postMessage === "function" ? mpProto.postMessage : null;
      if (spyTimers && typeof origSetTimeout === "function") {
        try {
          win.setTimeout = function(fn, delay) {
            var d = Number(delay);
            if (!isFinite(d) || d <= 50) asyncScheduled = true;
            return origSetTimeout.apply(this, arguments);
          };
        } catch (e) { origSetTimeout = null; }
      }
      if (spyTimers && typeof origRaf === "function") {
        try {
          win.requestAnimationFrame = function() {
            asyncScheduled = true;
            return origRaf.apply(this, arguments);
          };
        } catch (e) { origRaf = null; }
      }
      if (origPostMessage && mpProto) {
        try {
          mpProto.postMessage = function() {
            macrotaskScheduled = true;
            return origPostMessage.apply(this, arguments);
          };
        } catch (e) { origPostMessage = null; }
      }
      try {
        try { el.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, data: val, inputType: "insertText" })); }
        catch (e) { el.dispatchEvent(new Event("input", { bubbles: true, cancelable: true })); }
        el.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
      } finally {
        if (origSetTimeout) { try { win.setTimeout = origSetTimeout; } catch (e) {} }
        if (origRaf) { try { win.requestAnimationFrame = origRaf; } catch (e) {} }
        if (origPostMessage && mpProto) { try { mpProto.postMessage = origPostMessage; } catch (e) {} }
      }
      return { asyncScheduled: asyncScheduled, macrotaskScheduled: macrotaskScheduled };
    }
    function findEditableNow() {
      // Without a hit test, fill must still wait out a view transition: the input on screen is about
      // to be replaced (lingo's router), and a value written into it now is lost.
      if (!isAppReady() || isViewTransitionPending()) return null;
      var hits = findAcrossRoots(sel, "strict");
      for (var i = hits.length - 1; i >= 0; i--) {
        var h = hits[i];
        if (!isHitVisible(h) || !isHitEnabled(h)) continue;
        var alreadyInVp = isFullyInViewport(h);
        if (!alreadyInVp) ensureInViewport(h);
        if (checkHitTest && !isHitTestClear(h)) {
          if (!alreadyInVp || canScrollToUnobscure(h)) scrollToUnobscure(h);
          if (!h.el.isConnected || !isHitTestClear(h)) continue;
        }
        return h.el;
      }
      return null;
    }
    function verifyAndRetryFill(attemptsLeft, found) {
      var el = found || findEditableNow();
      if (!el || el.isContentEditable) return Promise.resolve(false);
      var writeInfo = writeValue(el);
      if (!writeInfo) return Promise.resolve(false);
      if (verifyDelayMs === 0) {
        var syncLatest = (el && el.isConnected && String(el.value == null ? "" : el.value) === val) ? el : (findEditableNow() || el);
        if (syncLatest && syncLatest.isConnected && String(syncLatest.value == null ? "" : syncLatest.value) === val) {
          return Promise.resolve(true);
        }
        return attemptsLeft > 1 ? verifyAndRetryFill(attemptsLeft - 1) : Promise.resolve(false);
      }
      var effectiveDelay = verifyDelayMs > 0 ? verifyDelayMs : (writeInfo.asyncScheduled ? ${DEFAULT_FILL_VERIFY_FALLBACK_MS} : 0);
      if (effectiveDelay <= 0) {
        return new Promise(function(resolve) {
          var check = function() {
            var latest = (el && el.isConnected && String(el.value == null ? "" : el.value) === val) ? el : (findEditableNow() || el);
            if (latest && latest.isConnected && String(latest.value == null ? "" : latest.value) === val) {
              resolve(true);
              return;
            }
            if (attemptsLeft > 1) {
              verifyAndRetryFill(attemptsLeft - 1).then(resolve);
            } else {
              resolve(false);
            }
          };
          // Yield one macrotask via MessageChannel when a controlled-input scheduler (e.g. React 18/19)
          // posted a message or attached _valueTracker; otherwise flush one microtask.
          if (writeInfo.macrotaskScheduled && typeof MessageChannel === "function") {
            var ch = new MessageChannel();
            ch.port1.onmessage = check;
            ch.port2.postMessage(0);
          } else if (writeInfo.macrotaskScheduled) {
            spanaNative().setTimeout(check, 0);
          } else {
            Promise.resolve().then(check);
          }
        });
      }
      return new Promise(function(resolve) {
        spanaNative().setTimeout(function() {
          var latest = (el && el.isConnected && String(el.value == null ? "" : el.value) === val) ? el : (findEditableNow() || el);
          if (latest && latest.isConnected && String(latest.value == null ? "" : latest.value) === val) {
            resolve(true);
            return;
          }
          if (attemptsLeft > 1) {
            verifyAndRetryFill(attemptsLeft - 1).then(resolve);
          } else {
            resolve(false);
          }
        }, effectiveDelay);
      });
    }
    var immEl = findEditableNow();
    if (immEl) {
      if (immEl.isContentEditable) return false;
      return verifyAndRetryFill(3, immEl);
    }
    return new Promise(function(resolve) {
      var done = false;
      var observer = null;
      var timeoutTimer = null;
      var fallbackInterval = null;
      var scheduled = false;
      var filling = false;
      function finish(ok) {
        if (done) return;
        done = true;
        if (observer) { try { observer.disconnect(); } catch (e) {} }
        if (timeoutTimer) spanaNative().clearTimeout(timeoutTimer);
        if (fallbackInterval) spanaNative().clearInterval(fallbackInterval);
        resolve(ok);
      }
      function onChange() {
        if (done || scheduled || filling) return;
        scheduled = true;
        Promise.resolve().then(function() {
          scheduled = false;
          if (done || filling) return;
          var target = findEditableNow();
          if (!target) return;
          if (target.isContentEditable) { finish(false); return; }
          filling = true;
          verifyAndRetryFill(3, target).then(function(ok) { finish(ok); });
        });
      }
      timeoutTimer = spanaNative().setTimeout(function() {
        if (filling) return;
        var target = findEditableNow();
        if (!target || target.isContentEditable) { finish(false); return; }
        filling = true;
        verifyAndRetryFill(2, target).then(function(ok) { finish(ok); });
      }, timeoutMs);
      fallbackInterval = spanaNative().setInterval(onChange, 40);
      if (typeof MutationObserver !== "undefined") {
        var root = document.documentElement || document.body || document;
        if (root) {
          observer = new MutationObserver(onChange);
          observer.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
        }
      }
    });
  }

  function checkTapGuard() {
    var m = Boolean(window.__spanaTapMissed);
    if (window.__spanaTapGuardCleanup) window.__spanaTapGuardCleanup();
    delete window.__spanaTapMissed;
    return m;
  }

  function focus(sel) {
    var hits = findAcrossRoots(sel);
    if (hits.length === 0) return false;
    var el = hits[hits.length - 1].el;
    if (typeof el.focus !== "function") return false;
    el.focus();
    return true;
  }

  async function runBatch(ops, defaultTimeoutMs) {
    var steps = [];
    var defT = Math.max(10, Math.round(defaultTimeoutMs != null ? defaultTimeoutMs : 5000));
    function failAt(idx, cmd, sel, started, msg) {
      var dur = Math.round((spanaNative().performance.now() - started) * 100) / 100;
      steps.push({ command: cmd, selector: sel, status: "failed", durationMs: dur, error: msg });
      return { ok: false, failedIndex: idx, error: msg, steps: steps };
    }
    function passAt(cmd, sel, started) {
      var dur = Math.round((spanaNative().performance.now() - started) * 100) / 100;
      steps.push({ command: cmd, selector: sel, status: "passed", durationMs: dur });
    }
    for (var i = 0; i < ops.length; i++) {
      var item = ops[i];
      var t = Math.max(10, Math.round(item.timeoutMs != null ? item.timeoutMs : defT));
      var started = spanaNative().performance.now();
      var kind = item.op;
      if (kind === "evaluate") {
        var evCmd = item.label || "evaluate";
        try {
          await (0, eval)("(" + item.expr + ")");
          passAt(evCmd, undefined, started);
        } catch (err) {
          return failAt(i, evCmd, undefined, started, String(err && err.message ? err.message : err));
        }
      } else if (kind === "tap") {
        var wTap = await waitForSelector(item.selector, {
          timeoutMs: t,
          forAction: true,
          checkHitTest: false,
          stableFrames: 0
        });
        if (!wTap || (Array.isArray(wTap) && wTap.length === 0)) {
          return failAt(i, "tap", item.selector, started, "tap target not found or not actionable");
        }
        var tapped = tap(item.selector);
        if (!tapped) {
          return failAt(i, "tap", item.selector, started, "tap dispatch failed");
        }
        passAt("tap", item.selector, started);
      } else if (kind === "fill") {
        var filled = await fill(item.selector, item.text, { timeoutMs: t, verifyDelayMs: 0 });
        if (!filled) {
          return failAt(i, "fill", item.selector, started, "fill failed or target not editable");
        }
        passAt("fill", item.selector, started);
      } else if (kind === "pressKey") {
        if (item.selector) focus(item.selector);
        var keyTarget = document.activeElement || document.body || document;
        var kInit = { key: item.key, bubbles: true, cancelable: true };
        keyTarget.dispatchEvent(new KeyboardEvent("keydown", kInit));
        keyTarget.dispatchEvent(new KeyboardEvent("keyup", kInit));
        passAt("pressKey(" + item.key + ")", item.selector, started);
      } else if (kind === "expectVisible") {
        var vis = await waitForSelector(item.selector, { timeoutMs: t, forAction: false });
        if (!vis || (Array.isArray(vis) && vis.length === 0)) {
          return failAt(i, "expect.toBeVisible", item.selector, started, "element not visible");
        }
        passAt("expect.toBeVisible", item.selector, started);
      } else if (kind === "expectHidden") {
        var hid = await waitForHidden(item.selector, { timeoutMs: t });
        if (!hid) {
          return failAt(i, "expect.toBeHidden", item.selector, started, "element still visible");
        }
        passAt("expect.toBeHidden", item.selector, started);
      } else if (kind === "expectText") {
        var isExact = Boolean(item.exact);
        var tCmd = isExact ? "expect.toHaveText" : "expect.toContainText";
        var tRes = await waitForMatch(item.selector, {
          kind: isExact ? "text" : "containsText",
          expected: item.text,
          timeoutMs: t
        });
        if (!tRes || !tRes.matched) {
          var actualTxt = tRes && tRes.actual !== undefined ? String(tRes.actual) : "";
          return failAt(i, tCmd, item.selector, started, "expected " + JSON.stringify(item.text) + " got " + JSON.stringify(actualTxt));
        }
        passAt(tCmd, item.selector, started);
      } else if (kind === "expectEnabled" || kind === "expectDisabled") {
        var wantDis = kind === "expectDisabled";
        var eCmd = wantDis ? "expect.toBeDisabled" : "expect.toBeEnabled";
        var eRes = await waitForMatch(item.selector, {
          kind: "enabled",
          negate: wantDis,
          timeoutMs: t
        });
        if (!eRes || !eRes.matched) {
          return failAt(i, eCmd, item.selector, started, wantDis ? "element remained enabled" : "element remained disabled");
        }
        passAt(eCmd, item.selector, started);
      } else if (kind === "expectValue") {
        var vRes = await waitForMatch(item.selector, {
          kind: "value",
          expected: item.value,
          timeoutMs: t
        });
        if (!vRes || !vRes.matched) {
          var actualV = vRes && vRes.actual !== undefined ? String(vRes.actual) : "";
          return failAt(i, "expect.toHaveValue", item.selector, started, "expected value " + JSON.stringify(item.value) + " got " + JSON.stringify(actualV));
        }
        passAt("expect.toHaveValue", item.selector, started);
      } else if (kind === "expectCount") {
        var cRes = await waitForMatch(item.selector, {
          kind: "count",
          expectedCount: item.count,
          timeoutMs: t
        });
        if (!cRes || !cRes.matched) {
          var actualC = cRes && cRes.actual !== undefined ? String(cRes.actual) : "";
          return failAt(i, "expect.toHaveCount", item.selector, started, "expected count " + String(item.count) + " got " + actualC);
        }
        passAt("expect.toHaveCount", item.selector, started);
      } else {
        return failAt(i, String(kind), undefined, started, "unsupported batch op: " + String(kind));
      }
    }
    return { ok: true, steps: steps };
  }

  window.__spanaRt = {
    query: query,
    focus: focus,
    scrollIntoView: scrollIntoView,
    tap: tap,
    waitForSelector: waitForSelector,
    waitForHidden: waitForHidden,
    waitForMatch: waitForMatch,
    fill: fill,
    checkTapGuard: checkTapGuard,
    runBatch: runBatch
  };
  return true;
})();`);

export type InjectedRuntimeMethod =
  | "query"
  | "focus"
  | "scrollIntoView"
  | "tap"
  | "waitForSelector"
  | "waitForHidden"
  | "waitForMatch"
  | "fill"
  | "runBatch";
