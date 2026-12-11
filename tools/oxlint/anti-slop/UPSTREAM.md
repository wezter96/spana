# anti-slop-effect: provenance

- Source: <https://github.com/K-Mistele/anti-slop> (a fork of <https://github.com/dmmulroy/anti-slop>), MIT.
- Commit: `0f392dbefe435a8a449f423e6e76622477981071`.
- Copied on 2026-12-11 from `monotirith/tools/oxlint/anti-slop/`: only `effect/`, `modes/` and `shared/`, which are everything `effect/index.ts` imports.
- Registered in `.oxlintrc.json` as `anti-slop-effect` -> `./tools/oxlint/anti-slop/effect/index.ts`.
- Enabled through `.oxlint-debt.json` and counted in `.oxlint-debt-baseline.json`; the debt may only go down.
- Not copied: the generic `anti-slop` rules, the `landmines` / `ai-guard` / `enfect` / `effect` wrappers, and the ratchet helpers.

The rules are opt-in Oxlint rules for Effect service and Layer architecture. Each takes a `mode`
option and reports only the first line it spans (`modes/wrap.ts`).
