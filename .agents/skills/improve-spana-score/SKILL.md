---
name: improve-spana-score
description: Iterative quality, Effect v4 idiom, lint-debt ratchet, and runtime performance loop for Spana. Use when asked to improve code health, burn down `.oxlint-debt-baseline.json`, promote lint rules into `.oxlintrc.json`, or prepare Spana for `wez-lint` scoring.
---

# Improve Spana Quality & Effect v4 Score

Run an iterative, verified ratchet loop. Every pass must **strictly improve** at least one measurable signal (zeroed/promoted lint rule, lower debt count, tighter types, or verified micro-benchmark win) with zero regressions.

## Baseline & Gate Commands

Run these from the repository root before and after every pass:

```bash
bun run lint                          # Strict oxlint + effect-tsgo (.oxlintrc.json)
bun run lint:debt                     # Debt ratchet (.oxlint-debt.json vs .oxlint-debt-baseline.json)
CI=1 bun run check-types              # Workspace typecheck via effect-tsgo tsrs
bun run knip                          # Unused exports/files/dependencies
bun run build                         # Full turbo build + Effect declaration vendoring
```

When `wez-lint` is vendored locally, also run:

```bash
wez-lint score --plan 10 --sort roi --top 10
wez-lint integrity
```

## Iteration Loop

1. **Inspect highest-ROI targets**
   - Run `./node_modules/.bin/effect-tsgo --tsrs-lint oxlint -c .oxlint-debt.json . -f json` and sort rules by lowest remaining hit count (rules close to `0` can be promoted directly into `.oxlintrc.json` as `"error"`).
   - Prioritize:
     1. Runtime performance rules (`oxc/*`, `unicorn/*`, `eslint/no-await-in-loop` on hot CDP/DOM paths).
     2. Correctness & async safety (`typescript/no-floating-promises`, `typescript/await-thenable`, `typescript/no-misused-spread`).
     3. Effect v4 idioms (`effecttsgo/*`, `anti-slop-effect/*`).
2. **Apply surgical, behavior-preserving fixes**
   - Keep `packages/spana/src/channels/dom-channel.ts` in-page scripts ES5-safe and zero-dependency; verify with `packages/spana/src/core/perf-v08.test.ts`.
   - Keep `RawDriverService` public method signatures backwards-compatible unless explicitly scheduling a breaking release.
   - Preserve all fast-check property laws (`*.law.test.ts`).
3. **Promote zeroed rules & ratchet the baseline**
   - Move any rule that reaches `0` hits from `.oxlint-debt.json` into `.oxlintrc.json` as `"error"`.
   - Run `bun scripts/lint-ratchet.ts --update` to lower `.oxlint-debt-baseline.json` (never raise a baseline count).
4. **Verify end-to-end**
   - Confirm `bun run lint`, `bun run lint:debt`, `bun run check-types`, `bun run build`, and unit/law tests pass locally.
   - Push to a feature branch and wait for the full 6-shard GitHub Actions Chromium suite to pass before merging to `main`.

## Anti-Patterns (Never Do)

- Never silence a rule with `oxlint-disable` comments to chase a number.
- Never raise counts in `.oxlint-debt-baseline.json` or downgrade rules in `.oxlintrc.json`.
- Never trade hot-path runtime performance (DOM queries, CDP round-trips, XML parsing) for cosmetic abstraction overhead.
