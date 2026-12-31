/**
 * In-page ARIA snapshot for `toMatchAriaSnapshot()` / `getAriaSnapshot()` on Direct CDP.
 *
 * A port of the role, accessible-name and snapshot rules of Playwright's injected
 * `roleUtils.ts` and `ariaSnapshot.ts` (Apache-2.0, Copyright Microsoft Corporation), so a
 * baseline written on the Playwright engine matches on Direct CDP and back. Only the default
 * (non-"ai") snapshot mode is ported. Checked against Playwright 1.59 on fixture pages and on
 * 25 public sites (byte-identical YAML).
 *
 * String.raw keeps every backslash as written: this text is evaluated in the page as-is.
 */
export const ARIA_SNAPSHOT_HELPERS = String.raw`
  var VALID_ROLES = "alert alertdialog application article banner blockquote button caption cell checkbox code columnheader combobox complementary contentinfo definition deletion dialog directory document emphasis feed figure form generic grid gridcell group heading img insertion link list listbox listitem log main mark marquee math meter menu menubar menuitem menuitemcheckbox menuitemradio navigation none note option paragraph presentation progressbar radio radiogroup region row rowgroup rowheader scrollbar search searchbox separator slider spinbutton status strong subscript superscript switch tab table tablist tabpanel term textbox time timer toolbar tooltip tree treegrid treeitem".split(" ");
  var NAME_PROHIBITED = ["caption", "code", "definition", "deletion", "emphasis", "generic", "insertion", "mark", "paragraph", "presentation", "strong", "subscript", "suggestion", "superscript", "term", "time"];
  var NAME_FROM_CONTENT = ["button", "cell", "checkbox", "columnheader", "gridcell", "heading", "link", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "radio", "row", "rowheader", "switch", "tab", "tooltip", "treeitem"];
  var NAME_FROM_CONTENT_DESCENDANT = ["", "caption", "code", "contentinfo", "definition", "deletion", "emphasis", "insertion", "list", "listitem", "mark", "none", "paragraph", "presentation", "region", "row", "rowgroup", "section", "strong", "subscript", "superscript", "table", "term", "time"];
  var CHECKED_ROLES = ["checkbox", "menuitemcheckbox", "option", "radio", "switch", "menuitemradio", "treeitem"];
  var DISABLED_ROLES = ["application", "button", "composite", "gridcell", "group", "input", "link", "menuitem", "scrollbar", "separator", "tab", "checkbox", "columnheader", "combobox", "grid", "listbox", "menu", "menubar", "menuitemcheckbox", "menuitemradio", "option", "radio", "radiogroup", "row", "rowheader", "searchbox", "select", "slider", "spinbutton", "switch", "tablist", "textbox", "toolbar", "tree", "treegrid", "treeitem"];
  var EXPANDED_ROLES = ["application", "button", "checkbox", "combobox", "gridcell", "link", "listbox", "menuitem", "row", "rowheader", "tab", "treeitem", "columnheader", "menuitemcheckbox", "menuitemradio", "switch"];
  var LEVEL_ROLES = ["heading", "listitem", "row", "treeitem"];
  var SELECTED_ROLES = ["gridcell", "option", "row", "tab", "rowheader", "columnheader", "treeitem"];
  var NO_LANDMARK_IN = "article:not([role]), aside:not([role]), main:not([role]), nav:not([role]), section:not([role]), [role=article], [role=complementary], [role=main], [role=navigation], [role=region]";
  var NAME_ATTR_PROHIBITED = ["caption", "code", "deletion", "emphasis", "generic", "insertion", "paragraph", "presentation", "strong", "subscript", "superscript"];
  var GLOBAL_ARIA = [["aria-atomic"], ["aria-busy"], ["aria-controls"], ["aria-current"], ["aria-describedby"], ["aria-details"], ["aria-dropeffect"], ["aria-flowto"], ["aria-grabbed"], ["aria-hidden"], ["aria-keyshortcuts"], ["aria-label", NAME_ATTR_PROHIBITED], ["aria-labelledby", NAME_ATTR_PROHIBITED], ["aria-live"], ["aria-owns"], ["aria-relevant"], ["aria-roledescription", ["generic"]]];
  var PRESENTATION_PARENTS = { DD: ["DL", "DIV"], DIV: ["DL"], DT: ["DL", "DIV"], LI: ["OL", "UL"], TBODY: ["TABLE"], TD: ["TR"], TFOOT: ["TABLE"], TH: ["TR"], THEAD: ["TABLE"], TR: ["THEAD", "TBODY", "TFOOT", "TABLE"] };
  var SIMPLE_ROLES = { ARTICLE: "article", ASIDE: "complementary", BLOCKQUOTE: "blockquote", BUTTON: "button", CAPTION: "caption", CODE: "code", DATALIST: "listbox", DD: "definition", DEL: "deletion", DETAILS: "group", DFN: "term", DIALOG: "dialog", DT: "term", EM: "emphasis", FIELDSET: "group", FIGURE: "figure", HR: "separator", HTML: "document", INS: "insertion", LI: "listitem", MAIN: "main", MARK: "mark", MATH: "math", MENU: "list", METER: "meter", NAV: "navigation", OL: "list", OPTGROUP: "group", OPTION: "option", OUTPUT: "status", P: "paragraph", PROGRESS: "progressbar", SEARCH: "search", STRONG: "strong", SUB: "subscript", SUP: "superscript", SVG: "img", TABLE: "table", TBODY: "rowgroup", TEXTAREA: "textbox", TFOOT: "rowgroup", THEAD: "rowgroup", TIME: "time", TR: "row", UL: "list", H1: "heading", H2: "heading", H3: "heading", H4: "heading", H5: "heading", H6: "heading" };
  var INPUT_ROLES = { button: "button", checkbox: "checkbox", image: "button", number: "spinbutton", radio: "radio", range: "slider", reset: "button", submit: "button" };

  function has(list, v) { return list.indexOf(v) !== -1; }
  function snapTag(el) { return el && el.tagName ? el.tagName.toUpperCase() : ""; }
  function snapWs(t) { return String(t == null ? "" : t).replace(/[\u200B\u00AD]/g, "").trim().replace(/\s+/g, " "); }
  function snapStyle(el, pseudo) {
    var win = el.ownerDocument && el.ownerDocument.defaultView;
    return win ? win.getComputedStyle(el, pseudo) : null;
  }
  function snapParent(el) {
    if (el.parentElement) return el.parentElement;
    var pn = el.parentNode;
    return pn && pn.nodeType === 11 && pn.host ? pn.host : null;
  }
  function closestCross(el, css) {
    while (el) {
      var c = el.closest(css);
      if (c) return c;
      while (el.parentElement) el = el.parentElement;
      el = snapParent(el);
    }
    return null;
  }
  function idRefs(el, ref) {
    if (!ref) return [];
    var node = el;
    while (node.parentNode) node = node.parentNode;
    if (node.nodeType !== 11 && node.nodeType !== 9) return [];
    var out = [];
    try {
      var ids = ref.split(" ").filter(function(id) { return !!id; });
      for (var i = 0; i < ids.length; i++) {
        var hit = node.querySelector("#" + CSS.escape(ids[i]));
        if (hit && out.indexOf(hit) === -1) out.push(hit);
      }
    } catch (e) { return []; }
    return out;
  }

  // ---- roles (roleUtils.getAriaRole) ----
  function hasTabIndex(el) { return !Number.isNaN(Number(String(el.getAttribute("tabindex")))); }
  function nativelyDisabled(el) {
    var tag = snapTag(el);
    if (!has(["BUTTON", "INPUT", "SELECT", "TEXTAREA", "OPTION", "OPTGROUP"], tag)) return false;
    if (el.hasAttribute("disabled")) return true;
    if (tag === "OPTION" && el.closest("OPTGROUP[DISABLED]")) return true;
    var fs = el.closest("FIELDSET[DISABLED]");
    if (!fs) return false;
    var legend = fs.querySelector(":scope > LEGEND");
    return !legend || !legend.contains(el);
  }
  function focusable(el) {
    if (nativelyDisabled(el)) return false;
    var tag = snapTag(el);
    if (has(["BUTTON", "DETAILS", "SELECT", "TEXTAREA"], tag)) return true;
    if ((tag === "A" || tag === "AREA") && el.hasAttribute("href")) return true;
    if (tag === "INPUT" && !el.hidden) return true;
    return hasTabIndex(el);
  }
  function hasGlobalAria(el, forRole) {
    for (var i = 0; i < GLOBAL_ARIA.length; i++) {
      var prohibited = GLOBAL_ARIA[i][1];
      if (!(prohibited && has(prohibited, forRole || "")) && el.hasAttribute(GLOBAL_ARIA[i][0])) return true;
    }
    return false;
  }
  function presentationConflict(el, role) { return hasGlobalAria(el, role) || focusable(el); }
  function explicitRole(el) {
    var tokens = (el.getAttribute("role") || "").split(" ");
    for (var i = 0; i < tokens.length; i++) if (has(VALID_ROLES, tokens[i].trim())) return tokens[i].trim();
    return null;
  }
  function isHeaderCell(el) { return !!el && snapTag(el) === "TH"; }
  function isNonEmptyDataCell(el) {
    return !!el && snapTag(el) === "TD" && !!((el.textContent || "").trim() || el.children.length > 0);
  }
  function tagRole(el) {
    var tag = snapTag(el);
    if (SIMPLE_ROLES[tag]) return SIMPLE_ROLES[tag];
    if (tag === "A" || tag === "AREA") return el.hasAttribute("href") ? "link" : null;
    if (tag === "FOOTER") return closestCross(el, NO_LANDMARK_IN) ? null : "contentinfo";
    if (tag === "HEADER") return closestCross(el, NO_LANDMARK_IN) ? null : "banner";
    if (tag === "FORM") return el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") ? "form" : null;
    if (tag === "SECTION") return el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") ? "region" : null;
    if (tag === "IMG") {
      return el.getAttribute("alt") === "" && !el.getAttribute("title") && !hasGlobalAria(el) && !hasTabIndex(el) ? "presentation" : "img";
    }
    if (tag === "SELECT") return el.hasAttribute("multiple") || el.size > 1 ? "listbox" : "combobox";
    if (tag === "TD") {
      var table = closestCross(el, "table");
      var tr = table ? explicitRole(table) : "";
      return tr === "grid" || tr === "treegrid" ? "gridcell" : "cell";
    }
    if (tag === "TH") {
      var scope = el.getAttribute("scope");
      if (scope === "col" || scope === "colgroup") return "columnheader";
      if (scope === "row" || scope === "rowgroup") return "rowheader";
      var next = el.nextElementSibling;
      var prev = el.previousElementSibling;
      var row = el.parentElement && snapTag(el.parentElement) === "TR" ? el.parentElement : null;
      if (!next && !prev) {
        if (row) {
          var t = closestCross(row, "table");
          if (t && t.rows.length <= 1) return null;
        }
        return "columnheader";
      }
      if (isHeaderCell(next) && isHeaderCell(prev)) return "columnheader";
      if (isNonEmptyDataCell(next) || isNonEmptyDataCell(prev)) return "rowheader";
      return "columnheader";
    }
    if (tag === "INPUT") {
      var type = el.type.toLowerCase();
      if (type === "search") return el.hasAttribute("list") ? "combobox" : "searchbox";
      if (has(["email", "tel", "text", "url", ""], type)) {
        var list = idRefs(el, el.getAttribute("list"))[0];
        return list && snapTag(list) === "DATALIST" ? "combobox" : "textbox";
      }
      if (type === "hidden") return null;
      if (type === "file") return "button";
      return INPUT_ROLES[type] || "textbox";
    }
    return null;
  }
  function implicitRole(el) {
    var role = tagRole(el) || "";
    if (!role) return null;
    for (var a = el; a; ) {
      var parent = snapParent(a);
      var parents = PRESENTATION_PARENTS[snapTag(a)];
      if (!parents || !parent || !has(parents, snapTag(parent))) break;
      var pr = explicitRole(parent);
      if ((pr === "none" || pr === "presentation") && !presentationConflict(parent, pr)) return pr;
      a = parent;
    }
    return role;
  }
  function snapRole(el) {
    var explicit = explicitRole(el);
    if (!explicit) return implicitRole(el);
    if (explicit === "none" || explicit === "presentation") {
      var implicit = implicitRole(el);
      if (presentationConflict(el, implicit)) return implicit;
    }
    return explicit;
  }

  // ---- visibility (roleUtils.isElementHiddenForAria) ----
  var hiddenTreeCache = new Map();
  function isIgnored(el) { return has(["STYLE", "SCRIPT", "NOSCRIPT", "TEMPLATE"], snapTag(el)); }
  function inHiddenTree(el) {
    if (hiddenTreeCache.has(el)) return hiddenTreeCache.get(el);
    var hidden = Boolean(el.parentElement && el.parentElement.shadowRoot && !el.assignedSlot);
    if (!hidden) {
      var st = snapStyle(el);
      hidden = !st || st.display === "none" || (el.getAttribute("aria-hidden") || "").toLowerCase() === "true";
    }
    if (!hidden) {
      var parent = snapParent(el);
      if (parent) hidden = inHiddenTree(parent);
    }
    hiddenTreeCache.set(el, hidden);
    return hidden;
  }
  function snapHidden(el) {
    if (isIgnored(el)) return true;
    var st = snapStyle(el);
    var isSlot = el.nodeName === "SLOT";
    if (st && st.display === "contents" && !isSlot) {
      for (var c = el.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 1 && !snapHidden(c)) return false;
        if (c.nodeType === 3) {
          var range = el.ownerDocument.createRange();
          range.selectNode(c);
          var r = range.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) return false;
        }
      }
      return true;
    }
    var optionInSelect = el.nodeName === "OPTION" && !!el.closest("select");
    if (!optionInSelect && !isSlot && st) {
      if (el.checkVisibility && !el.checkVisibility()) return true;
      if (st.visibility !== "visible") return true;
    }
    return inHiddenTree(el);
  }

  // ---- CSS content (roleUtils.getCSSContent) ----
  function parseCssContent(el, value, isPseudo) {
    var tokens = [];
    var i = 0;
    while (i < value.length) {
      var ch = value.charAt(i);
      if (/\s/.test(ch)) { i++; continue; }
      if (ch === '"' || ch === "'") {
        var j = i + 1;
        var str = "";
        while (j < value.length && value.charAt(j) !== ch) {
          if (value.charAt(j) === "\\") {
            var esc = j + 1;
            if (esc >= value.length) {
              str += "\uFFFD";
              j = esc;
              continue;
            }
            var escaped = value.charAt(esc);
            if (escaped === "\n" || escaped === "\f") {
              j = esc + 1;
              continue;
            }
            if (escaped === "\r") {
              if (value.charAt(esc + 1) === "\n") esc++;
              j = esc + 1;
              continue;
            }
            if (/[0-9a-fA-F]/.test(escaped)) {
              var hex = "";
              while (esc < value.length && hex.length < 6 && /[0-9a-fA-F]/.test(value.charAt(esc))) {
                hex += value.charAt(esc);
                esc++;
              }
              if (
                value.charAt(esc) === " " ||
                value.charAt(esc) === "\t" ||
                value.charAt(esc) === "\n" ||
                value.charAt(esc) === "\f"
              ) {
                esc++;
              } else if (value.charAt(esc) === "\r") {
                esc++;
                if (value.charAt(esc) === "\n") esc++;
              }
              var codePoint = parseInt(hex, 16);
              str += codePoint === 0 || codePoint > 0x10ffff ? "\uFFFD" : String.fromCodePoint(codePoint);
              j = esc;
              continue;
            }
            str += escaped;
            j = esc + 1;
            continue;
          }
          str += value.charAt(j);
          j++;
        }
        tokens.push({ s: str });
        i = j + 1;
        continue;
      }
      if (ch === "/") { tokens.push({ slash: true }); i++; continue; }
      var m = /^attr\(\s*([-\w]+)\s*\)/.exec(value.slice(i));
      if (m) { tokens.push({ attr: m[1] }); i += m[0].length; continue; }
      return undefined;
    }
    var slash = -1;
    for (var t = 0; t < tokens.length; t++) if (tokens[t].slash) { slash = t; break; }
    if (slash !== -1) tokens = tokens.slice(slash + 1);
    else if (!isPseudo) return undefined;
    var out = "";
    for (var k = 0; k < tokens.length; k++) {
      if (tokens[k].s !== undefined) out += tokens[k].s;
      else if (tokens[k].attr) out += el.getAttribute(tokens[k].attr) || "";
      else return undefined;
    }
    return out;
  }
  function cssContent(el, pseudo) {
    var st = snapStyle(el, pseudo);
    var c = st && st.content;
    var text;
    if (c && c !== "none" && c !== "normal" && st.display !== "none" && st.visibility !== "hidden") {
      text = parseCssContent(el, c, !!pseudo);
    }
    if (pseudo && text !== undefined && (st.display || "inline") !== "inline") text = " " + text + " ";
    return text;
  }

  // ---- accessible name (roleUtils.getTextAlternativeInternal) ----
  function extend(o, patch) {
    var r = {};
    for (var k in o) r[k] = o[k];
    for (var p in patch) r[p] = patch[p];
    return r;
  }
  function labelledByElements(el) {
    var ref = el.getAttribute("aria-labelledby");
    if (ref === null) return null;
    var refs = idRefs(el, ref);
    return refs.length ? refs : null;
  }
  function namesFromLabels(labels, o) {
    var out = [];
    for (var i = 0; i < labels.length; i++) {
      var name = textAlt(labels[i], extend(o, { label: { hidden: snapHidden(labels[i]) }, native: undefined, lb: undefined, target: undefined }));
      if (name) out.push(name);
    }
    return out.join(" ");
  }
  function ariaOwnedQuery(el, selector) {
    var out = Array.prototype.slice.call(el.querySelectorAll(selector));
    var owned = idRefs(el, el.getAttribute("aria-owns"));
    for (var i = 0; i < owned.length; i++) {
      if (owned[i].matches(selector)) out.push(owned[i]);
      out.push.apply(out, Array.prototype.slice.call(owned[i].querySelectorAll(selector)));
    }
    return out;
  }
  // Playwright 1.65 isTextNodeNotRendered: unslotted shadow-host text and text directly in a
  // closed <details> are not rendered.
  function textNotRendered(t) {
    var p = t.parentElement;
    if (!p) return false;
    if (p.shadowRoot && !t.assignedSlot) return true;
    return snapTag(p) === "DETAILS" && !p.open;
  }
  function innerText(el, o) {
    var tokens = [];
    var skipNotRendered = !((o.lb && o.lb.hidden) || (o.native && o.native.hidden) || (o.label && o.label.hidden));
    function visit(node, skipSlotted) {
      if (skipSlotted && node.assignedSlot) return;
      if (node.nodeType === 1) {
        var st = snapStyle(node);
        var display = (st && st.display) || "inline";
        var token = textAlt(node, o);
        if (display !== "inline" || node.nodeName === "BR") token = " " + token + " ";
        tokens.push(token);
      } else if (node.nodeType === 3) {
        if (skipNotRendered && textNotRendered(node)) return;
        tokens.push(node.textContent || "");
      }
    }
    tokens.push(cssContent(el, "::before") || "");
    var content = cssContent(el);
    if (content !== undefined) {
      tokens.push(content);
    } else {
      var assigned = el.nodeName === "SLOT" ? el.assignedNodes() : [];
      if (assigned.length) {
        for (var a = 0; a < assigned.length; a++) visit(assigned[a], false);
      } else {
        for (var c = el.firstChild; c; c = c.nextSibling) visit(c, true);
        if (el.shadowRoot) for (var s = el.shadowRoot.firstChild; s; s = s.nextSibling) visit(s, true);
        var owned = idRefs(el, el.getAttribute("aria-owns"));
        for (var w = 0; w < owned.length; w++) visit(owned[w], true);
      }
    }
    tokens.push(cssContent(el, "::after") || "");
    return tokens.join("");
  }
  function firstChildTag(el, tag) {
    for (var c = el.firstElementChild; c; c = c.nextElementSibling) if (snapTag(c) === tag) return c;
    return null;
  }
  function textAlt(el, o) {
    if (o.visited.has(el)) return "";
    var childO = extend(o, { target: o.target === "self" ? "descendant" : o.target });
    var hiddenTraversal = (o.lb && o.lb.hidden) || (o.native && o.native.hidden) || (o.label && o.label.hidden);
    if (isIgnored(el) || (!hiddenTraversal && snapHidden(el))) {
      o.visited.add(el);
      return "";
    }
    var labelledBy = labelledByElements(el);
    if (!o.lb) {
      var parts = [];
      var refs = labelledBy || [];
      for (var i = 0; i < refs.length; i++) {
        parts.push(textAlt(refs[i], extend(o, { lb: { hidden: snapHidden(refs[i]) }, target: undefined, label: undefined, native: undefined })));
      }
      var fromRefs = parts.join(" ");
      if (fromRefs) return fromRefs;
    }
    var role = snapRole(el) || "";
    var tag = snapTag(el);
    if (o.label || o.lb || o.target === "descendant") {
      var isOwnLabel = Array.prototype.indexOf.call(el.labels || [], el) !== -1;
      var isOwnLabelledBy = (labelledBy || []).indexOf(el) !== -1;
      if (!isOwnLabel && !isOwnLabelledBy) {
        if (role === "textbox") {
          o.visited.add(el);
          if (tag === "INPUT" || tag === "TEXTAREA") return el.value;
          return el.textContent || "";
        }
        if (role === "combobox" || role === "listbox") {
          o.visited.add(el);
          var selected;
          if (tag === "SELECT") {
            selected = Array.prototype.slice.call(el.selectedOptions);
            if (!selected.length && el.options.length) selected.push(el.options[0]);
          } else {
            var lbx = role === "combobox" ? ariaOwnedQuery(el, "*").find(function(e) { return snapRole(e) === "listbox"; }) : el;
            selected = lbx ? ariaOwnedQuery(lbx, '[aria-selected="true"]').filter(function(e) { return snapRole(e) === "option"; }) : [];
          }
          if (!selected.length && tag === "INPUT") return el.value;
          return selected.map(function(opt) { return textAlt(opt, childO); }).join(" ");
        }
        if (has(["progressbar", "scrollbar", "slider", "spinbutton", "meter"], role)) {
          o.visited.add(el);
          if (el.hasAttribute("aria-valuetext")) return el.getAttribute("aria-valuetext") || "";
          if (el.hasAttribute("aria-valuenow")) return el.getAttribute("aria-valuenow") || "";
          return el.getAttribute("value") || "";
        }
        if (role === "menu") {
          o.visited.add(el);
          return "";
        }
      }
    }
    var ariaLabel = el.getAttribute("aria-label") || "";
    if (ariaLabel.trim()) {
      o.visited.add(el);
      return ariaLabel;
    }
    if (role !== "presentation" && role !== "none") {
      if (tag === "INPUT" && has(["button", "submit", "reset"], el.type)) {
        o.visited.add(el);
        var value = el.value || "";
        if (value.trim()) return value;
        if (el.type === "submit") return "Submit";
        if (el.type === "reset") return "Reset";
        return el.getAttribute("title") || "";
      }
      if (tag === "INPUT" && el.type === "file") {
        o.visited.add(el);
        if ((el.labels || []).length && !o.lb) return namesFromLabels(el.labels, o);
        return "Choose File";
      }
      if (tag === "INPUT" && el.type === "image") {
        o.visited.add(el);
        if ((el.labels || []).length && !o.lb) return namesFromLabels(el.labels, o);
        var alt = el.getAttribute("alt") || "";
        if (alt.trim()) return alt;
        var ttl = el.getAttribute("title") || "";
        if (ttl.trim()) return ttl;
        return "Submit";
      }
      if (!labelledBy && tag === "BUTTON") {
        o.visited.add(el);
        if ((el.labels || []).length) return namesFromLabels(el.labels, o);
      }
      if (!labelledBy && tag === "OUTPUT") {
        o.visited.add(el);
        if ((el.labels || []).length) return namesFromLabels(el.labels, o);
        return el.getAttribute("title") || "";
      }
      // Playwright 1.65 added METER and PROGRESS to this labelable branch.
      if (!labelledBy && (tag === "TEXTAREA" || tag === "SELECT" || tag === "INPUT" || tag === "METER" || tag === "PROGRESS")) {
        o.visited.add(el);
        if ((el.labels || []).length) return namesFromLabels(el.labels, o);
        var usePlaceholder = (tag === "INPUT" && has(["text", "password", "search", "tel", "email", "url"], el.type)) || tag === "TEXTAREA";
        var placeholder = el.getAttribute("placeholder") || "";
        var title = el.getAttribute("title") || "";
        if (!usePlaceholder || title) return title;
        return placeholder;
      }
      if (tag === "OPTGROUP") {
        o.visited.add(el);
        var ogLabel = el.getAttribute("label") || "";
        if (ogLabel.trim()) return ogLabel;
      }
      if (!labelledBy && tag === "FIELDSET") {
        o.visited.add(el);
        var legend = firstChildTag(el, "LEGEND");
        if (legend) return textAlt(legend, extend(childO, { native: { hidden: snapHidden(legend) } }));
        return el.getAttribute("title") || "";
      }
      if (!labelledBy && tag === "FIGURE") {
        o.visited.add(el);
        var cap = firstChildTag(el, "FIGCAPTION");
        if (cap) return textAlt(cap, extend(childO, { native: { hidden: snapHidden(cap) } }));
        return el.getAttribute("title") || "";
      }
      if (tag === "IMG") {
        o.visited.add(el);
        var ialt = el.getAttribute("alt") || "";
        if (ialt.trim()) return ialt;
        return el.getAttribute("title") || "";
      }
      if (tag === "TABLE") {
        o.visited.add(el);
        var tcap = firstChildTag(el, "CAPTION");
        if (tcap) return textAlt(tcap, extend(childO, { native: { hidden: snapHidden(tcap) } }));
        var summary = el.getAttribute("summary") || "";
        if (summary) return summary;
      }
      if (tag === "AREA") {
        o.visited.add(el);
        var aalt = el.getAttribute("alt") || "";
        if (aalt.trim()) return aalt;
        return el.getAttribute("title") || "";
      }
      if (tag === "SVG" || el.ownerSVGElement) {
        o.visited.add(el);
        for (var sc = el.firstElementChild; sc; sc = sc.nextElementSibling) {
          if (snapTag(sc) === "TITLE" && sc.ownerSVGElement) {
            return textAlt(sc, extend(childO, { lb: { hidden: snapHidden(sc) } }));
          }
        }
      }
      if (el.ownerSVGElement && tag === "A") {
        var xt = el.getAttribute("xlink:title") || "";
        if (xt.trim()) {
          o.visited.add(el);
          return xt;
        }
      }
    }
    var summaryContent = tag === "SUMMARY" && role !== "presentation" && role !== "none";
    var allowContent = has(NAME_FROM_CONTENT, role) || (o.target === "descendant" && has(NAME_FROM_CONTENT_DESCENDANT, role));
    if (allowContent || summaryContent || o.lb || o.label || o.native) {
      o.visited.add(el);
      var acc = innerText(el, childO);
      if (o.target === "self" ? acc.trim() : acc) return acc;
    }
    if ((role !== "presentation" && role !== "none") || tag === "IFRAME") {
      o.visited.add(el);
      var t2 = el.getAttribute("title") || "";
      if (t2.trim()) return t2;
    }
    o.visited.add(el);
    return "";
  }
  function accessibleName(el, role) {
    if (has(NAME_PROHIBITED, role || "")) return "";
    return snapWs(textAlt(el, { visited: new Set(), target: "self" }));
  }

  // ---- ARIA tree (ariaSnapshot.generateAriaTree) ----
  function getChecked(el, role) {
    var tag = snapTag(el);
    if (tag === "INPUT" && el.indeterminate) return "mixed";
    if (tag === "INPUT" && (el.type === "checkbox" || el.type === "radio")) return el.checked;
    var ac = el.getAttribute("aria-checked");
    if (ac === "true") return true;
    if (ac === "mixed") return "mixed";
    return false;
  }
  function getDisabled(el) {
    if (nativelyDisabled(el)) return true;
    // The element's own aria-disabled, then every ancestor's, up to the first "true" or "false".
    for (var p = el; p; p = snapParent(p)) {
      var ad = (p.getAttribute("aria-disabled") || "").toLowerCase();
      if (ad === "true") return true;
      if (ad === "false") return false;
    }
    return false;
  }
  function toAriaNode(el) {
    if (el.nodeName === "IFRAME") return { role: "iframe", name: "", children: [], props: {}, leaf: true };
    var role = snapRole(el);
    if (!role || role === "presentation" || role === "none") return null;
    if (role === "generic") return null;
    var node = { role: role, name: accessibleName(el, role), children: [], props: {} };
    var tag = snapTag(el);
    if (has(CHECKED_ROLES, role)) node.checked = getChecked(el, role);
    if (has(DISABLED_ROLES, role)) node.disabled = getDisabled(el);
    if (has(EXPANDED_ROLES, role)) {
      if (tag === "DETAILS") node.expanded = el.open;
      else {
        var ex = el.getAttribute("aria-expanded");
        node.expanded = ex === null ? undefined : ex === "true";
      }
    }
    if (has(LEVEL_ROLES, role)) {
      var native = /^H([1-6])$/.exec(tag);
      if (native) node.level = Number(native[1]);
      else {
        var attr = el.getAttribute("aria-level");
        var lv = attr === null ? NaN : Number(attr);
        node.level = Number.isInteger(lv) && lv >= 1 ? lv : 0;
      }
    }
    if (role === "button") {
      var pr = el.getAttribute("aria-pressed");
      node.pressed = pr === "true" ? true : pr === "mixed" ? "mixed" : false;
    }
    if (has(SELECTED_ROLES, role)) {
      node.selected = tag === "OPTION" ? el.selected : (el.getAttribute("aria-selected") || "").toLowerCase() === "true";
    }
    if ((el instanceof el.ownerDocument.defaultView.HTMLInputElement || el instanceof el.ownerDocument.defaultView.HTMLTextAreaElement) &&
        el.type !== "checkbox" && el.type !== "radio" && el.type !== "file") {
      node.children = [el.value];
    }
    return node;
  }
  function ariaSnapshotOf(rootEl) {
    var root = { role: "fragment", name: "", children: [], props: {} };
    var seen = new Set();
    function visit(parent, n, parentVisible) {
      if (seen.has(n)) return;
      seen.add(n);
      if (n.nodeType === 3 && n.nodeValue) {
        if (!parentVisible) return;
        if (textNotRendered(n)) return;
        if (parent.role !== "textbox") parent.children.push(n.nodeValue);
        return;
      }
      if (n.nodeType !== 1) return;
      var visible = !snapHidden(n);
      if (!visible) return;
      var owned = [];
      if (n.hasAttribute("aria-owns")) {
        var ids = n.getAttribute("aria-owns").split(/\s+/);
        for (var i = 0; i < ids.length; i++) {
          var o = rootEl.ownerDocument.getElementById(ids[i]);
          if (o) owned.push(o);
        }
      }
      var node = toAriaNode(n);
      if (node) parent.children.push(node);
      processElement(node || parent, n, owned, visible);
    }
    function processElement(target, el, owned, visible) {
      var st = snapStyle(el);
      var display = (st && st.display) || "inline";
      var block = display !== "inline" || el.nodeName === "BR" ? " " : "";
      if (block) target.children.push(block);
      target.children.push(cssContent(el, "::before") || "");
      var assigned = el.nodeName === "SLOT" ? el.assignedNodes() : [];
      if (assigned.length) {
        for (var a = 0; a < assigned.length; a++) visit(target, assigned[a], visible);
      } else {
        for (var c = el.firstChild; c; c = c.nextSibling) if (!c.assignedSlot) visit(target, c, visible);
        if (el.shadowRoot) for (var s = el.shadowRoot.firstChild; s; s = s.nextSibling) visit(target, s, visible);
      }
      for (var k = 0; k < owned.length; k++) visit(target, owned[k], visible);
      target.children.push(cssContent(el, "::after") || "");
      if (block) target.children.push(block);
      if (target.children.length === 1 && target.name === target.children[0]) target.children = [];
      if (target.role === "link" && el.hasAttribute("href")) target.props.url = el.getAttribute("href");
      if (target.role === "textbox" && el.hasAttribute("placeholder") && el.getAttribute("placeholder") !== target.name) {
        target.props.placeholder = el.getAttribute("placeholder");
      }
    }
    visit(root, rootEl, true);
    (function norm(node) {
      var out = [];
      var buf = [];
      function flush() {
        if (!buf.length) return;
        var t = snapWs(buf.join(""));
        if (t) out.push(t);
        buf.length = 0;
      }
      for (var i = 0; i < node.children.length; i++) {
        var ch = node.children[i];
        if (typeof ch === "string") buf.push(ch);
        else { flush(); norm(ch); out.push(ch); }
      }
      flush();
      node.children = out;
      if (node.children.length === 1 && node.children[0] === node.name) node.children = [];
    })(root);
    return renderAria(root.children);
  }

  // ---- YAML (ariaSnapshot.renderAriaTree, yaml.ts) ----
  function yamlNeedsQuotes(str) {
    if (str.length === 0) return true;
    if (/^\s|\s$/.test(str)) return true;
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(str)) return true;
    if (/^-/.test(str)) return true;
    if (/[\n:](\s|$)/.test(str)) return true;
    if (/\s#/.test(str)) return true;
    if (/[\n\r]/.test(str)) return true;
    if (/^[&*\],?!>|@"'#%]/.test(str)) return true;
    if (/[{}\x60]/.test(str)) return true;
    if (/^\[/.test(str)) return true;
    if (!isNaN(Number(str)) || has(["y", "n", "yes", "no", "true", "false", "on", "off", "null"], str.toLowerCase())) return true;
    return false;
  }
  function yamlKey(str) {
    return yamlNeedsQuotes(str) ? "'" + str.replace(/'/g, "''") + "'" : str;
  }
  function yamlValue(str) {
    if (!yamlNeedsQuotes(str)) return str;
    return '"' + str.replace(/[\\"\x00-\x1f\x7f-\x9f]/g, function(c) {
      if (c === "\\") return "\\\\";
      if (c === '"') return '\\"';
      if (c === "\b") return "\\b";
      if (c === "\f") return "\\f";
      if (c === "\n") return "\\n";
      if (c === "\r") return "\\r";
      if (c === "\t") return "\\t";
      return "\\x" + c.charCodeAt(0).toString(16).padStart(2, "0");
    }) + '"';
  }
  function renderAria(nodes) {
    var lines = [];
    function pad(d) { return "  ".repeat(d); }
    function key(n) {
      var k = n.role;
      if (n.name && n.name.length <= 900) {
        k += " " + (n.name.charAt(0) === "/" && n.name.charAt(n.name.length - 1) === "/" ? n.name : JSON.stringify(n.name));
      }
      if (n.checked === "mixed") k += " [checked=mixed]";
      if (n.checked === true) k += " [checked]";
      if (n.disabled) k += " [disabled]";
      if (n.expanded) k += " [expanded]";
      if (n.level) k += " [level=" + n.level + "]";
      if (n.pressed === "mixed") k += " [pressed=mixed]";
      if (n.pressed === true) k += " [pressed]";
      if (n.selected === true) k += " [selected]";
      return k;
    }
    function text(t, d) {
      var e = yamlValue(t);
      if (e) lines.push(pad(d) + "- text: " + e);
    }
    function node(n, d) {
      var head = pad(d) + "- " + yamlKey(key(n));
      var propKeys = Object.keys(n.props);
      var single = n.children.length === 1 && typeof n.children[0] === "string" && !propKeys.length ? n.children[0] : undefined;
      if (single === undefined && !n.children.length && !propKeys.length) lines.push(head);
      else if (single !== undefined) lines.push(head + ": " + yamlValue(single));
      else {
        lines.push(head + ":");
        for (var i = 0; i < propKeys.length; i++) lines.push(pad(d + 1) + "- /" + propKeys[i] + ": " + yamlValue(n.props[propKeys[i]]));
        for (var j = 0; j < n.children.length; j++) {
          var ch = n.children[j];
          if (typeof ch === "string") text(ch, d + 1);
          else node(ch, d + 1);
        }
      }
    }
    for (var i = 0; i < nodes.length; i++) {
      if (typeof nodes[i] === "string") text(nodes[i], 0);
      else node(nodes[i], 0);
    }
    return lines.join("\n");
  }
`;
