<!-- effect-solutions:start -->

## Effect Best Practices

**IMPORTANT:** Always consult effect-solutions before writing Effect code.

1. Run `effect-solutions list` to see available guides
2. Run `effect-solutions show <topic>...` for relevant patterns (supports multiple topics)
3. Search `~/.local/share/effect-solutions/effect` for real implementations

Topics: quick-start, project-setup, tsconfig, basics, services-and-layers, data-modeling, error-handling, config, testing, cli.

Never guess at Effect patterns - check the guide first.

## Local Effect Source

The Effect v4 repository is cloned to `~/.local/share/effect-solutions/effect` for reference.
Use this to explore APIs, find usage examples, and understand implementation
details when the documentation isn't enough.

<!-- effect-solutions:end -->

## Agent Skills

### spana Testing

For writing, debugging, and iterating on spana E2E test flows, see:

`.agents/skills/spana-testing/SKILL.md`

Covers: flow authoring, selectors, CLI commands (`spana selectors`, `spana validate`, `spana test`), the agent workflow loop, platform-specific notes, and config reference.

## Testing spana itself

- **Law tests** (`*.law.test.ts`, fast-check): use them for pure code that parses device or model
  input (page-source XML, bplist, selectors, `safeLink`). One random law finds what hand-picked cases
  miss; the current ones found two infinite loops and a `__proto__` injection.
  Gotcha: a recursive arbitrary built with `fc.letrec` plus a plain `fc.array(tie(...))` overflows
  bun's stack. Wrap the recursion as `fc.oneof({ depthSize: "small" }, fc.constant([]), fc.array(tie(...)))`.
- **Mutation score:** `bun run --cwd packages/spana mutation` (Stryker, about 9 min with 8 cores).
  It covers only the modules in `packages/spana/stryker.config.json`. When you change one of them,
  run it and keep the score at or above the last one in `~/spana-mutation-nightly.log` on
  jarvis-linux (cron 04:00, `scripts/mutation-nightly.sh`; HTML report under
  `~/spana-mutation/packages/spana/reports/mutation/`). Stryker runs through `npm exec` with
  TypeScript 5 because it cannot load the repo's TypeScript 7.
- The full suite needs Playwright Chromium. Without it 13 browser tests fail. The pre-push
  hook runs no tests (CI does, on every push to main). jarvis-linux has Chromium.

## Quality gates and the Effect LSP

- **Effect LSP:** `@effect/language-service` is configured once in
  `packages/config/tsconfig.base.json` with `diagnostics: false`; the oxlint Effect rules own
  diagnostics. VS Code uses the tsgo settings in `.vscode/settings.json`.
- **`bun run lint`:** type-aware oxlint through `effect-tsgo --tsrs-lint oxlint`, extending
  `@effect/tsgo`'s strict preset plus the landmines config. Fix errors; do not add disables.
- **`bun run lint:debt`:** the ratchet for rules that still have known hits. Baseline:
  `.oxlint-debt-baseline.json`; a count may only go down. After lowering one, run
  `bun scripts/lint-ratchet.ts --update`.
- **`bun run knip`:** unused files, dependencies, binaries and catalog entries. The remaining
  `exports`/`types` warnings are a triage backlog, not a pass.
- **Anti-slop Effect rules:** vendored in `tools/oxlint/anti-slop/` (see its `UPSTREAM.md`),
  enabled through the debt config.
- **Lean verification:** `bun run lean:verify` checks the scheduler proofs and the attribute
  parser oracle in `verification/lean/`. It is optional (skips without elan).

These are development-time checks only: they do not touch Spana's runtime hot path.

## Benchmark claims

After changing the 20-flow, visual diff or replay figures, run
`bun test benchmarks/framework-comparison/claims.test.ts`. It checks the README,
comparison page and both SVG copies against recorded results. If a check fails,
correct the cited row or chart using the recorded run. Change the measurements
only when recording a new run. The separate 24-flow pilot and mobile results
are outside this check.
