# Lean verification

Small, stable Spana cores are modelled and proved in Lean 4, and the executable models are
used as differential oracles against the TypeScript implementation.

| Module             | What it covers                                                                 |
| ------------------ | ------------------------------------------------------------------------------ |
| `Spana.Scheduler`  | Exclusive work-unit claims: running units stay mutually exclusive, a claim shrinks the queue (termination), and the claimed unit moves to running. |
| `Spana.Attrs`      | Executable model of `parseAttributes` from `drivers/common/xml-tokenizer.ts`.   |
| `Spana.AttrsOracle`| Deterministic corpus printed as `input␟key␞value...` for the Bun differential test. |

Run:

```bash
bun run lean:verify
```

This needs [elan](https://github.com/leanprover/elan) (`$HOME/.elan/bin/lake`). Without it the Bun
test skips, so the normal test suite and CI do not depend on Lean. Build output stays in
`.lake/` and is git-ignored.

Scope: these are specifications and oracles, not Spana implementations. Device I/O, drivers,
HTTP and reporting are proven by tests and field runs, not by Lean.
