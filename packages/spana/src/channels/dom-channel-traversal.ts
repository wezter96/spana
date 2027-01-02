/**
 * Shared in-page helper snippet that recursively pierces open Shadow DOM
/**
 * How long a view transition's `::view-transition` animations may make no progress before an action
 * waiting on it skips the transition (headless Chrome sometimes stops producing frames mid-transition
 * and only ends it at its ~4 s fallback).
 */
export const VIEW_TRANSITION_STALL_MS = 750;

declare const __SPANA_DOM_HELPERS_MIN__: string | undefined;

export const SHARED_DOM_TRAVERSAL_HELPERS =
  typeof __SPANA_DOM_HELPERS_MIN__ === "string"
    ? __SPANA_DOM_HELPERS_MIN__
    : `
  // Spana's own waits run on real time: app.clock replaces the page's timers (see virtual-clock.ts).
  function spanaNative() {
    return (typeof window !== "undefined" && window.__spanaNative) || globalThis;
  }
  function normWs(val) {
    return String(val == null ? "" : val).replace(/[\\s\\u00a0\\u202f]+/g, " ").trim();
  }
  function compileSpec(spec, exact) {
    if (spec && typeof spec === "object" && typeof spec.__spanaRegex === "string") {
      try {
        return { re: new RegExp(spec.__spanaRegex, spec.flags || ""), exact: Boolean(exact), invalid: false };
      } catch (e) {
        return { re: null, exact: Boolean(exact), invalid: true };
      }
    }
    var needle = normWs(spec);
    return {
      re: null,
      exact: Boolean(exact),
      needle: needle,
      lowerNeedle: exact ? needle : needle.toLowerCase(),
      invalid: false,
    };
  }
  function matchCompiledSpec(actual, compiled) {
    if (!compiled || compiled.invalid) return false;
    var raw = String(actual || "");
    var str = normWs(raw);
    if (compiled.re) {
      if (compiled.re.global || compiled.re.sticky) compiled.re.lastIndex = 0;
      if (compiled.re.test(raw)) return true;
      if (compiled.re.global || compiled.re.sticky) compiled.re.lastIndex = 0;
      return compiled.re.test(str);
    }
    if (compiled.exact) return str === compiled.needle;
    return str.toLowerCase().indexOf(compiled.lowerNeedle) !== -1;
  }
  function matchSpec(actual, spec, exact) {
    return matchCompiledSpec(actual, compileSpec(spec, exact));
  }
  function isInsideSectioningContent(el) {
    var cur = el && el.parentElement;
    var guard = 0;
    while (cur && guard++ < 32) {
      var ptag = cur.tagName ? cur.tagName.toUpperCase() : "";
      if (ptag === "ARTICLE" || ptag === "ASIDE" || ptag === "MAIN" || ptag === "NAV" || ptag === "SECTION") {
        return true;
      }
      var prole = (cur.getAttribute && cur.getAttribute("role") || "").trim().toLowerCase().split(/\\s+/)[0] || "";
      if (prole === "article" || prole === "complementary" || prole === "main" || prole === "navigation" || prole === "region") {
        return true;
      }
      var root = typeof cur.getRootNode === "function" ? cur.getRootNode() : null;
      cur = cur.parentElement || (root && root.host) || null;
    }
    return false;
  }
  function getImplicitRole(el) {
    if (!el || !el.getAttribute) return "generic";
    var explicit = (el.getAttribute("role") || "").trim().toLowerCase();
    if (explicit) return explicit.split(/\\s+/)[0] || "generic";
    var tag = el.tagName ? el.tagName.toUpperCase() : "";
    if (tag === "BUTTON") return "button";
    if (tag === "A") return el.hasAttribute("href") ? "link" : "generic";
    if (tag === "TEXTAREA") return "textbox";
    if (tag === "SELECT") return (el.hasAttribute("multiple") || Number(el.getAttribute("size") || 0) > 1) ? "listbox" : "combobox";
    if (tag === "OPTION") return "option";
    if (tag === "IMG") return el.getAttribute("alt") === "" ? "presentation" : "img";
    if (tag === "DIALOG") return "dialog";
    if (tag === "NAV") return "navigation";
    if (tag === "MAIN") return "main";
    if (tag === "HEADER") return isInsideSectioningContent(el) ? "generic" : "banner";
    if (tag === "FOOTER") return isInsideSectioningContent(el) ? "generic" : "contentinfo";
    if (tag === "ASIDE") return "complementary";
    if (tag === "UL" || tag === "OL") return "list";
    if (tag === "LI") return "listitem";
    if (tag === "TABLE") return "table";
    if (tag === "TR") return "row";
    if (tag === "TD") return "cell";
    if (tag === "TH") {
      var scope = (el.getAttribute("scope") || "").trim().toLowerCase();
      if (scope === "row" || scope === "rowgroup") return "rowheader";
      if (scope === "col" || scope === "colgroup") return "columnheader";
      var tr = el.parentElement;
      if (tr && tr.tagName && tr.tagName.toUpperCase() === "TR" && !(el.closest && el.closest("thead"))) {
        if (tr.querySelector && tr.querySelector("td")) return "rowheader";
      }
      return "columnheader";
    }
    if (tag === "ARTICLE") return "article";
    if (tag === "FORM") return "form";
    if (tag === "FIELDSET") return "group";
    if (tag === "FIGURE") return "figure";
    if (tag === "METER") return "meter";
    if (tag === "OUTPUT") return "status";
    if (tag === "P") return "paragraph";
    if (tag === "STRONG") return "strong";
    if (tag === "PROGRESS") return "progressbar";
    if (tag === "HR") return "separator";
    if (tag === "SECTION") {
      return (el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") || Boolean((el.getAttribute("title") || "").trim())) ? "region" : "generic";
    }
    if (/^H[1-6]$/.test(tag)) return "heading";
    if (tag === "INPUT") {
      var t = (el.getAttribute("type") || "text").toLowerCase();
      if (t === "button" || t === "submit" || t === "reset" || t === "image") return "button";
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      if (t === "search") return el.hasAttribute("list") ? "combobox" : "searchbox";
      if (t === "number") return "spinbutton";
      if (t === "range") return "slider";
      if (t === "hidden") return "generic";
      return el.hasAttribute("list") ? "combobox" : "textbox";
    }
    return "generic";
  }
  var BLOCK_TAGS = {
    ADDRESS: 1, ARTICLE: 1, ASIDE: 1, BLOCKQUOTE: 1, BR: 1, DD: 1, DETAILS: 1,
    DIALOG: 1, DIV: 1, DL: 1, DT: 1, FIELDSET: 1, FIGCAPTION: 1, FIGURE: 1,
    FOOTER: 1, FORM: 1, H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1, HEADER: 1,
    HGROUP: 1, HR: 1, LI: 1, MAIN: 1, NAV: 1, OL: 1, P: 1, PRE: 1, SECTION: 1,
    SUMMARY: 1, TABLE: 1, TD: 1, TH: 1, TR: 1, UL: 1,
  };
  // Name-from-content separates any child that is not laid out as plain inline
  // (Chrome/Playwright parity): flex/grid items are blockified, so sibling
  // <span>s in a flex button still read as separate words.
  var _lastTextStyleEl = null;
  var _lastTextStyle = null;
  function isSpacedNameChild(child, cTag, knownStyle) {
    var cst = knownStyle;
    if (!cst) {
      var cwin = (child.ownerDocument && child.ownerDocument.defaultView) || window;
      cst = cwin && cwin.getComputedStyle ? cwin.getComputedStyle(child) : null;
    }
    if (cst && cst.display) return cst.display !== "inline";
    return Boolean(BLOCK_TAGS[cTag]);
  }
  // The element's own document (an iframe's, not the top one), through open shadow roots.
  function isFocusedEl(el) {
    var ae = (el.ownerDocument || document).activeElement;
    while (ae && ae !== el && ae.shadowRoot && ae.shadowRoot.activeElement) ae = ae.shadowRoot.activeElement;
    return ae === el;
  }
  // Whitespace is collapsed once over the joined name (the spec's flat string), so an inline
  // child's own leading/trailing space survives: Filters<span> (1)</span> -> "Filters (1)" (2.37).
  function visibleTextOf(node, allowHiddenRoot, skipControl) {
    return normWs(rawVisibleTextOf(node, allowHiddenRoot, skipControl, false));
  }
  function rawVisibleTextOf(node, allowHiddenRoot, skipControl, needStyle) {
    if (!node) return "";
    if (node.nodeType === 3) return node.nodeValue || "";
    if (node.nodeType !== 1 && node.nodeType !== 11) return "";
    var ownStyle = null;
    if (node.nodeType === 1) {
      if (skipControl && node === skipControl) return "";
      var t = node.tagName ? node.tagName.toUpperCase() : "";
      if (t === "BR") return " ";
      if (t === "SCRIPT" || t === "STYLE" || t === "NOSCRIPT" || t === "TEMPLATE") return "";
      if (skipControl && (t === "SELECT" || t === "TEXTAREA" || t === "INPUT")) return "";
      if (t === "IMG") {
        var imgAlt = node.getAttribute && node.getAttribute("alt");
        return imgAlt ? normWs(imgAlt) : "";
      }
      if (t === "SVG") {
        var svgRole = (node.getAttribute && node.getAttribute("role") || "").trim().toLowerCase();
        var svgLabel = node.getAttribute && node.getAttribute("aria-label");
        if (svgLabel && svgLabel.trim()) return normWs(svgLabel);
        if (svgRole === "img") {
          var svgTitle = node.querySelector && node.querySelector("title");
          if (svgTitle && svgTitle.textContent) return normWs(svgTitle.textContent);
        }
      }
      if (!allowHiddenRoot) {
        if (node.getAttribute && node.getAttribute("aria-hidden") === "true") return "";
        var fastVisible = false;
        if (!needStyle && typeof node.checkVisibility === "function") {
          try {
            if (node.checkVisibility({ visibilityProperty: true })) fastVisible = true;
          } catch (e) {}
        }
        if (!fastVisible) {
          var win = (node.ownerDocument && node.ownerDocument.defaultView) || window;
          if (win && win.getComputedStyle) {
            ownStyle = win.getComputedStyle(node);
            if (ownStyle && (ownStyle.display === "none" || ownStyle.visibility === "hidden" || ownStyle.visibility === "collapse")) {
              return "";
            }
          }
        }
      }
    }
    var out = [];
    if (node.shadowRoot) {
      var stxt = rawVisibleTextOf(node.shadowRoot, false, skipControl, false);
      if (stxt) out.push(stxt);
    }
    var kids = node.childNodes || [];
    for (var i = 0; i < kids.length; i++) {
      var child = kids[i];
      var k = rawVisibleTextOf(child, false, skipControl, true);
      if (!k) continue;
      var cTag = child && child.nodeType === 1 && child.tagName ? child.tagName.toUpperCase() : "";
      if (cTag) {
        var knownSt = _lastTextStyleEl === child ? _lastTextStyle : null;
        if (isSpacedNameChild(child, cTag, knownSt)) {
          out.push(" ", k, " ");
        } else {
          out.push(k);
        }
      } else {
        out.push(k);
      }
    }
    if (ownStyle) {
      _lastTextStyleEl = node;
      _lastTextStyle = ownStyle;
    }
    return out.join("");
  }
  function ensureNetworkTracker() {
    if (typeof window === "undefined" || window.__spanaNetHooked) return;
    try {
      window.__spanaNetHooked = true;
      window.__spanaInflightNet = window.__spanaInflightNet || 0;
      window.__spanaLastNetEnd = window.__spanaLastNetEnd || 0;
      if (typeof window.fetch === "function") {
        var origFetch = window.fetch;
        window.fetch = function() {
          window.__spanaInflightNet = (window.__spanaInflightNet || 0) + 1;
          var done = false;
          var finish = function() {
            if (done) return;
            done = true;
            window.__spanaInflightNet = Math.max(0, (window.__spanaInflightNet || 1) - 1);
            window.__spanaLastNetEnd = spanaNative().Date.now();
          };
          try {
            var p = origFetch.apply(this, arguments);
            if (p && typeof p.then === "function") {
              p.then(finish, finish);
            } else {
              finish();
            }
            return p;
          } catch (e) {
            finish();
            throw e;
          }
        };
      }
      if (typeof XMLHttpRequest !== "undefined" && XMLHttpRequest.prototype && typeof XMLHttpRequest.prototype.send === "function") {
        var origSend = XMLHttpRequest.prototype.send;
        XMLHttpRequest.prototype.send = function() {
          window.__spanaInflightNet = (window.__spanaInflightNet || 0) + 1;
          var done = false;
          var finish = function() {
            if (done) return;
            done = true;
            window.__spanaInflightNet = Math.max(0, (window.__spanaInflightNet || 1) - 1);
            window.__spanaLastNetEnd = spanaNative().Date.now();
          };
          try {
            this.addEventListener("loadend", finish, { once: true });
            return origSend.apply(this, arguments);
          } catch (e) {
            finish();
            throw e;
          }
        };
      }
    } catch (e) {}
  }
  function hasInflightNetwork(quietMs) {
    if (typeof window === "undefined" || !window.__spanaNetHooked) return false;
    if ((window.__spanaInflightNet || 0) > 0) return true;
    var lastEnd = window.__spanaLastNetEnd || 0;
    if (lastEnd > 0 && spanaNative().Date.now() - lastEnd < (quietMs || 250)) return true;
    return false;
  }
  // Playwright's first visibility rule (domUtils isElementStyleVisibilityVisible): Element.checkVisibility().
  // It sees what an ancestor walk cannot: the content of a closed <details> is hidden by the UA
  // shadow tree's ::details-content slot (content-visibility: hidden), not by any ancestor's style
  // (0.30.1). A display: contents element has no box, so checkVisibility() is false for it; the
  // callers judge it by its children. Without checkVisibility (old engines), the same details rule.
  function isHiddenByCheckVisibility(el) {
    if (!el || el.nodeType !== 1) return false;
    if (typeof el.checkVisibility === "function") {
      try {
        if (el.checkVisibility()) return false;
      } catch (e) {
        return false;
      }
      var win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      var cs = win && win.getComputedStyle ? win.getComputedStyle(el) : null;
      if (cs && cs.display === "contents") return false;
      return true;
    }
    var details = el.closest ? el.closest("details,summary") : null;
    return !!(details && details !== el && details.nodeName === "DETAILS" && !details.open);
  }
  function isVisiblyHiddenInAncestorChain(el) {
    if (!el) return true;
    // Fast path: native Blink checkVisibility({ visibilityProperty: true }) checks the entire
    // ancestor box chain (display: none, content-visibility: hidden, closed <details>) AND own
    // computed visibility (hidden/collapse) in C++ with 0 getComputedStyle() calls.
    // Note: display: contents has no box so checkVisibility() returns false and falls through.
    if (el.nodeType === 1 && typeof el.checkVisibility === "function") {
      try {
        if (el.checkVisibility({ visibilityProperty: true })) return false;
      } catch (e) {}
      var fastWin = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      var fastCs = fastWin && fastWin.getComputedStyle ? fastWin.getComputedStyle(el) : null;
      if (!fastCs || fastCs.display !== "contents") return true;
    } else if (isHiddenByCheckVisibility(el)) {
      return true;
    }
    var win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
    var cur = el;
    var guard = 0;
    while (cur && guard++ < 48) {
      if (cur.nodeType === 1 && win && win.getComputedStyle) {
        var cs = win.getComputedStyle(cur);
        if (cs) {
          if (cs.display === "none") return true;
          if (cs.contentVisibility === "hidden") return true;
        }
      }
      var root = typeof cur.getRootNode === "function" ? cur.getRootNode() : null;
      cur = cur.parentElement || (root && root.host) || null;
    }
    if (el.nodeType === 1 && win && win.getComputedStyle) {
      var selfCs = win.getComputedStyle(el);
      if (selfCs && (selfCs.visibility === "hidden" || selfCs.visibility === "collapse")) return true;
    }
    return false;
  }
  // opacity: 0 on the element or an ancestor. Such an element still counts as visible
  // (Playwright's toBeVisible), but an action prefers an opaque match: a closed menu kept at
  // opacity 0 must not take the click meant for the button the user sees.
  function isTransparent(el) {
    if (el && el.nodeType === 1 && typeof el.checkVisibility === "function") {
      try {
        if (el.checkVisibility({ opacityProperty: true })) return false;
      } catch (e) {}
    }
    var win = (el && el.ownerDocument && el.ownerDocument.defaultView) || window;
    var cur = el;
    var guard = 0;
    while (cur && guard++ < 48) {
      if (cur.nodeType === 1 && win && win.getComputedStyle) {
        var cs = win.getComputedStyle(cur);
        if (cs && cs.opacity === "0") return true;
      }
      var root = typeof cur.getRootNode === "function" ? cur.getRootNode() : null;
      cur = cur.parentElement || (root && root.host) || null;
    }
    return false;
  }
  function pickActionIndex(items, elOf) {
    var last = items.length - 1;
    for (var i = last; i >= 0; i--) {
      if (!isTransparent(elOf(items[i]))) return i;
    }
    return last;
  }
  function isHiddenInAncestorChain(el) {
    if (!el) return true;
    // Attribute-only aria-hidden walk avoids getComputedStyle on every ancestor.
    var cur = el;
    var guard = 0;
    while (cur && guard++ < 48) {
      if (cur.getAttribute && cur.getAttribute("aria-hidden") === "true") return true;
      var root = typeof cur.getRootNode === "function" ? cur.getRootNode() : null;
      cur = cur.parentElement || (root && root.host) || null;
    }
    return isVisiblyHiddenInAncestorChain(el);
  }
  function isAriaHidden(el) {
    if (el && el.tagName && el.tagName.toUpperCase() === "OPTION") {
      var parentSel = el.closest ? el.closest("select") : el.parentElement;
      if (parentSel) {
        return isHiddenInAncestorChain(parentSel);
      }
    }
    if (isHiddenInAncestorChain(el)) return true;
    if (el && el.nodeType === 1) {
      // If checkVisibility() is true, el has a layout box so it cannot be display: contents.
      if (typeof el.checkVisibility === "function") {
        try {
          if (el.checkVisibility()) return false;
        } catch (e) {}
      }
      var win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      var st = win && win.getComputedStyle ? win.getComputedStyle(el) : null;
      if (st && st.display === "contents") {
        return !hasVisibleDescendant(el, 0);
      }
    }
    return false;
  }
  function hasVisibleDescendant(el, depth) {
    if (!el || depth > 8) return false;
    var kids = el.children || [];
    for (var i = 0; i < kids.length; i++) {
      var child = kids[i];
      if (!child || child.nodeType !== 1) continue;
      var cr = child.getBoundingClientRect ? child.getBoundingClientRect() : { width: 0, height: 0 };
      if (isVisible(child, cr, depth + 1)) return true;
    }
    if (el.shadowRoot && el.shadowRoot.children) {
      var skids = el.shadowRoot.children;
      for (var j = 0; j < skids.length; j++) {
        var sc = skids[j];
        if (!sc || sc.nodeType !== 1) continue;
        var sr = sc.getBoundingClientRect ? sc.getBoundingClientRect() : { width: 0, height: 0 };
        if (isVisible(sc, sr, depth + 1)) return true;
      }
    }
    return false;
  }
  function getContentsUnionRect(el, depth) {
    if (!el || depth > 8) return null;
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    var found = false;
    var visit = function(list) {
      for (var i = 0; i < list.length; i++) {
        var child = list[i];
        if (!child || child.nodeType !== 1) continue;
        var win = (child.ownerDocument && child.ownerDocument.defaultView) || window;
        var cst = win && win.getComputedStyle ? win.getComputedStyle(child) : null;
        if (cst && (cst.display === "none" || cst.visibility === "hidden" || cst.visibility === "collapse")) continue;
        var r = cst && cst.display === "contents"
          ? getContentsUnionRect(child, depth + 1)
          : (child.getBoundingClientRect ? child.getBoundingClientRect() : null);
        if (r && r.width > 0 && r.height > 0) {
          found = true;
          if (r.x < minX) minX = r.x;
          if (r.y < minY) minY = r.y;
          if (r.x + r.width > maxX) maxX = r.x + r.width;
          if (r.y + r.height > maxY) maxY = r.y + r.height;
        }
      }
    };
    if (el.children) visit(el.children);
    if (el.shadowRoot && el.shadowRoot.children) visit(el.shadowRoot.children);
    if (!found) return null;
    return { x: minX, y: minY, left: minX, top: minY, width: maxX - minX, height: maxY - minY, right: maxX, bottom: maxY };
  }
  function headingLevelOf(el) {
    if (!el) return null;
    var explicit = el.getAttribute && el.getAttribute("aria-level");
    if (explicit) {
      var parsed = parseInt(explicit, 10);
      if (!isNaN(parsed)) return parsed;
    }
    var tag = el.tagName ? el.tagName.toUpperCase() : "";
    var m = /^H([1-6])$/.exec(tag);
    return m ? parseInt(m[1], 10) : null;
  }
  // Names from the element's own markup: value, placeholder, alt, legend, caption, figcaption.
  function nativeMarkupName(el, tag, doc) {
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
      // Fallback for DOMs without HTMLElement.labels.
      if (!el.labels && el.id && doc.querySelector) {
        try {
          var escId = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(el.id) : el.id;
          var forLbl = doc.querySelector('label[for="' + escId + '"]');
          if (forLbl) {
            var ft = visibleTextOf(forLbl, false, el);
            if (ft) return ft;
          }
        } catch (e) {}
      }
      if (!el.labels && el.closest) {
        var wrapLbl = el.closest("label");
        if (wrapLbl) {
          var wt = visibleTextOf(wrapLbl, false, el);
          if (wt) return wt;
        }
      }
      var itype = tag === "INPUT" ? (el.getAttribute("type") || "text").toLowerCase() : "";
      if ((itype === "button" || itype === "submit" || itype === "reset") && el.value) {
        return String(el.value).trim();
      }
      var ph = el.getAttribute && el.getAttribute("placeholder");
      if (ph && ph.trim()) return ph.trim();
    }
    if (tag === "IMG") {
      var alt = el.getAttribute && el.getAttribute("alt");
      if (alt && alt.trim()) return alt.trim();
    }
    if (tag === "FIELDSET") {
      var fkids = el.children || [];
      for (var fi = 0; fi < fkids.length; fi++) {
        var fk = fkids[fi];
        if (fk && fk.tagName && fk.tagName.toUpperCase() === "LEGEND") {
          var ltxt = visibleTextOf(fk, false, null);
          if (ltxt) return ltxt;
          break;
        }
      }
    }
    if (tag === "TABLE") {
      var tkids = el.children || [];
      for (var ti = 0; ti < tkids.length; ti++) {
        var tk = tkids[ti];
        if (tk && tk.tagName && tk.tagName.toUpperCase() === "CAPTION") {
          var ctxt = visibleTextOf(tk, false, null);
          if (ctxt) return ctxt;
          break;
        }
      }
    }
    if (tag === "FIGURE") {
      var fgkids = el.children || [];
      for (var fgi = 0; fgi < fgkids.length; fgi++) {
        var fgk = fgkids[fgi];
        if (fgk && fgk.tagName && fgk.tagName.toUpperCase() === "FIGCAPTION") {
          var fgtxt = visibleTextOf(fgk, false, null);
          if (fgtxt) return fgtxt;
          break;
        }
      }
    }
    return null;
  }
  function getAccessibleName(el, unlabelled) {
    if (!el) return "";
    var doc = el.ownerDocument || document;
    var labelledBy = el.getAttribute && el.getAttribute("aria-labelledby");
    var hasLabelledByRefs = false;
    if (labelledBy) {
      var parts = [];
      var ids = labelledBy.trim().split(/\\s+/);
      for (var i = 0; i < ids.length; i++) {
        var ref = doc.getElementById ? doc.getElementById(ids[i]) : null;
        if (ref) {
          hasLabelledByRefs = true;
          var rt = visibleTextOf(ref, true, null);
          if (rt) parts.push(rt);
        }
      }
      if (parts.length > 0) return parts.join(" ").replace(/\\s+/g, " ").trim();
    }
    var ariaLabel = el.getAttribute && el.getAttribute("aria-label");
    if (ariaLabel && ariaLabel.trim()) return ariaLabel.trim();
    var tag = el.tagName ? el.tagName.toUpperCase() : "";
    // Labelable elements take their name from every associated <label> (wrapping or for=),
    // joined by spaces, unless aria-labelledby resolved to elements — Playwright's roleUtils
    // (METER and PROGRESS joined the INPUT/SELECT/TEXTAREA branch in 1.65; BUTTON and OUTPUT
    // have their own). A label on an element that only has an ARIA role names nothing.
    // An <input type=button|submit|reset> is named by its value, never a label.
    var inType = tag === "INPUT" ? (el.getAttribute("type") || "text").toLowerCase() : "";
    var namedByLabels =
      tag === "METER" || tag === "PROGRESS" || tag === "OUTPUT" || tag === "BUTTON" ||
      tag === "TEXTAREA" || tag === "SELECT" ||
      (tag === "INPUT" && !{ button: 1, submit: 1, reset: 1, hidden: 1 }[inType]);
    if (!unlabelled && !hasLabelledByRefs && namedByLabels && el.labels && el.labels.length) {
      var lparts = [];
      for (var li = 0; li < el.labels.length; li++) {
        var lt = visibleTextOf(el.labels[li], false, el);
        if (lt) lparts.push(lt);
      }
      return lparts.join(" ").replace(/\\s+/g, " ").trim();
    }
    if (/^(INPUT|TEXTAREA|SELECT|IMG|FIELDSET|TABLE|FIGURE)$/.test(tag)) {
      var markupName = nativeMarkupName(el, tag, doc);
      if (markupName !== null) return markupName;
    }
    var role = getImplicitRole(el);
    var nameFromAuthorOnly = {
      list: 1, navigation: 1, main: 1, region: 1, form: 1, dialog: 1, alertdialog: 1,
      table: 1, grid: 1, tablist: 1, tabpanel: 1, menu: 1, menubar: 1, toolbar: 1,
      tree: 1, group: 1, radiogroup: 1, feed: 1, article: 1, banner: 1, complementary: 1,
      contentinfo: 1, search: 1, combobox: 1, listbox: 1, log: 1, marquee: 1, status: 1,
      timer: 1, alert: 1, application: 1, document: 1, directory: 1, figure: 1, img: 1,
      math: 1, meter: 1, progressbar: 1, scrollbar: 1, separator: 1, slider: 1,
      spinbutton: 1, textbox: 1, searchbox: 1,
    };
    if (role && nameFromAuthorOnly[role]) {
      var authorTitle = el.getAttribute && el.getAttribute("title");
      return authorTitle ? authorTitle.trim() : "";
    }
    var txt = visibleTextOf(el, false, null);
    if (txt) return txt;
    var title = el.getAttribute && el.getAttribute("title");
    return title ? title.trim() : "";
  }
  function getAccessibleDescription(el) {
    if (!el) return "";
    var doc = el.ownerDocument || document;
    var describedBy = el.getAttribute && el.getAttribute("aria-describedby");
    if (describedBy) {
      var parts = [];
      var ids = describedBy.trim().split(/\\s+/);
      for (var i = 0; i < ids.length; i++) {
        var ref = doc.getElementById ? doc.getElementById(ids[i]) : null;
        if (ref) {
          var rt = visibleTextOf(ref, true, null);
          if (rt) parts.push(rt);
        }
      }
      if (parts.length > 0) return parts.join(" ").replace(/\\s+/g, " ").trim();
    }
    var ariaDesc = el.getAttribute && el.getAttribute("aria-description");
    if (ariaDesc && ariaDesc.trim()) return ariaDesc.trim();
    var title = el.getAttribute && el.getAttribute("title");
    if (title && title.trim()) {
      var accName = getAccessibleName(el);
      if (accName && accName !== title.trim()) return title.trim();
    }
    return "";
  }
  function getIframeTransform(frameEl) {
    var fr = frameEl.getBoundingClientRect();
    var fwin = (frameEl.ownerDocument && frameEl.ownerDocument.defaultView) || window;
    var fcs = fwin && fwin.getComputedStyle ? fwin.getComputedStyle(frameEl) : null;
    var bLeft = fcs ? (parseFloat(fcs.borderLeftWidth) || 0) : 0;
    var bTop = fcs ? (parseFloat(fcs.borderTopWidth) || 0) : 0;
    var bRight = fcs ? (parseFloat(fcs.borderRightWidth) || 0) : 0;
    var bBottom = fcs ? (parseFloat(fcs.borderBottomWidth) || 0) : 0;
    var layoutW = frameEl.offsetWidth || (frameEl.clientWidth + bLeft + bRight);
    var layoutH = frameEl.offsetHeight || (frameEl.clientHeight + bTop + bBottom);
    var sx = layoutW > 0 ? (fr.width / layoutW) : 1;
    var sy = layoutH > 0 ? (fr.height / layoutH) : 1;
    if (!isFinite(sx) || sx <= 0) sx = 1;
    if (!isFinite(sy) || sy <= 0) sy = 1;
    return { left: fr.left + bLeft * sx, top: fr.top + bTop * sy, scaleX: sx, scaleY: sy };
  }
  function ensureShadowHook() {
    if (typeof window === "undefined" || window.__spanaShadowHooked) return;
    window.__spanaShadowHooked = true;
    window.__spanaShadowGen = window.__spanaShadowGen || 0;
    try {
      if (typeof Element !== "undefined" && Element.prototype && typeof Element.prototype.attachShadow === "function") {
        var origAttachShadow = Element.prototype.attachShadow;
        Element.prototype.attachShadow = function() {
          window.__spanaShadowGen = (window.__spanaShadowGen || 0) + 1;
          return origAttachShadow.apply(this, arguments);
        };
      }
    } catch (e) {}
  }
  // Text replacements cannot add/remove a shadow host or iframe. Keep the structural
  // index warm for live counters and textContent updates, including synchronous queries
  // before MutationObserver delivery (takeRecords below).
  function hasStructuralChanges(records) {
    for (var r = 0; r < records.length; r++) {
      var record = records[r];
      for (var a = 0; a < record.addedNodes.length; a++) {
        if (record.addedNodes[a].nodeType === 1) return true;
      }
      for (var d = 0; d < record.removedNodes.length; d++) {
        if (record.removedNodes[d].nodeType === 1) return true;
      }
    }
    return false;
  }
  function getDirectChildHosts(root) {
    ensureShadowHook();
    var canCache =
      typeof window !== "undefined" &&
      typeof WeakMap === "function" &&
      typeof MutationObserver === "function" &&
      (root.nodeType === 9 || root.nodeType === 11);
    var shadowGen = typeof window !== "undefined" ? (window.__spanaShadowGen || 0) : 0;
    var cache = null;
    var entry = null;
    if (canCache) {
      cache = window.__spanaRootCache || (window.__spanaRootCache = new WeakMap());
      entry = cache.get(root);
      if (entry) {
        if (entry.obs && typeof entry.obs.takeRecords === "function" && hasStructuralChanges(entry.obs.takeRecords())) {
          entry.dirty = true;
        }
        if (!entry.dirty && entry.shadowGen === shadowGen) {
          return entry;
        }
      }
    } else if (
      root.nodeType === 1 &&
      typeof window !== "undefined" &&
      window.__spanaRootCache &&
      typeof root.getRootNode === "function"
    ) {
      // Reuse a valid enclosing index for Element scopes (e.g. within()). Filtering the
      // usually tiny host lists avoids scanning every descendant on each scoped lookup.
      // contains() stays in this light tree; collectRoots handles nested roots separately.
      var enclosing = root.getRootNode();
      if (enclosing && (enclosing.nodeType === 9 || enclosing.nodeType === 11)) {
        var encEntry = window.__spanaRootCache.get(enclosing);
        if (encEntry) {
          if (encEntry.obs && typeof encEntry.obs.takeRecords === "function" && hasStructuralChanges(encEntry.obs.takeRecords())) {
            encEntry.dirty = true;
          }
          if (!encEntry.dirty && encEntry.shadowGen === shadowGen) {
            if (encEntry.shadowHosts.length === 0 && encEntry.iframes.length === 0) return encEntry;
            return {
              shadowHosts: encEntry.shadowHosts.filter(function(host) { return host !== root && root.contains(host); }),
              iframes: encEntry.iframes.filter(function(frame) { return frame !== root && root.contains(frame); })
            };
          }
        }
      }
    }
    var shadowHosts = [];
    var iframes = [];
    var nodes = root.querySelectorAll ? root.querySelectorAll("*") : [];
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (el.shadowRoot) shadowHosts.push(el);
      if (el.tagName === "IFRAME") iframes.push(el);
    }
    if (canCache && cache) {
      if (!entry) {
        entry = { shadowHosts: shadowHosts, iframes: iframes, dirty: false, shadowGen: shadowGen, obs: null };
        try {
          var obs = new MutationObserver(function(records) {
            if (hasStructuralChanges(records)) entry.dirty = true;
          });
          obs.observe(root, { childList: true, subtree: true });
          entry.obs = obs;
          cache.set(root, entry);
        } catch (e) {}
      } else {
        entry.shadowHosts = shadowHosts;
        entry.iframes = iframes;
        entry.dirty = false;
        entry.shadowGen = shadowGen;
      }
      return entry;
    }
    return { shadowHosts: shadowHosts, iframes: iframes };
  }
  function collectRoots(root, offsetX, offsetY, scaleX, scaleY, inShadow, inIframe, out) {
    if (!root) return;
    out.push({ root: root, offsetX: offsetX, offsetY: offsetY, scaleX: scaleX, scaleY: scaleY, inShadow: inShadow, inIframe: inIframe });
    if (root.shadowRoot) {
      collectRoots(root.shadowRoot, offsetX, offsetY, scaleX, scaleY, true, inIframe, out);
    }
    var hosts = getDirectChildHosts(root);
    for (var s = 0; s < hosts.shadowHosts.length; s++) {
      var sh = hosts.shadowHosts[s];
      if (sh && sh.shadowRoot) {
        collectRoots(sh.shadowRoot, offsetX, offsetY, scaleX, scaleY, true, inIframe, out);
      }
    }
    for (var f = 0; f < hosts.iframes.length; f++) {
      var iframeEl = hosts.iframes[f];
      try {
        var frameDoc = iframeEl.contentDocument;
        if (frameDoc) {
          var ft = getIframeTransform(iframeEl);
          collectRoots(
            frameDoc,
            offsetX + ft.left * scaleX,
            offsetY + ft.top * scaleY,
            scaleX * ft.scaleX,
            scaleY * ft.scaleY,
            inShadow,
            true,
            out
          );
        }
      } catch (e) {}
    }
  }
  // textContent without what the browser never shows: a page that embeds its data in an inline
  // <script> (Next.js, JSON-LD) must not count as showing that text (Playwright's elementText).
  function shownTextContent(el) {
    var full = el.textContent || "";
    if (!full || !el.querySelector || !el.querySelector("script, style, noscript")) return full;
    return textWithoutScripts(el);
  }
  function textWithoutScripts(node) {
    var out = "";
    for (var c = node.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 3) out += c.nodeValue;
      else if (c.nodeType === 1 && !/^(?:script|style|noscript)$/i.test(c.tagName)) out += textWithoutScripts(c);
    }
    return out;
  }
  function findTextInRoot(root, needle, exact, ctx, pushHit) {
    if (!root) return;
    var isRegex = Boolean(needle && typeof needle === "object" && typeof needle.__spanaRegex === "string");
    var rawNeedleStr = isRegex ? "" : String(needle == null ? "" : needle);
    var trimmedNeedle = normWs(rawNeedleStr);
    var lowerNeedle = trimmedNeedle.toLowerCase();
    if (!isRegex && !trimmedNeedle) return;
    // Unanchored regexes can prune subtrees whose aggregate textContent doesn't match at all.
    var compiledNeedle = compileSpec(needle, exact);
    var pruneRegex = null;
    if (isRegex && needle.__spanaRegex.indexOf("^") === -1 && needle.__spanaRegex.indexOf("$") === -1) {
      try {
        pruneRegex = new RegExp(needle.__spanaRegex, (needle.flags || needle.__spanaFlags || "").replace(/g/g, ""));
      } catch (e) {
        pruneRegex = null;
      }
    }

    var skipTags = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, HEAD: 1, META: 1, LINK: 1, TITLE: 1 };

    // Button-like <input> elements store their label in .value (not ancestor .textContent),
    // so check them directly before textContent-based subtree pruning.
    if (root.querySelectorAll) {
      var btnInputs = root.querySelectorAll('input[type="button"], input[type="submit"], input[type="reset"]');
      for (var bi = 0; bi < btnInputs.length; bi++) {
        var bNode = btnInputs[bi];
        var bVal = normWs(bNode.value || "");
        if (bVal && matchCompiledSpec(bVal, compiledNeedle)) {
          pushHit(bNode, ctx);
        }
      }
    }

    function visitNode(node) {
      if (!node || node.nodeType !== 1) return false;
      var tag = node.tagName ? node.tagName.toUpperCase() : "";
      if (skipTags[tag] || tag === "INPUT") return false;

      var rawText = node.textContent;
      if (!rawText) return false;
      var normText = normWs(rawText);
      if (!normText) return false;
      if (!isRegex) {
        if (exact) {
          if (normText.indexOf(trimmedNeedle) === -1) return false;
        } else {
          if (normText.toLowerCase().indexOf(lowerNeedle) === -1) return false;
        }
      } else if (pruneRegex && !pruneRegex.test(normText)) {
        return false;
      }

      var childMatched = false;
      var kids = node.children || [];
      for (var i = 0; i < kids.length; i++) {
        if (visitNode(kids[i])) childMatched = true;
      }
      if (childMatched) return true;

      var shown = normWs(shownTextContent(node));
      if (shown && matchCompiledSpec(shown, compiledNeedle)) {
        pushHit(node, ctx);
        return true;
      }
      return false;
    }

    if (root.nodeType === 9) {
      var startEl = root.body || root.documentElement;
      if (startEl) visitNode(startEl);
      return;
    }
    if (root.nodeType === 11) {
      var fragKids = root.children || [];
      for (var fi = 0; fi < fragKids.length; fi++) visitNode(fragKids[fi]);
      return;
    }
    visitNode(root);
  }
  // Playwright's getByRole state rules (checked / selected / expanded / disabled).
  var ROLE_CHECKED = { checkbox: 1, menuitemcheckbox: 1, option: 1, radio: 1, switch: 1, menuitemradio: 1, treeitem: 1 };
  var ROLE_SELECTED = { gridcell: 1, option: 1, row: 1, tab: 1, rowheader: 1, columnheader: 1, treeitem: 1 };
  function ariaCheckedOf(el, role) {
    var tag = el.tagName ? el.tagName.toUpperCase() : "";
    if (tag === "INPUT" && (el.type === "checkbox" || el.type === "radio")) {
      if (el.indeterminate && el.type === "checkbox") return "mixed";
      return Boolean(el.checked);
    }
    if (!ROLE_CHECKED[role]) return false;
    var v = (el.getAttribute("aria-checked") || "").trim().toLowerCase();
    if (v === "true") return true;
    if (v === "mixed") return "mixed";
    return false;
  }
  function ariaSelectedOf(el, role) {
    if (el.tagName && el.tagName.toUpperCase() === "OPTION") return Boolean(el.selected);
    if (!ROLE_SELECTED[role]) return false;
    return (el.getAttribute("aria-selected") || "").trim().toLowerCase() === "true";
  }
  function ariaExpandedOf(el) {
    if (el.tagName && el.tagName.toUpperCase() === "DETAILS") return Boolean(el.open);
    var v = (el.getAttribute("aria-expanded") || "").trim().toLowerCase();
    if (v === "true") return true;
    if (v === "false") return false;
    return undefined;
  }
  function roleStatesMatch(el, role, sel) {
    if (!sel) return true;
    if (typeof sel.checked === "boolean" && ariaCheckedOf(el, role) !== sel.checked) return false;
    if (typeof sel.selected === "boolean" && ariaSelectedOf(el, role) !== sel.selected) return false;
    if (typeof sel.expanded === "boolean" && ariaExpandedOf(el) !== sel.expanded) return false;
    if (typeof sel.disabled === "boolean" && !isElementEnabled(el) !== sel.disabled) return false;
    return true;
  }
  var ROLE_CSS_PREFILTER = {
    button: 'button, input[type="button"], input[type="submit"], input[type="reset"], input[type="image"], summary, [role]',
    link: 'a[href], area[href], [role]',
    textbox: 'input, textarea, [contenteditable], [role]',
    searchbox: 'input[type="search"], [role]',
    checkbox: 'input[type="checkbox"], [role]',
    radio: 'input[type="radio"], [role]',
    combobox: 'select, input[list], [role]',
    listbox: 'select, [role]',
    option: 'option, [role]',
    heading: 'h1, h2, h3, h4, h5, h6, [role]',
    img: 'img, [role]',
    listitem: 'li, [role]',
    list: 'ul, ol, menu, [role]',
    navigation: 'nav, [role]',
    main: 'main, [role]',
    dialog: 'dialog, [role]',
    alertdialog: 'dialog, [role]',
    table: 'table, [role]',
    row: 'tr, [role]',
    cell: 'td, [role]',
    columnheader: 'th, [role]',
    rowheader: 'th, [role]',
    tab: '[role]',
    tabpanel: '[role]',
    tablist: '[role]',
    menu: 'menu, [role]',
    menuitem: '[role]',
    menuitemcheckbox: '[role]',
    menuitemradio: '[role]',
    switch: '[role]',
    progressbar: 'progress, [role]',
    meter: 'meter, [role]',
    status: 'output, [role]',
    slider: 'input[type="range"], [role]',
    spinbutton: 'input[type="number"], [role]',
    form: 'form, [role]',
    article: 'article, [role]',
    region: 'section, [role]',
    banner: 'header, [role]',
    contentinfo: 'footer, [role]',
    complementary: 'aside, [role]',
    separator: 'hr, [role]',
  };
  // True when an element with nothing but text in it cannot have a name that matches: its name is
  // that text, or empty. Saves the style and visibility work for every other row of a long list.
  // The caller has checked that no <label> names it.
  function plainNameMisses(el, compiledName) {
    if ((el.children && el.children.length > 0) || el.shadowRoot || !/^(?:button|a|h[1-6]|li|td|th|div|span|summary)$/i.test(el.tagName)) return false;
    if (el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") || el.hasAttribute("title")) return false;
    return !matchCompiledSpec("", compiledName) && !matchCompiledSpec(normWs(el.textContent || ""), compiledName);
  }
  // Calls look() after the page changed. A cheap look runs at once; a costly one first leaves the
  // page twice the time it took, so our own scans cannot starve an app that keeps rendering. The
  // last change is never dropped: it waits for the look that is already planned.
  function pacedLook(look) {
    var planned = false;
    var cost = 0;
    var ended = 0;
    function run() {
      planned = false;
      var began = spanaNative().performance.now();
      try { look(); } finally {
        ended = spanaNative().performance.now();
        cost = ended - began;
      }
    }
    return function() {
      if (planned) return;
      planned = true;
      var pause = cost < 1 ? 0 : ended + 2 * cost - spanaNative().performance.now();
      if (pause > 0) spanaNative().setTimeout(run, pause);
      else Promise.resolve().then(run);
    };
  }
  // The first el.labels of every control walks the whole document (2,000 buttons: 70 ms), so read
  // the labels once from their own side.
  function controlsWithLabel(root) {
    var tree = root.getRootNode ? root.getRootNode() : root;
    var labels = tree.querySelectorAll ? tree.querySelectorAll("label") : [];
    var controls = new Set();
    for (var i = 0; i < labels.length; i++) if (labels[i].control) controls.add(labels[i].control);
    return controls;
  }
  function findRoleInRoot(root, roleLower, nameSpec, exact, ctx, pushHit, includeHidden, level, pressed, stateSel) {
    if (!root || !root.querySelectorAll) return;
    var preSelector = ROLE_CSS_PREFILTER[roleLower] || "*";
    var candidates = root.querySelectorAll(preSelector);
    var compiledName = (nameSpec !== undefined && nameSpec !== null) ? compileSpec(nameSpec, Boolean(exact)) : null;
    var targetLevel = (level !== undefined && level !== null) ? Number(level) : null;
    var labelledControls = compiledName !== null && candidates.length > 0 ? controlsWithLabel(root) : null;
    for (var i = 0; i < candidates.length; i++) {
      var el = candidates[i];
      if (getImplicitRole(el) !== roleLower) continue;
      var unlabelled = labelledControls !== null && !labelledControls.has(el);
      if (unlabelled && plainNameMisses(el, compiledName)) continue;
      if (!includeHidden && isAriaHidden(el)) continue;
      if (targetLevel !== null && headingLevelOf(el) !== targetLevel) continue;
      if (pressed !== undefined && pressed !== null) {
        var ap = (el.getAttribute && el.getAttribute("aria-pressed") || "").trim().toLowerCase();
        if (pressed ? ap !== "true" : ap !== "false") continue;
      }
      if (stateSel && !roleStatesMatch(el, roleLower, stateSel)) continue;
      if (compiledName !== null) {
        var accName = getAccessibleName(el, unlabelled);
        if (!matchCompiledSpec(accName, compiledName)) continue;
      }
      pushHit(el, ctx);
    }
  }
  function isHitVisible(h) {
    if (!h) return false;
    if (h.wasmNode) {
      return h.wasmNode.visible !== false && h.wasmRect && h.wasmRect.width > 0 && h.wasmRect.height > 0;
    }
    if (!h.el || !h.el.getBoundingClientRect) return false;
    return isVisible(h.el, h.el.getBoundingClientRect());
  }
  // Only a button-like <input> shows its value as its text; an <option>'s or a field's value is data.
  function buttonInputValue(el) {
    if (!el || !el.tagName || el.tagName.toUpperCase() !== "INPUT") return "";
    var bt = (el.getAttribute("type") || "").toLowerCase();
    return bt === "button" || bt === "submit" || bt === "reset" ? el.value || "" : "";
  }
  function applyModifiersAndSlice(hits, sel, preferVisible) {
    if (!sel || typeof sel !== "object" || "point" in sel) return hits;
    var filtered = hits;
    if (sel.hasText !== undefined) {
      var compiledHasText = compileSpec(sel.hasText, false);
      filtered = filtered.filter(function(h) {
        var normTc = normWs(shownTextContent(h.el));
        if (matchCompiledSpec(normTc, compiledHasText)) return true;
        var innerT = normWs(h.el.innerText || "");
        if (matchCompiledSpec(innerT, compiledHasText)) return true;
        var fallbackTxt = normWs(buttonInputValue(h.el) || getAccessibleName(h.el) || "");
        return matchCompiledSpec(fallbackTxt, compiledHasText);
      });
    }
    if (sel.hasNotText !== undefined) {
      var compiledHasNotText = compileSpec(sel.hasNotText, false);
      filtered = filtered.filter(function(h) {
        var normTc = normWs(shownTextContent(h.el));
        if (matchCompiledSpec(normTc, compiledHasNotText)) return false;
        var innerT = normWs(h.el.innerText || "");
        if (matchCompiledSpec(innerT, compiledHasNotText)) return false;
        var fallbackTxt = normWs(buttonInputValue(h.el) || getAccessibleName(h.el) || "");
        return !matchCompiledSpec(fallbackTxt, compiledHasNotText);
      });
    }
    if (sel.has !== undefined) {
      filtered = filtered.filter(function(h) {
        return findInScope(sel.has, h.el, h.offsetX, h.offsetY, h.scaleX, h.scaleY, h.inShadow, h.inIframe, preferVisible).length > 0;
      });
    }
    if (sel.hasNot !== undefined) {
      filtered = filtered.filter(function(h) {
        return findInScope(sel.hasNot, h.el, h.offsetX, h.offsetY, h.scaleX, h.scaleY, h.inShadow, h.inIframe, preferVisible).length === 0;
      });
    }
    var wantsSlice = Boolean(sel.first || sel.last || typeof sel.nth === "number");
    if (wantsSlice && !sel.includeHidden && preferVisible) {
      var visibleFiltered = filtered.filter(isHitVisible);
      if (preferVisible === "strict" || visibleFiltered.length > 0) {
        filtered = visibleFiltered;
      }
    }
    if (sel.first) return filtered.length > 0 ? [filtered[0]] : [];
    if (sel.last) return filtered.length > 0 ? [filtered[filtered.length - 1]] : [];
    if (typeof sel.nth === "number") {
      var idx = sel.nth < 0 ? filtered.length + sel.nth : sel.nth;
      return idx >= 0 && idx < filtered.length ? [filtered[idx]] : [];
    }
    return filtered;
  }
  function queryCssSafe(root, cssStr) {
    try {
      return root.querySelectorAll(cssStr);
    } catch (e) {
      var hint = "";
      if (/:has-text\\(/.test(cssStr)) hint = " (Playwright :has-text() is not valid CSS; use { ..., hasText: ... } instead)";
      else if (cssStr.indexOf(">>") !== -1) hint = " (Playwright >> chaining is not valid CSS; use within(parent, child) instead)";
      else if (/\\bnth=/.test(cssStr)) hint = " (Playwright nth= is not valid CSS; use { ..., nth: index } instead)";
      throw new Error('Invalid CSS selector "' + cssStr + '": ' + (e && e.message ? e.message : String(e)) + hint);
    }
  }
  function findByLabelInRoot(root, spec, exact, ctx, push) {
    if (!root || !root.querySelectorAll) return;
    var compiledSpec = compileSpec(spec, exact);
    var seen = new Set();
    var addCtrl = function(c) {
      if (!c || seen.has(c)) return;
      if (c.tagName === "INPUT" && (c.getAttribute("type") || "").toLowerCase() === "hidden") return;
      seen.add(c);
      push(c, ctx);
    };
    // 1. Explicit <label> elements (associated via .control, [for], or nested labelable control)
    var labels = root.querySelectorAll("label");
    for (var lb = 0; lb < labels.length; lb++) {
      var lblEl = labels[lb];
      var ctrlFromLbl = lblEl.control || null;
      if (!ctrlFromLbl && lblEl.getAttribute) {
        var forAttr = lblEl.getAttribute("for");
        if (forAttr) {
          var lblRoot = typeof lblEl.getRootNode === "function" ? lblEl.getRootNode() : null;
          if (lblRoot && typeof lblRoot.getElementById === "function") {
            ctrlFromLbl = lblRoot.getElementById(forAttr);
          }
          if (!ctrlFromLbl) {
            var lblDoc = lblEl.ownerDocument || document;
            ctrlFromLbl = lblDoc.getElementById ? lblDoc.getElementById(forAttr) : null;
          }
          if (!ctrlFromLbl && root.querySelector) {
            try {
              var escFor = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(forAttr) : forAttr;
              ctrlFromLbl = root.querySelector('[id="' + escFor + '"]');
            } catch (e) {}
          }
        }
      }
      if (!ctrlFromLbl && lblEl.querySelector) {
        ctrlFromLbl = lblEl.querySelector("input:not([type=hidden]), textarea, select, meter, output, progress");
      }
      if (!ctrlFromLbl) continue;
      var rawLblText = visibleTextOf(lblEl, false, ctrlFromLbl) || normWs(lblEl.textContent || "");
      var fullLblText = !lblEl.contains(ctrlFromLbl) ? normWs(lblEl.textContent || "") : "";
      if (
        (rawLblText && matchCompiledSpec(rawLblText, compiledSpec)) ||
        (fullLblText && matchCompiledSpec(fullLblText, compiledSpec))
      ) {
        addCtrl(ctrlFromLbl);
      }
    }
    // 2. Labelable form controls & ARIA form widgets (never match <button> by its inner text)
    var labelableRoles = {
      textbox: 1, searchbox: 1, combobox: 1, listbox: 1, spinbutton: 1,
      slider: 1, checkbox: 1, radio: 1, switch: 1,
    };
    var controls = root.querySelectorAll("input, textarea, select, meter, output, progress, audio, video, [contenteditable], [aria-label], [aria-labelledby]");
    for (var li = 0; li < controls.length; li++) {
      var ctrl = controls[li];
      if (seen.has(ctrl)) continue;
      if (ctrl.tagName === "INPUT" && (ctrl.getAttribute("type") || "").toLowerCase() === "hidden") continue;
      var tag = ctrl.tagName ? ctrl.tagName.toUpperCase() : "";
      var isFormControl =
        tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" ||
        tag === "METER" || tag === "OUTPUT" || tag === "PROGRESS" ||
        tag === "AUDIO" || tag === "VIDEO" ||
        (ctrl.hasAttribute && ctrl.hasAttribute("contenteditable"));
      var role = getImplicitRole(ctrl);
      if (!isFormControl && !labelableRoles[role]) continue;
      var labelText = getAccessibleName(ctrl);
      if (!labelText && ctrl.labels && ctrl.labels.length > 0) {
        var parts = [];
        for (var lj = 0; lj < ctrl.labels.length; lj++) {
          parts.push((ctrl.labels[lj].textContent || "").trim());
        }
        labelText = parts.join(" ").trim();
      }
      if (labelText && matchCompiledSpec(labelText, compiledSpec)) {
        addCtrl(ctrl);
      }
    }
  }
  function findByAttrSpecInRoot(root, attrName, spec, exact, ctx, push) {
    if (!root || !root.querySelectorAll) return;
    var compiledSpec = compileSpec(spec, exact);
    var nodes = root.querySelectorAll("[" + attrName + "]");
    for (var ni = 0; ni < nodes.length; ni++) {
      var val = nodes[ni].getAttribute(attrName);
      if (val !== null && matchCompiledSpec(val, compiledSpec)) {
        push(nodes[ni], ctx);
      }
    }
  }
  function cssEscape(v) {
    return typeof CSS !== "undefined" && CSS.escape ? CSS.escape(v) : String(v).replace(/\\\\/g, "\\\\\\\\").replace(/"/g, '\\\\"');
  }
  function hitCollector(hits) {
    var seen = typeof Set !== "undefined" ? new Set() : null;
    return function(el, ctx) {
      if (seen) {
        if (seen.has(el)) return;
        seen.add(el);
      }
      hits.push({
        el: el,
        offsetX: ctx.offsetX,
        offsetY: ctx.offsetY,
        scaleX: ctx.scaleX != null ? ctx.scaleX : 1,
        scaleY: ctx.scaleY != null ? ctx.scaleY : 1,
        inShadow: ctx.inShadow,
        inIframe: ctx.inIframe
      });
    };
  }
  function isComposedSelector(sel) {
    return typeof sel === "object" && sel !== null && ("point" in sel || Boolean(sel.frame) || Boolean(sel.within) ||
      Array.isArray(sel.anyOf) || (Array.isArray(sel.allOf) && sel.allOf.length > 0));
  }
  function findComposed(sel, scopeRoot, baseOffsetX, baseOffsetY, baseScaleX, baseScaleY, baseInShadow, baseInIframe, preferVisible) {
    var hits = [];
    var push = hitCollector(hits);
    if ("point" in sel) {
      var atPt = document.elementFromPoint(sel.point.x, sel.point.y);
      if (atPt) push(atPt, { offsetX: 0, offsetY: 0, scaleX: 1, scaleY: 1, inShadow: false, inIframe: false });
      return hits;
    }
    // Frame scoping: find matching <iframe> first, then search inside its contentDocument
    if (sel.frame) {
      var frameHits = findInScope(sel.frame, scopeRoot, baseOffsetX, baseOffsetY, baseScaleX, baseScaleY, baseInShadow, baseInIframe, preferVisible);
      var innerSel = Object.assign({}, sel);
      delete innerSel.frame;
      for (var fi = 0; fi < frameHits.length; fi++) {
        var fEl = frameHits[fi].el;
        if (fEl && fEl.tagName === "IFRAME") {
          try {
            var fDoc = fEl.contentDocument;
            if (fDoc) {
              var fTr = getIframeTransform(fEl);
              var pSx = frameHits[fi].scaleX != null ? frameHits[fi].scaleX : 1;
              var pSy = frameHits[fi].scaleY != null ? frameHits[fi].scaleY : 1;
              var sub = findInScope(
                innerSel,
                fDoc,
                frameHits[fi].offsetX + fTr.left * pSx,
                frameHits[fi].offsetY + fTr.top * pSy,
                pSx * fTr.scaleX,
                pSy * fTr.scaleY,
                frameHits[fi].inShadow,
                true,
                preferVisible
              );
              for (var si = 0; si < sub.length; si++) push(sub[si].el, sub[si]);
            }
          } catch (e) {}
        }
      }
      return hits;
    }
    // Parent scoping: resolve 'within' first, then search inside each matched container
    if (sel.within) {
      var parentHits = findInScope(sel.within, scopeRoot, baseOffsetX, baseOffsetY, baseScaleX, baseScaleY, baseInShadow, baseInIframe, preferVisible);
      var childSel = Object.assign({}, sel);
      delete childSel.within;
      delete childSel.hasText;
      delete childSel.hasNotText;
      delete childSel.has;
      delete childSel.hasNot;
      delete childSel.first;
      delete childSel.last;
      delete childSel.nth;
      var combined = [];
      var cSeen = typeof Set !== "undefined" ? new Set() : null;
      for (var pi = 0; pi < parentHits.length; pi++) {
        var ph = parentHits[pi];
        var subHits = findInScope(childSel, ph.el, ph.offsetX, ph.offsetY, ph.scaleX, ph.scaleY, ph.inShadow, ph.inIframe, preferVisible);
        for (var ci = 0; ci < subHits.length; ci++) {
          if (cSeen && cSeen.has(subHits[ci].el)) continue;
          if (cSeen) cSeen.add(subHits[ci].el);
          combined.push(subHits[ci]);
        }
      }
      return applyModifiersAndSlice(combined, sel, preferVisible);
    }
    // Logical OR composition (anyOf): union deduplicated hits across branches
    if (Array.isArray(sel.anyOf)) {
      for (var bi = 0; bi < sel.anyOf.length; bi++) {
        var branchHits = findInScope(sel.anyOf[bi], scopeRoot, baseOffsetX, baseOffsetY, baseScaleX, baseScaleY, baseInShadow, baseInIframe, preferVisible);
        for (var bh = 0; bh < branchHits.length; bh++) {
          push(branchHits[bh].el, branchHits[bh]);
        }
      }
      return applyModifiersAndSlice(hits, sel, preferVisible);
    }
    // Logical AND composition (allOf): intersection of matched elements across branches
    if (Array.isArray(sel.allOf) && sel.allOf.length > 0) {
      var firstBranch = findInScope(sel.allOf[0], scopeRoot, baseOffsetX, baseOffsetY, baseScaleX, baseScaleY, baseInShadow, baseInIframe, preferVisible);
      var currentHits = firstBranch;
      for (var ai = 1; ai < sel.allOf.length && currentHits.length > 0; ai++) {
        var nextBranch = findInScope(sel.allOf[ai], scopeRoot, baseOffsetX, baseOffsetY, baseScaleX, baseScaleY, baseInShadow, baseInIframe, preferVisible);
        var nextEls = typeof Set !== "undefined" ? new Set(nextBranch.map(function(h) { return h.el; })) : null;
        currentHits = currentHits.filter(function(h) {
          if (nextEls) return nextEls.has(h.el);
          return nextBranch.some(function(nh) { return nh.el === h.el; });
        });
      }
      for (var ahi = 0; ahi < currentHits.length; ahi++) push(currentHits[ahi].el, currentHits[ahi]);
      return applyModifiersAndSlice(hits, sel, preferVisible);
    }
    return hits;
  }
  // One DOM root, one lookup kind.
  function searchRoot(sel, root, ctx, push) {
    if (typeof sel === "string") {
      findTextInRoot(root, sel, false, ctx, push);
      return;
    }
    if (typeof sel !== "object" || sel === null) return;
    var exact = Boolean(sel.exact);
    var css = null;
    if ("testID" in sel) {
      var tid = cssEscape(sel.testID);
      css = '[data-testid="' + tid + '"], [testID="' + tid + '"]';
    } else if ("css" in sel) {
      css = sel.css;
    } else if ("accessibilityLabel" in sel) {
      css = '[aria-label="' + cssEscape(sel.accessibilityLabel) + '"]';
    }
    else if ("label" in sel) findByLabelInRoot(root, sel.label, exact, ctx, push);
    else if ("placeholder" in sel) findByAttrSpecInRoot(root, "placeholder", sel.placeholder, exact, ctx, push);
    else if ("altText" in sel) findByAttrSpecInRoot(root, "alt", sel.altText, exact, ctx, push);
    else if ("title" in sel) findByAttrSpecInRoot(root, "title", sel.title, exact, ctx, push);
    else if ("role" in sel) findRoleInRoot(root, String(sel.role).toLowerCase(), sel.name, sel.exact, ctx, push, sel.includeHidden, sel.level, sel.pressed, sel);
    else if ("text" in sel) findTextInRoot(root, sel.text, exact, ctx, push);
    if (css === null) return;
    var found = queryCssSafe(root, css);
    for (var i = 0; i < found.length; i++) push(found[i], ctx);
  }
  function hasSelectorModifiers(sel) {
    return typeof sel === "object" && sel !== null && (sel.hasText !== undefined || sel.hasNotText !== undefined || sel.has !== undefined || sel.hasNot !== undefined || sel.first || sel.last || typeof sel.nth === "number");
  }
  function findInScope(sel, scopeRoot, baseOffsetX, baseOffsetY, baseScaleX, baseScaleY, baseInShadow, baseInIframe, preferVisible) {
    if (isComposedSelector(sel)) return findComposed(sel, scopeRoot, baseOffsetX, baseOffsetY, baseScaleX, baseScaleY, baseInShadow, baseInIframe, preferVisible);
    var hits = [];
    var push = hitCollector(hits);
    // O(1)-ish Light-DOM fast path: avoids scanning thousands of nodes with querySelectorAll("*")
    // unless Shadow DOM / iframe piercing is needed or no Light-DOM match exists.
    var searchedMain = false;
    if (scopeRoot && scopeRoot.querySelectorAll && !hasSelectorModifiers(sel)) {
      searchedMain = true;
      searchRoot(sel, scopeRoot, { offsetX: baseOffsetX, offsetY: baseOffsetY, scaleX: baseScaleX, scaleY: baseScaleY, inShadow: baseInShadow, inIframe: baseInIframe }, push);
      if (hits.length > 0) return hits;
    }
    var roots = [];
    collectRoots(scopeRoot, baseOffsetX, baseOffsetY, baseScaleX, baseScaleY, baseInShadow, baseInIframe, roots);
    for (var r = searchedMain ? 1 : 0; r < roots.length; r++) {
      if (roots[r].root && roots[r].root.querySelectorAll) searchRoot(sel, roots[r].root, roots[r], push);
    }
    return applyModifiersAndSlice(hits, sel, preferVisible);
  }
  function findWasmSemanticHits(sel) {
    if (typeof window === "undefined" || !window.__SPANA_WASM_TREE__) return [];
    var provider = window.__SPANA_WASM_TREE__;
    var nodes;
    try { nodes = typeof provider === "function" ? provider() : provider; } catch (e) { return []; }
    if (!Array.isArray(nodes) || nodes.length === 0) return [];
    var matched = [];
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (!n || typeof n !== "object" || !n.bounds) continue;
      var nid = n.testID || n.id || "";
      var ntext = String(n.text != null ? n.text : (n.label != null ? n.label : ""));
      var nlabel = String(n.label != null ? n.label : "");
      var nrole = String(n.role || "");
      var ok = false;
      if (typeof sel === "string") {
        ok = nid === sel || ntext === sel;
      } else if (sel && typeof sel === "object") {
        if (sel.testID !== undefined) {
          ok = nid === sel.testID;
        } else if (sel.text !== undefined) {
          ok = sel.exact ? ntext.trim() === String(sel.text).trim() : ntext.indexOf(String(sel.text)) !== -1;
        } else if (sel.accessibilityLabel !== undefined) {
          ok = nlabel === sel.accessibilityLabel || ntext === sel.accessibilityLabel;
        } else if (sel.role !== undefined) {
          var rOk = nrole.toLowerCase() === String(sel.role).toLowerCase();
          var nameOk = true;
          if (sel.name !== undefined) {
            if (typeof sel.name === "object" && sel.name && sel.name.__regex) {
              var re = new RegExp(sel.name.source, sel.name.flags || "");
              nameOk = re.test(ntext) || re.test(nlabel);
            } else {
              var exp = String(sel.name);
              nameOk = sel.exact
                ? (ntext.trim() === exp.trim() || nlabel.trim() === exp.trim())
                : (ntext.toLowerCase().indexOf(exp.toLowerCase()) !== -1 || nlabel.toLowerCase().indexOf(exp.toLowerCase()) !== -1);
            }
          }
          ok = rOk && nameOk;
        }
      }
      if (!ok) continue;
      var ox = 0;
      var oy = 0;
      var hostEl = null;
      if (n.canvasSelector && typeof document !== "undefined" && document.querySelector) {
        try {
          hostEl = document.querySelector(n.canvasSelector);
          if (hostEl && typeof hostEl.getBoundingClientRect === "function") {
            var cr = hostEl.getBoundingClientRect();
            ox = cr.left || 0;
            oy = cr.top || 0;
          }
        } catch (e) {}
      }
      var bx = (n.bounds.x || 0) + ox;
      var by = (n.bounds.y || 0) + oy;
      var bw = n.bounds.width || 0;
      var bh = n.bounds.height || 0;
      var vRect = { left: bx, top: by, x: bx, y: by, width: bw, height: bh, right: bx + bw, bottom: by + bh };
      var virtualEl = {
        isConnected: true,
        tagName: "WASM-NODE",
        innerText: ntext,
        textContent: ntext,
        value: n.value,
        __spanaHostCanvas: hostEl,
        getBoundingClientRect: function() { return vRect; },
        getAttribute: function(k) {
          if (k === "data-testid" || k === "testID") return nid || null;
          if (k === "role") return nrole || null;
          if (k === "aria-label") return nlabel || null;
          return (n.attributes && n.attributes[k]) || null;
        },
        hasAttribute: function(k) { return this.getAttribute(k) !== null; }
      };
      matched.push({ el: virtualEl, offsetX: 0, offsetY: 0, inShadow: false, inIframe: false, wasmNode: n, wasmRect: vRect });
    }
    return matched;
  }
  function findAcrossRoots(sel, preferVisible) {
    var pv = preferVisible === undefined ? "prefer" : preferVisible;
    var domHits = findInScope(sel, document, 0, 0, 1, 1, false, false, pv);
    if (typeof window === "undefined" || !window.__SPANA_WASM_TREE__) return domHits;
    var wasmHits = findWasmSemanticHits(sel);
    if (wasmHits.length === 0) return domHits;
    return domHits.length === 0 ? wasmHits : domHits.concat(wasmHits);
  }
  function isClickable(el) {
    var tag = el.tagName;
    if (tag === "BUTTON" || tag === "A" || tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return true;
    var role = el.getAttribute && el.getAttribute("role");
    if (role === "button" || role === "link" || role === "tab" || role === "checkbox" || role === "switch") return true;
    if (typeof el.onclick === "function") return true;
    var win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
    var cursor = win.getComputedStyle(el).cursor;
    return cursor === "pointer";
  }
  function isAppReady() {
    var sig = typeof window !== "undefined" ? window.__SPANA_APP_READY__ : undefined;
    if (typeof sig === "function") {
      try { return Boolean(sig()); } catch (e) { return false; }
    }
    if (typeof sig === "boolean") return sig;
    return true;
  }
  function deepElementFromPoint(rootDoc, x, y) {
    if (!rootDoc || typeof rootDoc.elementFromPoint !== "function") return null;
    var el = rootDoc.elementFromPoint(x, y);
    var guard = 0;
    while (el && guard++ < 16) {
      if (el.shadowRoot && typeof el.shadowRoot.elementFromPoint === "function") {
        var inner = el.shadowRoot.elementFromPoint(x, y);
        if (inner && inner !== el) { el = inner; continue; }
      }
      if (el.tagName === "IFRAME") {
        try {
          var fdoc = el.contentDocument;
          if (fdoc && typeof fdoc.elementFromPoint === "function") {
            var ft = getIframeTransform(el);
            var fx = (x - ft.left) / ft.scaleX;
            var fy = (y - ft.top) / ft.scaleY;
            var fEl = fdoc.elementFromPoint(fx, fy);
            if (fEl && fEl !== el) { el = fEl; x = fx; y = fy; continue; }
          }
        } catch (e) {}
      }
      break;
    }
    return el;
  }
  function labelControlOf(node) {
    var cur = node;
    var guard = 0;
    while (cur && guard++ < 8) {
      if (cur.tagName === "LABEL") return cur.control || null;
      cur = cur.parentElement;
    }
    return null;
  }
  function isSameOrDescendant(target, candidate) {
    if (!target || !candidate) return false;
    if (target === candidate) return true;
    try {
      if (typeof target.contains === "function" && target.contains(candidate)) return true;
    } catch (e) {}
    if (labelControlOf(candidate) === target) return true;
    var cur = candidate;
    var guard = 0;
    while (cur && guard++ < 24) {
      if (cur === target) return true;
      var root = typeof cur.getRootNode === "function" ? cur.getRootNode() : null;
      if (root && root.host) {
        cur = root.host;
      } else {
        cur = cur.parentElement;
      }
    }
    return false;
  }
  function describeEl(el) {
    if (!el) return "(unknown)";
    var tag = el.tagName ? el.tagName.toLowerCase() : "element";
    var idPart = el.id ? "#" + el.id : "";
    var cls = typeof el.className === "string" ? el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 3).join(".") : "";
    var clsPart = cls ? "." + cls : "";
    var txt = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
    if (txt.length > 40) txt = txt.slice(0, 37) + "...";
    return "<" + tag + idPart + clsPart + (txt ? ">" + txt + "</" + tag + ">" : ">");
  }
  function getHitTestBlocker(hit) {
    if (hit.wasmNode) {
      var wr = hit.wasmRect;
      var wvw = (window.visualViewport && window.visualViewport.width) || window.innerWidth || 0;
      var wvh = (window.visualViewport && window.visualViewport.height) || window.innerHeight || 0;
      var wcx = wr.left + wr.width / 2;
      var wcy = wr.top + wr.height / 2;
      if (wvw > 0 && wvh > 0 && (wcx < 0 || wcy < 0 || wcx > wvw || wcy > wvh)) return "outside viewport";
      if (hit.el && hit.el.__spanaHostCanvas) {
        var topW = deepElementFromPoint(document, wcx, wcy);
        if (topW && !isSameOrDescendant(hit.el.__spanaHostCanvas, topW)) return describeEl(topW);
      }
      return null;
    }
    var el = hit.el;
    var rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      var winForRect = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      var styleForRect = winForRect && winForRect.getComputedStyle ? winForRect.getComputedStyle(el) : null;
      if (styleForRect && styleForRect.display === "contents") {
        var contentsRect = getContentsUnionRect(el, 0);
        if (contentsRect) rect = contentsRect;
      }
    }
    var sx = hit.scaleX != null ? hit.scaleX : 1;
    var sy = hit.scaleY != null ? hit.scaleY : 1;
    var vw = (window.visualViewport && window.visualViewport.width) || window.innerWidth || document.documentElement.clientWidth || 0;
    var vh = (window.visualViewport && window.visualViewport.height) || window.innerHeight || document.documentElement.clientHeight || 0;
    var cx = hit.offsetX + (rect.left + rect.width / 2) * sx;
    var cy = hit.offsetY + (rect.top + rect.height / 2) * sy;
    if (vw > 0 && vh > 0 && (cx < 0 || cy < 0 || cx > vw || cy > vh)) {
      return "outside viewport";
    }
    var topEl = deepElementFromPoint(document, cx, cy);
    if (!topEl) return null;
    if (isSameOrDescendant(el, topEl)) return null;
    return describeEl(topEl);
  }
  function getClippedViewportBox(hit) {
    var el = hit.el;
    var rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      var winForRect = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      var styleForRect = winForRect && winForRect.getComputedStyle ? winForRect.getComputedStyle(el) : null;
      if (styleForRect && styleForRect.display === "contents") {
        var contentsRect = getContentsUnionRect(el, 0);
        if (contentsRect) rect = contentsRect;
      }
    }
    var sx = hit.scaleX != null ? hit.scaleX : 1;
    var sy = hit.scaleY != null ? hit.scaleY : 1;
    var left = hit.offsetX + rect.left * sx;
    var top = hit.offsetY + rect.top * sy;
    var right = hit.offsetX + (rect.left + rect.width) * sx;
    var bottom = hit.offsetY + (rect.top + rect.height) * sy;
    // Intersect with clipping ancestors (overflow: hidden/clip/scroll/auto) so half-clipped buttons
    // target their visible region rather than clicking a clipped-out center onto the parent container.
    // Only ancestors on the containing-block chain clip: a position: fixed box escapes all but a
    // transformed/contained ancestor (and a top-layer <dialog>/popover escapes all of them); a
    // position: absolute box escapes the static ancestors between it and its positioned one.
    var cur = el.parentElement;
    var guard = 0;
    var cbMode = clipEscapeMode(el, styleForRect);
    while (cur && cbMode !== "top" && guard++ < 32) {
      var cs = winForRect && winForRect.getComputedStyle ? winForRect.getComputedStyle(cur) : null;
      if (cs && !(cbMode === "fixed" ? formsFixedContainingBlock(cs)
          : cbMode === "absolute" ? (cs.position !== "static" || formsFixedContainingBlock(cs)) : true)) {
        cs = null;
      }
      if (cs) {
        cbMode = clipEscapeMode(cur, cs);
        var ox = cs.overflowX || cs.overflow || "";
        var oy = cs.overflowY || cs.overflow || "";
        if (ox === "hidden" || ox === "clip" || ox === "scroll" || ox === "auto" ||
            oy === "hidden" || oy === "clip" || oy === "scroll" || oy === "auto") {
          var cr = cur.getBoundingClientRect();
          if (cr.width > 0 && cr.height > 0) {
            var cLeft = hit.offsetX + cr.left * sx;
            var cTop = hit.offsetY + cr.top * sy;
            var cRight = hit.offsetX + cr.right * sx;
            var cBottom = hit.offsetY + cr.bottom * sy;
            if (ox === "hidden" || ox === "clip" || ox === "scroll" || ox === "auto") {
              if (cLeft > left) left = cLeft;
              if (cRight < right) right = cRight;
            }
            if (oy === "hidden" || oy === "clip" || oy === "scroll" || oy === "auto") {
              if (cTop > top) top = cTop;
              if (cBottom < bottom) bottom = cBottom;
            }
          }
        }
      }
      cur = cur.parentElement;
    }
    var vw = (window.visualViewport && window.visualViewport.width) || window.innerWidth || document.documentElement.clientWidth || 0;
    var vh = (window.visualViewport && window.visualViewport.height) || window.innerHeight || document.documentElement.clientHeight || 0;
    if (vw > 0 && vh > 0) {
      if (left < 0) left = 0;
      if (top < 0) top = 0;
      if (right > vw) right = vw;
      if (bottom > vh) bottom = vh;
    }
    return { left: left, top: top, right: right, bottom: bottom, vw: vw, vh: vh, rawRect: rect, sx: sx, sy: sy };
  }
  // How a box escapes the overflow clip of its ancestors: "top" (top layer: none clip it),
  // "fixed", "absolute", or "flow" (every ancestor clips).
  function clipEscapeMode(node, cs) {
    try {
      if (node.matches && node.matches(":modal, :popover-open")) return "top";
    } catch (e) {}
    var pos = cs ? cs.position : "static";
    return pos === "fixed" || pos === "absolute" ? pos : "flow";
  }
  function formsFixedContainingBlock(cs) {
    if (cs.transform && cs.transform !== "none") return true;
    if (cs.perspective && cs.perspective !== "none") return true;
    if (cs.filter && cs.filter !== "none") return true;
    if (cs.backdropFilter && cs.backdropFilter !== "none") return true;
    if (/paint|layout|strict|content/.test(cs.contain || "")) return true;
    if (cs.containerType && cs.containerType !== "normal") return true;
    if (/transform|perspective|filter/.test(cs.willChange || "")) return true;
    return false;
  }
  function findClickablePoint(hit) {
    if (hit.wasmNode) {
      var wr = hit.wasmRect;
      return { x: wr.left + wr.width / 2, y: wr.top + wr.height / 2 };
    }
    var el = hit.el;
    var box = getClippedViewportBox(hit);
    var rawCx = hit.offsetX + (box.rawRect.left + box.rawRect.width / 2) * box.sx;
    var rawCy = hit.offsetY + (box.rawRect.top + box.rawRect.height / 2) * box.sy;
    var clipW = box.right - box.left;
    var clipH = box.bottom - box.top;
    if (box.vw > 0 && box.vh > 0 && (clipW <= 0 || clipH <= 0)) {
      return null;
    }
    var tryPt = function(px, py) {
      if (box.vw > 0 && box.vh > 0 && (px < 0 || py < 0 || px >= box.vw || py >= box.vh)) return null;
      var topEl = deepElementFromPoint(document, px, py);
      if (!topEl || isSameOrDescendant(el, topEl)) return { x: px, y: py };
      return null;
    };
    // 1. Fast path: the exact center, as Playwright clicks it (rounding moves the point up to
    //    0.5px, e.g. across a line boundary in a textarea, which moves the caret), then rounded.
    var rExact = tryPt(rawCx, rawCy);
    if (rExact) return rExact;
    var rRaw = tryPt(Math.round(rawCx), Math.round(rawCy));
    if (rRaw) return rRaw;
    // 2. Clipped visible center (rounded, then fractional)
    var cx = box.left + clipW / 2;
    var cy = box.top + clipH / 2;
    var rClip = tryPt(Math.round(cx), Math.round(cy));
    if (rClip) return rClip;
    var fClip = tryPt(cx, cy);
    if (fClip) return fClip;
    // 3. Interior points inside the visible clipped rect (handles 0.5px edge rounding onto clipping parent)
    var padX = Math.min(2, clipW / 4);
    var padY = Math.min(2, clipH / 4);
    var candidates = [
      [Math.floor(cx), Math.floor(cy)],
      [Math.ceil(cx), Math.floor(cy)],
      [Math.floor(cx), Math.ceil(cy)],
      [Math.floor(box.left + padX), Math.floor(box.top + padY)],
      [Math.ceil(box.left + padX), Math.ceil(box.top + padY)],
      [Math.floor(box.right - padX), Math.floor(box.bottom - padY)],
      [box.left + padX, box.top + padY],
      [box.right - padX, box.bottom - padY],
    ];
    for (var i = 0; i < candidates.length; i++) {
      var hitPt = tryPt(candidates[i][0], candidates[i][1]);
      if (hitPt) return hitPt;
    }
    // 4. A 5x5 grid over the visible box: a target whose centre and corners are covered (a toast,
    //    a sticky bar) is still clicked where it shows, instead of scrolling it — which would
    //    close a popover that closes on scroll (1.18).
    for (var gy = 0; gy < 5; gy++) {
      for (var gx = 0; gx < 5; gx++) {
        var gridPt = tryPt(box.left + clipW * (0.1 + 0.2 * gx), box.top + clipH * (0.1 + 0.2 * gy));
        if (gridPt) return gridPt;
      }
    }
    return null;
  }
  function isHitTestClear(hit) {
    if (hit.wasmNode) {
      return getHitTestBlocker(hit) === null;
    }
    var pt = findClickablePoint(hit);
    if (pt) {
      hit._clickPoint = pt;
      return true;
    }
    hit._clickPoint = null;
    return false;
  }
  function isScrollableOverflow(val) {
    return val === "auto" || val === "scroll" || val === "overlay";
  }
  function isClippedByScrollableAncestor(hit, rect) {
    var el = hit.el;
    var doc = el.ownerDocument || document;
    var win = doc.defaultView || window;
    var cur = el.parentElement;
    var guard = 0;
    while (cur && cur.nodeType === 1 && guard++ < 32) {
      if (cur === doc.documentElement || cur === doc.body) break;
      var cs = win && win.getComputedStyle ? win.getComputedStyle(cur) : null;
      if (cs) {
        var ox = cs.overflowX || cs.overflow || "";
        var oy = cs.overflowY || cs.overflow || "";
        var canScrollX = isScrollableOverflow(ox) && cur.scrollWidth > cur.clientWidth + 1;
        var canScrollY = isScrollableOverflow(oy) && cur.scrollHeight > cur.clientHeight + 1;
        if (canScrollX || canScrollY) {
          var cr = cur.getBoundingClientRect();
          if (cr.width > 0 && cr.height > 0) {
            if (canScrollX && (rect.left < cr.left - 0.5 || rect.right > cr.right + 0.5)) {
              return true;
            }
            if (canScrollY && (rect.top < cr.top - 0.5 || rect.bottom > cr.bottom + 0.5)) {
              return true;
            }
          }
        }
        // Inspect a position: fixed ancestor itself FIRST (it may be scrollable),
        // then stop walking above its fixed containing boundary.
        if (cs.position === "fixed") break;
      }
      cur = cur.parentElement;
    }
    return false;
  }
  function isFullyInViewport(hit) {
    if (hit.wasmNode) return true;
    var el = hit.el;
    var rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      var winForRect = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      var styleForRect = winForRect && winForRect.getComputedStyle ? winForRect.getComputedStyle(el) : null;
      if (styleForRect && styleForRect.display === "contents") {
        var contentsRect = getContentsUnionRect(el, 0);
        if (contentsRect) rect = contentsRect;
      }
    }
    var sx = hit.scaleX != null ? hit.scaleX : 1;
    var sy = hit.scaleY != null ? hit.scaleY : 1;
    var vw = (window.visualViewport && window.visualViewport.width) || window.innerWidth || document.documentElement.clientWidth || 0;
    var vh = (window.visualViewport && window.visualViewport.height) || window.innerHeight || document.documentElement.clientHeight || 0;
    if (vw <= 0 || vh <= 0 || rect.width <= 0 || rect.height <= 0) return false;
    var left = hit.offsetX + rect.left * sx;
    var top = hit.offsetY + rect.top * sy;
    if (!(left >= 0 && top >= 0 && (left + rect.width * sx) <= vw && (top + rect.height * sy) <= vh)) {
      return false;
    }
    if (isClippedByScrollableAncestor(hit, rect)) return false;
    return true;
  }
  function ensureInViewport(hit) {
    var el = hit.el;
    var rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      var winForRect = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      var styleForRect = winForRect && winForRect.getComputedStyle ? winForRect.getComputedStyle(el) : null;
      if (styleForRect && styleForRect.display === "contents") {
        var contentsRect = getContentsUnionRect(el, 0);
        if (contentsRect) rect = contentsRect;
      }
    }
    var sx = hit.scaleX != null ? hit.scaleX : 1;
    var sy = hit.scaleY != null ? hit.scaleY : 1;
    var vw = (window.visualViewport && window.visualViewport.width) || window.innerWidth || document.documentElement.clientWidth || 0;
    var vh = (window.visualViewport && window.visualViewport.height) || window.innerHeight || document.documentElement.clientHeight || 0;
    var cx = hit.offsetX + (rect.left + rect.width / 2) * sx;
    var cy = hit.offsetY + (rect.top + rect.height / 2) * sy;
    var outsideWindow = vw > 0 && vh > 0 && (cx < 1 || cy < 1 || cx > vw - 1 || cy > vh - 1);
    if (outsideWindow || isClippedByScrollableAncestor(hit, rect)) {
      if (typeof el.scrollIntoView === "function") {
        try { el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); }
        catch (e) { try { el.scrollIntoView(true); } catch (e2) {} }
      }
      return true;
    }
    return false;
  }
  function canScrollToUnobscure(hit) {
    if (!hit || !hit.el || hit.wasmNode) return false;
    var el = hit.el;
    var doc = el.ownerDocument || document;
    var win = doc.defaultView || window;
    var hasScrollableAncestor = false;
    var hitFixedBoundary = false;
    var cur = el;
    var guard = 0;
    while (cur && cur.nodeType === 1 && guard++ < 32) {
      var cs = win && win.getComputedStyle ? win.getComputedStyle(cur) : null;
      if (cs) {
        if (cur !== el && cur !== doc.documentElement && cur !== doc.body) {
          var ox = cs.overflowX || cs.overflow || "";
          var oy = cs.overflowY || cs.overflow || "";
          if ((isScrollableOverflow(ox) && cur.scrollWidth > cur.clientWidth + 1) ||
              (isScrollableOverflow(oy) && cur.scrollHeight > cur.clientHeight + 1)) {
            hasScrollableAncestor = true;
          }
        }
        if (cs.position === "fixed") {
          hitFixedBoundary = true;
          break;
        }
      }
      cur = cur.parentElement;
    }
    var rect = el.getBoundingClientRect();
    // If clipped outside a scrollable ancestor (including inside/on a position: fixed dialog),
    // scrolling that ancestor brings the target into view even if the clipped point hits a backdrop.
    if (hasScrollableAncestor && isClippedByScrollableAncestor(hit, rect)) {
      return true;
    }
    if (hitFixedBoundary && !hasScrollableAncestor) return false;
    var cx = rect.left + rect.width / 2;
    var cy = rect.top + rect.height / 2;
    var topEl = deepElementFromPoint(doc, cx, cy);
    if (!topEl) return false;
    var vpW = win.innerWidth || doc.documentElement.clientWidth || 1280;
    var vpH = win.innerHeight || doc.documentElement.clientHeight || 720;
    var b = topEl;
    while (b && b.nodeType === 1) {
      var bs = win && win.getComputedStyle ? win.getComputedStyle(b) : null;
      if (bs && (bs.position === "fixed" || bs.position === "sticky")) {
        var br = b.getBoundingClientRect();
        if (br.width >= vpW * 0.8 && br.height >= vpH * 0.8) return false;
        return true;
      }
      b = b.parentElement;
    }
    return false;
  }
  // The nearest ancestor that scrolls (the page's own scroller excluded).
  function nearestScrollContainer(el) {
    var doc = el.ownerDocument || document;
    var win = doc.defaultView || window;
    var cur = el.parentElement;
    var guard = 0;
    while (cur && cur.nodeType === 1 && cur !== doc.body && cur !== doc.documentElement && guard++ < 64) {
      var cs = win.getComputedStyle ? win.getComputedStyle(cur) : null;
      if (cs) {
        if ((isScrollableOverflow(cs.overflowY || cs.overflow) && cur.scrollHeight > cur.clientHeight + 1) ||
            (isScrollableOverflow(cs.overflowX || cs.overflow) && cur.scrollWidth > cur.clientWidth + 1)) {
          return cur;
        }
        // A fixed box scrolls with nothing above it.
        if (cs.position === "fixed") return null;
      }
      cur = cur.parentElement;
    }
    return null;
  }
  // Scrolls only sc to put el at its centre, end or start until the hit test clears. Nothing
  // else moves, so a popover that closes when the page (or an ancestor of its trigger) scrolls stays
  // open (1.34).
  function scrollWithinContainer(sc, hit) {
    var el = hit.el;
    var aligns = ["center", "end", "start"];
    for (var i = 0; i < aligns.length; i++) {
      var er = el.getBoundingClientRect();
      var cr = sc.getBoundingClientRect();
      var top = cr.top + sc.clientTop;
      var left = cr.left + sc.clientLeft;
      var dy, dx;
      if (aligns[i] === "center") {
        dy = (er.top + er.height / 2) - (top + sc.clientHeight / 2);
        dx = (er.left + er.width / 2) - (left + sc.clientWidth / 2);
      } else if (aligns[i] === "end") {
        dy = er.bottom - (top + sc.clientHeight);
        dx = er.right - (left + sc.clientWidth);
      } else {
        dy = er.top - top;
        dx = er.left - left;
      }
      var beforeTop = sc.scrollTop;
      var beforeLeft = sc.scrollLeft;
      sc.scrollTop = beforeTop + dy;
      sc.scrollLeft = beforeLeft + dx;
      if (!el.isConnected) {
        try { window.__spanaLastScrollDetached = true; } catch (e) {}
        return false;
      }
      if (sc.scrollTop === beforeTop && sc.scrollLeft === beforeLeft && i > 0) continue;
      if (isHitTestClear(hit)) return true;
    }
    return false;
  }
  function scrollToUnobscure(hit) {
    var el = hit.el;
    if (typeof el.scrollIntoView !== "function") return false;
    // A target already in the viewport is first moved inside its own scroll container only; the
    // page is scrolled (scrollIntoView moves every scrolling ancestor) only when that cannot help.
    if (isFullyInViewport(hit)) {
      var sc = nearestScrollContainer(el);
      if (sc) {
        if (scrollWithinContainer(sc, hit)) return true;
        if (!el.isConnected) return false;
      }
    }
    var blocks = ["center", "end", "start", "nearest"];
    for (var i = 0; i < blocks.length; i++) {
      try {
        el.scrollIntoView({ block: blocks[i], inline: "center", behavior: "instant" });
      } catch (e) {
        try { el.scrollIntoView(true); } catch (e2) {}
      }
      if (!el.isConnected) {
        try { window.__spanaLastScrollDetached = true; } catch (e3) {}
        return false;
      }
      if (isHitTestClear(hit)) return true;
    }
    return false;
  }
  function viewTransitionAnimations() {
    var found = [];
    if (typeof document === "undefined" || typeof document.getAnimations !== "function") return found;
    try {
      var allAnims = document.getAnimations();
      for (var i = 0; i < allAnims.length; i++) {
        var a = allAnims[i];
        var pseudo = a && a.effect && a.effect.pseudoElement;
        if (a && a.playState === "running" && typeof pseudo === "string" && pseudo.indexOf("::view-transition") === 0) {
          found.push(a);
        }
      }
    } catch (e) {}
    return found;
  }
  // Headless Chrome sometimes stops producing frames during a view transition: its
  // ::view-transition animations sit at their start until Chrome's ~4 s fallback ends the
  // transition, and every action waits that out. A transition whose animations made no progress
  // for ${VIEW_TRANSITION_STALL_MS} ms is skipped (the DOM is already updated; only the animation is
  // dropped). Under instantAnimations every transition is skipped as soon as an action sees it.
  function settleViewTransition(anims) {
    var instant = false;
    try { instant = Boolean(document.getElementById("__spana_instant_anim")); } catch (e) {}
    var now = spanaNative().Date.now();
    var progress = 0;
    for (var i = 0; i < anims.length; i++) {
      var t = anims[i].currentTime;
      var ms = typeof t === "number" ? t : (t && typeof t.value === "number" ? t.value : 0);
      if (ms > progress) progress = ms;
    }
    var w = null;
    try { w = window.__spanaVtWatch; } catch (e) {}
    if (!instant) {
      if (!w || w.first !== anims[0] || progress > w.progress) {
        try { window.__spanaVtWatch = { first: anims[0], progress: progress, since: now }; } catch (e) {}
        return false;
      }
      if (now - w.since < ${VIEW_TRANSITION_STALL_MS}) return false;
    }
    try {
      var vt = document.activeViewTransition;
      if (vt && typeof vt.skipTransition === "function") vt.skipTransition();
    } catch (e) {}
    for (var j = 0; j < anims.length; j++) {
      try { anims[j].finish(); } catch (e) { try { anims[j].cancel(); } catch (e2) {} }
    }
    try {
      window.__spanaVtWatch = null;
      window.__spanaVtSkipped = (window.__spanaVtSkipped || 0) + 1;
      if (!instant) window.__spanaVtStalled = (window.__spanaVtStalled || 0) + 1;
    } catch (e) {}
    return true;
  }
  function hasActiveViewTransition() {
    var anims = viewTransitionAnimations();
    if (anims.length === 0) return false;
    return !settleViewTransition(anims);
  }
  // A view transition is pending from startViewTransition() until its pseudo-element animations end:
  // first its update callback runs (rendering paused, document.activeViewTransition set, no
  // animations yet — a router swaps the DOM here), then the ::view-transition animations run.
  function isViewTransitionPending() {
    try {
      if (typeof document !== "undefined" && document.activeViewTransition) return true;
    } catch (e) {}
    return hasActiveViewTransition();
  }
  function hasActiveAnimation(el) {
    if (hasActiveViewTransition()) return true;
    var cur = el;
    var depth = 0;
    while (cur && depth++ < 8) {
      if (typeof cur.getAnimations === "function") {
        try {
          var anims = cur.getAnimations();
          for (var i = 0; i < anims.length; i++) {
            if (anims[i] && anims[i].playState === "running") return true;
          }
        } catch (e) {}
      }
      cur = cur.parentElement;
    }
    return false;
  }
  function isElementEnabled(el) {
    if (!el) return true;
    if (el.hasAttribute && el.hasAttribute("disabled")) return false;
    if (el.getAttribute && el.getAttribute("aria-disabled") === "true") return false;
    try {
      if (typeof el.matches === "function" && el.matches(":disabled")) return false;
    } catch (e) {}
    var cur = el.parentElement;
    var guard = 0;
    while (cur && guard++ < 16) {
      if (cur.getAttribute && cur.getAttribute("aria-disabled") === "true") return false;
      cur = cur.parentElement;
    }
    return true;
  }
  function isVisible(el, rect, depth) {
    if (!el) return false;
    if (el.nodeType === 1 && typeof el.checkVisibility === "function") {
      try {
        if (el.checkVisibility({ visibilityProperty: true })) {
          return Boolean(rect && rect.width > 0 && rect.height > 0);
        }
      } catch (e) {}
    }
    if (isVisiblyHiddenInAncestorChain(el)) return false;
    var win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
    var style = win && win.getComputedStyle ? win.getComputedStyle(el) : null;
    if (style && style.display === "contents") {
      return hasVisibleDescendant(el, depth || 0);
    }
    if (!rect || rect.width <= 0 || rect.height <= 0) return false;
    return true;
  }
  function getVisibilityFailureReason(el, rect) {
    if (!el) return "element is null";
    if (isHiddenByCheckVisibility(el)) {
      var closedDetails = el.closest ? el.closest("details:not([open])") : null;
      if (closedDetails && closedDetails !== el && !(el.closest("summary") && el.closest("summary").parentElement === closedDetails)) {
        return "inside a closed <details> (open it first, e.g. tap its <summary>)";
      }
    }
    var win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
    var cur = el;
    var guard = 0;
    while (cur && guard++ < 48) {
      if (cur.nodeType === 1 && win && win.getComputedStyle) {
        var cs = win.getComputedStyle(cur);
        if (cs) {
          if (cs.display === "none") return cur === el ? "display: none" : "ancestor has display: none";
          if (cs.contentVisibility === "hidden") return cur === el ? "content-visibility: hidden" : "ancestor has content-visibility: hidden";
        }
      }
      var root = typeof cur.getRootNode === "function" ? cur.getRootNode() : null;
      cur = cur.parentElement || (root && root.host) || null;
    }
    if (el.nodeType === 1 && win && win.getComputedStyle) {
      var selfCs = win.getComputedStyle(el);
      if (selfCs && (selfCs.visibility === "hidden" || selfCs.visibility === "collapse")) return "visibility: " + selfCs.visibility;
      if (selfCs && selfCs.display === "contents" && !hasVisibleDescendant(el, 0)) return "display: contents with no visible children";
    }
    if (!rect || rect.width <= 0 || rect.height <= 0) return "bounding box has zero size (" + (rect ? Math.round(rect.width) + "x" + Math.round(rect.height) : "none") + ")";
    return null;
  }
  function hitRect(el) {
    var rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      var winForRect = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      var styleForRect = winForRect && winForRect.getComputedStyle ? winForRect.getComputedStyle(el) : null;
      if (styleForRect && styleForRect.display === "contents") {
        var contentsRect = getContentsUnionRect(el, 0);
        if (contentsRect) rect = contentsRect;
      }
    }
    return rect;
  }
  // The visible and enabled fields of toMatch(hit), without reading text, names and styles.
  function isHitVisible(hit) {
    if (hit.wasmNode) return hit.wasmNode.visible !== false && hit.wasmRect.width > 0 && hit.wasmRect.height > 0;
    return isVisible(hit.el, hitRect(hit.el));
  }
  function isHitEnabled(hit) {
    return hit.wasmNode ? hit.wasmNode.enabled !== false : isElementEnabled(hit.el);
  }
  // toMatch(hit), limited to what a waitForMatch check of this kind reads.
  function toMatchFor(hit, kind) {
    if (!hit.wasmNode) {
      if (kind === "enabled") return { visible: isHitVisible(hit), enabled: isHitEnabled(hit) };
      if (kind === "text" || kind === "containsText" || kind === "matchesText") {
        return { visible: isHitVisible(hit), textContent: normWs(shownTextContent(hit.el)) };
      }
    }
    return toMatch(hit);
  }
  function wasmMatch(hit) {
    var wn = hit.wasmNode;
    var wr = hit.wasmRect;
    var wtext = (wn.text != null ? String(wn.text) : (wn.label != null ? String(wn.label) : "")).trim() || undefined;
    return {
      id: wn.testID || wn.id || undefined,
      tag: "wasm-node",
      role: wn.role || undefined,
      text: wtext,
      textContent: wtext,
      value: wn.value != null ? String(wn.value) : undefined,
      accessibilityLabel: wn.label || undefined,
      accessibleName: wn.label || wtext,
      rect: { x: wr.left, y: wr.top, width: wr.width, height: wr.height },
      scrollX: window.scrollX || 0,
      scrollY: window.scrollY || 0,
      devicePixelRatio: window.devicePixelRatio || 1,
      viewportWidth: window.innerWidth || 0,
      viewportHeight: window.innerHeight || 0,
      visible: isHitVisible(hit),
      enabled: isHitEnabled(hit),
      clickable: wn.clickable !== undefined ? Boolean(wn.clickable) : (wn.role === "button" || wn.role === "link"),
      focused: wn.focused,
      checked: wn.checked,
      editable: wn.editable,
      empty: wn.value !== undefined ? String(wn.value).length === 0 : !wtext,
      attributes: wn.attributes || {},
      inShadowDom: false,
      inIframe: false
    };
  }
  function toMatch(hit) {
    if (hit.wasmNode) return wasmMatch(hit);
    var el = hit.el;
    var rect = hitRect(el);
    var attrs = {};
    if (el.attributes) {
      for (var i = 0; i < el.attributes.length; i++) {
        attrs[el.attributes[i].name] = el.attributes[i].value;
      }
    }
    var tag = el.tagName ? el.tagName.toLowerCase() : undefined;
    var val = (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT")
      ? String(el.value ?? "")
      : undefined;
    var text = normWs(el.innerText || el.textContent || "") || undefined;
    var normTextContent = normWs(shownTextContent(el)) || undefined;
    var accName = getAccessibleName(el) || undefined;
    var accDesc = getAccessibleDescription(el) || undefined;
    var role = getImplicitRole(el) || undefined;
    var isEnabled = isElementEnabled(el);
    // An element inside a <label> (or the label itself) reports the checked state of the
    // label's control, Playwright's "follow-label" retargeting: check()/toBeChecked() on a
    // label verify the checkbox/radio it toggles.
    var checkSource = el;
    if (!el.isContentEditable && !(el.matches && el.matches("a, input, textarea, button, select, [role=link], [role=button], [role=checkbox], [role=switch], [role=radio]"))) {
      var enclosingLabel = el.closest ? el.closest("label") : null;
      if (enclosingLabel && enclosingLabel.control) checkSource = enclosingLabel.control;
    }
    var isChecked =
      checkSource.tagName === "INPUT" && (checkSource.type === "checkbox" || checkSource.type === "radio")
        ? Boolean(checkSource.checked)
        : el.getAttribute("aria-checked") === "true"
          ? true
          : el.getAttribute("aria-checked") === "false"
            ? false
            : undefined;
    var isEditable = Boolean(
      isEnabled &&
      !el.hasAttribute("readonly") &&
      el.getAttribute("aria-readonly") !== "true" &&
      (el.isContentEditable ||
        el.tagName === "TEXTAREA" ||
        el.tagName === "SELECT" ||
        (el.tagName === "INPUT" &&
          ["button", "submit", "reset", "image", "hidden", "checkbox", "radio"].indexOf(
            String(el.type || "text").toLowerCase(),
          ) === -1)),
    );
    var isEmpty =
      el.tagName === "INPUT" || el.tagName === "TEXTAREA"
        ? String(el.value || "").length === 0
        : (el.textContent || "").trim().length === 0;
    var clsName = typeof el.className === "string" ? el.className : (el.getAttribute("class") || "");
    var sx = hit.scaleX != null ? hit.scaleX : 1;
    var sy = hit.scaleY != null ? hit.scaleY : 1;
    return {
      id: el.getAttribute("data-testid") || el.getAttribute("testID") || undefined,
      tag: tag,
      role: role,
      text: text,
      textContent: normTextContent,
      value: val,
      accessibilityLabel: el.getAttribute("aria-label") || undefined,
      accessibleName: accName,
      accessibleDescription: accDesc,
      rect: { x: hit.offsetX + rect.x * sx, y: hit.offsetY + rect.y * sy, width: rect.width * sx, height: rect.height * sy },
      clickPoint: hit._clickPoint || undefined,
      scrollX: window.scrollX || window.pageXOffset || 0,
      scrollY: window.scrollY || window.pageYOffset || 0,
      devicePixelRatio: window.devicePixelRatio || 1,
      viewportWidth: (window.visualViewport && window.visualViewport.width) || window.innerWidth || document.documentElement.clientWidth || 0,
      viewportHeight: (window.visualViewport && window.visualViewport.height) || window.innerHeight || document.documentElement.clientHeight || 0,
      visible: isVisible(el, rect),
      transparent: isTransparent(el) || undefined,
      enabled: isEnabled,
      clickable: isClickable(el),
      focused: isFocusedEl(el),
      checked: isChecked,
      editable: isEditable,
      empty: isEmpty,
      className: clsName || undefined,
      attributes: attrs,
      inShadowDom: hit.inShadow || undefined,
      inIframe: hit.inIframe || undefined
    };
  }
`;
