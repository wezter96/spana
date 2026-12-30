# Contributing to Spana

Thanks for contributing to Spana. This repo is a Bun + Turborepo monorepo using TypeScript 7 (`effect-tsgo`) and Effect v4.

## Setup

```bash
bun install
bun run build
```

Optional tools:

- `bunx playwright-core install chromium` (or `npx spana install`) for browser tests
- `rustc` / `cargo` only when editing `packages/spana-native`
- `elan` only for Lean verification (`bun run lean:verify`)

## Quality Gates

Run these checks locally before opening a PR (never run `build` and `lint` concurrently):

```bash
bun run lint         # type-aware oxlint via effect-tsgo (0 errors, 0 warnings; no disables)
bun run lint:debt    # ratchet baseline (.oxlint-debt-baseline.json may only go down)
bun run check-types  # turbo check-types across all workspaces
bun run knip         # unused files, deps, and binaries
bun test             # unit, law, and browser suites
```

If you change recorded benchmark results, SVG charts, or published tables, also run:

```bash
bun test benchmarks/framework-comparison/claims.test.ts benchmarks/enterprise-repro/verify.test.ts
```

## Conventions

- **Effect v4 idioms:** consult `AGENTS.md` / `CLAUDE.md` and `effect-solutions` before writing Effect code.
- **Zero required runtime deps:** `packages/spana` ships with 0 required runtime dependencies. Keep optional integrations lazy-loaded and guarded.
- **Property / law tests (`*.law.test.ts`):** add fast-check tests for parsers or transformers that process device, HTML/XML, or model input.
- **Docs & skills:** keep `.agents/skills/spana-testing/SKILL.md` and `packages/spana/.agents/skills/spana-testing/SKILL.md` byte-identical, and keep shared SVG assets identical between `docs/assets/` and `apps/docs/public/assets/`.
- **Benchmarks:** never alter recorded benchmark measurements without recording a new reproducible run.

## Pull Request Checklist

1. Changes are scoped, minimal, and covered by tests.
2. `lint`, `lint:debt`, `check-types`, `knip`, and relevant `bun test` suites pass cleanly.
3. Docs, CLI help, and `llms.txt` are updated if user-facing behavior changed.
4. Security issues are reported privately via GitHub Security Advisories (see `SECURITY.md`), not public issues.
