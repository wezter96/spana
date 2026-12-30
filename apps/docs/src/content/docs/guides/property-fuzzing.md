---
title: Property Fuzzing
description: Zero-LLM property-based UI fuzzing with state extractors, 3-valued LTL temporal properties, novelty-weighted actions, and ddmin shrink-to-.flow.ts regression export.
---

Example-based E2E tests catch the bugs you knew to write down. **`spana fuzz`** explores states you
didn't script — running a **zero-LLM loop** over Direct CDP, Blood Browser, Playwright, Android, or
iOS: extract state, evaluate temporal properties, pick a novelty-weighted action, and automatically
**shrink any failure into a minimal runnable `.flow.ts` regression test** using delta debugging
(`ddmin`).

Inspired by [Antithesis's Bombadil](https://github.com/antithesishq/bombadil), built directly into
`spana-test` with **zero extra runtime dependencies**.

```mermaid
flowchart LR
    A["Extract State (DOM / errors / HTTP)"] --> B{"Check 3-Valued LTL Properties"}
    B -- "Pass / Pending" --> C["Novelty-Weighted Action Picker"]
    C --> A
    B -- "Violated" --> D["ddmin Shrinker"]
    D --> E["Standalone .flow.ts Regression Test"]
```

## 1. Zero-config fuzzing (no spec file needed)

Point `spana fuzz` at any running web app. It immediately enforces four safety invariants — no
uncaught page errors, no `console.error` entries, no HTTP 5xx responses, and no broken images — and
stays inside the start URL's origin by default:

```bash
npx spana fuzz --url http://127.0.0.1:3000 --steps 200 --duration 30000 --export-flow flows/fuzz-repro.flow.ts
```

On violation, `spana fuzz`:

1. Stops immediately (`exit 1`).
2. Replays and shrinks the failing sequence with `ddmin` (`--shrink`, enabled by default).
3. Writes a standalone `.flow.ts` file with seed, violated property, original → shrunk step count,
   and replay assertions.

Pass `--seed <n>` to reproduce any run deterministically, or `--no-shrink` for raw speed.

## 2. Custom extractors & temporal properties (`spana-test/fuzz`)

Write a `.fuzz.ts` spec to encode domain invariants and temporal liveness rules (`always`, `never`,
`eventually().within()`, `next`, `until`):

```ts title="specs/shop.fuzz.ts"
import { always, defineFuzzSpec, eventually, extract, now, weighted } from "spana-test/fuzz";

const total = extract("total", (s) => Number(s.custom["total"] ?? 0));
const status = extract("status", (s) => String(s.custom["status"] ?? "idle"));

export default defineFuzzSpec({
  name: "shop-invariants",
  extractors: [total, status],
  customStateScript: `({
    total: Number(document.querySelector("[data-testid=total]")?.textContent || 0),
    status: document.querySelector("[data-testid=status]")?.textContent || "idle"
  })`,
  properties: {
    "cart-total-non-negative": always(() => total.current >= 0),
    "checkout-settles": always(() =>
      now(() => status.current === "submitting").implies(
        eventually(() => status.current === "idle").within(1, "seconds"),
      ),
    ),
  },
  // Optional: omit `actions` to let Spana auto-discover novelty-weighted UI controls
  actions: weighted([
    [5, { kind: "tap", selector: { testID: "add" } }],
    [3, { kind: "tap", selector: { testID: "coupon" } }],
    [3, { kind: "tap", selector: { testID: "decrement" } }],
    [2, { kind: "tap", selector: { testID: "checkout" } }],
  ]),
});
```

Run it:

```bash
npx spana fuzz specs/shop.fuzz.ts --url http://127.0.0.1:3000 --seed 42 --export-flow flows/cart-bug.flow.ts
```

Bombadil-style named exports (`export const myRule = always(...)`, `export const myActions = actions(...)`)
are also supported alongside `export default defineFuzzSpec(...)`.

## 3. Built-in combinators

| Helper                                  | Meaning                                                                                     |
| --------------------------------------- | ------------------------------------------------------------------------------------------- |
| `extract(name, fn)`                     | Defines an isolated per-run state cell with `.current`, `.previous`, and bounded `.history` |
| `always(p)` / `never(p)`                | Holds across every state (optionally `.within(n, "seconds" \| "milliseconds")`)             |
| `eventually(p).within(n, unit)`         | Must become true before the deadline (fails at trace end if still pending)                  |
| `next(p)`                               | Must hold on the immediately following captured state                                       |
| `until(p, q)`                           | `p` must hold on every state until `q` becomes true                                         |
| `actions(fn)` / `weighted([...])`       | Composable action generators supporting `.map()`, `.filter()`, `.flatMap()`, and `.when()`  |
| `shrinkFailingTrace(trace, reproduces)` | Standalone Zeller `ddmin` shrinker producing 1-minimal reproducing subsequences             |

## 4. Cross-platform & CI usage

- **Web engines:** Direct CDP Chromium (default, ~140–160 actions/sec on Apple M4 Pro), Blood
  Browser (`--engine blood-browser`), or Playwright (`--engine playwright`).
- **Mobile:** Pass `--platform android` or `--platform ios` (with optional `--device <id>`) to fuzz
  native UI trees through the exact same `spana fuzz` command.
- **Machine output:** Pass `--json` to emit a versioned `schemaVersion: 1` envelope for CI pipelines
  or coding agents.

## 5. How it compares to Bombadil

See the live benchmark and honest trade-off table in
[`benchmarks/fuzz-comparison/README.md`](https://github.com/wezter96/spana/blob/main/benchmarks/fuzz-comparison/README.md).
Bombadil offers deep JS coverage instrumentation, a native TUI driver, and Antithesis hypervisor
integration; `spana fuzz` runs inside your existing `spana-test` install across web, iOS, and
Android and exports shrunk counterexamples directly as runnable `.flow.ts` regression tests.

## Related

- [CLI Commands: `spana fuzz`](/cli/commands/#spana-fuzz)
- [Optimize your E2E suite](/getting-started/fastest-path/)
- [Virtual Clock](/guides/virtual-clock/)
