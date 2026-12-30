import {
  always,
  defineFuzzSpec,
  eventually,
  extract,
  now,
} from "../../packages/spana/src/fuzz/index.js";

const total = extract("total", (state) => Number(state.custom["total"] ?? 0));
const status = extract("status", (state) =>
  typeof state.custom["status"] === "string" ? state.custom["status"] : "idle",
);

export default defineFuzzSpec({
  name: "buggy-shop-invariants",
  extractors: [total, status],
  customStateScript:
    '({ total: Number(document.querySelector("[data-testid=total]")?.textContent || 0), status: document.querySelector("[data-testid=status]")?.textContent || "idle" })',
  properties: {
    "cart-total-non-negative": always(() => total.current >= 0),
    "checkout-settles": always(() =>
      now(() => status.current === "submitting").implies(
        eventually(() => status.current === "idle").within(1, "seconds"),
      ),
    ),
  },
});
