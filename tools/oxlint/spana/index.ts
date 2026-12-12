import { definePlugin } from "@oxlint/plugins";

import { noIndependentAwaitInLoopRule } from "./rules/no-independent-await-in-loop.ts";

/** Native Oxlint rules tailored to Spana's runtime and performance patterns. */
export default definePlugin({
  meta: { name: "spana" },
  rules: {
    "no-independent-await-in-loop": noIndependentAwaitInLoopRule,
  },
});
