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
- The full suite needs Playwright Chromium. Without it 13 browser tests fail and the pre-push hook
  blocks; jarvis-linux has it.
