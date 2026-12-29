import { PAGE_NATIVE } from "./virtual-clock.js";

/**
 * `execution.web.instantAnimations`: the init script both web engines inject into every document.
 *
 * - CSS transitions and animations of elements and their `::before`/`::after` take 0.001 ms.
 * - View transitions (`document.startViewTransition`, e.g. TanStack Router's
 *   `defaultViewTransition`) too: their `::view-transition-*` pseudo-elements are not matched by
 *   `*`, so they get a rule of their own. It is a separate rule because a browser without view
 *   transitions drops a selector list that names an unknown pseudo-element, and with it the
 *   element rule.
 * - Animations the page starts on those pseudo-elements with the Web Animations API (after
 *   `transition.ready`) ignore CSS durations, so the script finishes them.
 *
 * - Document CSS does not reach into shadow roots (web components, Ionic), so every shadow root
 *   the page attaches with `attachShadow` adopts the element rule too, and keeps it when the page
 *   later replaces `adoptedStyleSheets` (as Lit does). Declarative shadow DOM is not covered.
 *
 * The `<style id="__spana_instant_anim">` marker also tells the in-page wait scripts to skip their
 * stable-frames check.
 */
const INSTANT_ELEMENT_CSS =
  "*, *::before, *::after { transition-duration: 0.001ms !important; transition-delay: 0ms !important; animation-duration: 0.001ms !important; animation-delay: 0ms !important; scroll-behavior: auto !important; }";
const INSTANT_ANIMATIONS_CSS =
  INSTANT_ELEMENT_CSS +
  "\n" +
  "::view-transition-group(*), ::view-transition-image-pair(*), ::view-transition-old(*), ::view-transition-new(*) { animation-duration: 0.001ms !important; animation-delay: 0ms !important; }";

export const INSTANT_ANIMATIONS_INIT_SCRIPT = `
  (() => {
    const css = ${JSON.stringify(INSTANT_ANIMATIONS_CSS)};
    const inject = () => {
      if (document.getElementById("__spana_instant_anim")) return;
      const style = document.createElement("style");
      style.id = "__spana_instant_anim";
      style.textContent = css;
      (document.head || document.documentElement).appendChild(style);
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", inject, { once: true });
    } else {
      inject();
    }
    try {
      const attach = Element.prototype.attachShadow;
      if (typeof attach === "function" && !attach.__spanaInstant) {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(${JSON.stringify(INSTANT_ELEMENT_CSS)});
        const patched = function () {
          const root = attach.apply(this, arguments);
          try { root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet]; } catch (_e) {}
          return root;
        };
        patched.__spanaInstant = true;
        Element.prototype.attachShadow = patched;
        // Lit and others assign a fresh array after attachShadow; keep our sheet in it.
        const desc = Object.getOwnPropertyDescriptor(ShadowRoot.prototype, "adoptedStyleSheets");
        if (desc && desc.set && desc.get) {
          Object.defineProperty(ShadowRoot.prototype, "adoptedStyleSheets", {
            configurable: true,
            enumerable: desc.enumerable,
            get: desc.get,
            set(value) {
              const list = Array.from(value || []);
              desc.set.call(this, list.indexOf(sheet) === -1 ? list.concat(sheet) : list);
            },
          });
        }
      }
    } catch (_e) {}
    try {
      const proto = typeof Document !== "undefined" ? Document.prototype : null;
      const original = proto && proto.startViewTransition;
      if (typeof original === "function" && !original.__spanaInstant) {
        const finishPseudoAnimations = (doc) => {
          const animations = doc.getAnimations ? doc.getAnimations() : [];
          for (const animation of animations) {
            const pseudo = animation.effect && animation.effect.pseudoElement;
            if (typeof pseudo === "string" && pseudo.indexOf("::view-transition") === 0) {
              try { animation.finish(); } catch (_e) {}
            }
          }
        };
        const wrapped = function () {
          const transition = original.apply(this, arguments);
          try {
            const doc = this;
            // Our handler runs first; the page's own ready handlers that start animations run
            // after it, so finish again once they have run.
            transition.ready.then(() => {
              finishPseudoAnimations(doc);
              ${PAGE_NATIVE}.setTimeout(() => finishPseudoAnimations(doc), 0);
            }, () => {});
          } catch (_e) {}
          return transition;
        };
        wrapped.__spanaInstant = true;
        proto.startViewTransition = wrapped;
      }
    } catch (_e) {}
  })();
`;
