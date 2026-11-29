# Releasing spana-test

A release is a `v<version>` tag on `main`. Pushing the tag runs
[`release.yml`](.github/workflows/release.yml), which publishes to npm through trusted
publishing (OIDC + provenance, no token). **Nothing is published unless the client canary passed
for exactly the sources being tagged.**

## Why a client canary

spana's own suite missed two regressions that broke real client suites: 0.17.0 (`byRole` names
built from several flex children lost their spaces) and 0.18.0 (a click inside a modal `<dialog>`
became a fatal hit-test failure). Both showed up within minutes in the client repos. The canary
runs a fixed subset of those suites against the packed release candidate before every release.

## The steps

```sh
git pull --ff-only
# 1. bump packages/spana/package.json, add the "## <version>" section to packages/spana/CHANGELOG.md
git commit -am "release: spana-test v<version> — …"
# 2. run the canary on that commit (≈15 min; waits for /tmp/spana-bench.lock around browser runs)
bun run canary
# 3. commit the signed result, tag v<version>, push main + tag atomically
bun run release:tag
gh run watch            # release.yml re-verifies the result, then builds and publishes
npm view spana-test version
```

`bun run release:tag --dry-run` only checks. If `main` moved (another session pushed), rebase and run
the canary again: a result is bound to the sources, not to a branch.

## What the canary does (`scripts/canary/`)

1. Refuses a dirty tree (`--allow-dirty` runs anyway but the result is never releasable).
2. Builds Studio and spana-test and packs the candidate with `npm pack`, exactly what
   `npm publish` uploads.
3. For each client in [`scripts/canary/clients.ts`](scripts/canary/clients.ts): fetches the client
   repo, checks the ref out into its own worktree under `~/.cache/spana-canary/worktrees/<client>`
   (detached, `git clean`ed; ignored build caches and `node_modules` are kept for speed), runs
   `bun install --frozen-lockfile`, and points each consumer's `node_modules/spana-test` at a
   private copy of the candidate. The copy sits in a store-like directory whose siblings are the
   old entry's peer dependencies, so bun's global link store is never written to. Every consumer
   must then resolve the candidate (checked through a marker file) before its suite runs.
4. Runs the client's subset in its own process group under GNU `timeout`; browser steps take the
   shared bench lock. Logs go to `~/.cache/spana-canary/runs/<run>/`.
5. Writes `result.json` (version, git sha, source digest, tarball sha512, per-client sha, status,
   summary and duration, host, timestamps). When every client passed on a clean tree, it is copied to
   `release/canary/v<version>.json` and signed with `ssh-keygen -Y sign` (namespace
   `spana-canary`) as `v<version>.json.sig`.

The **source digest** is a sha256 over `git ls-tree -r HEAD` without `release/canary/`, so committing
the result (or the tag commit) does not change what it vouches for, while any other change does.

| Client                | Ref                    | Subset                                                                                                                              | Covers                                                             |
| --------------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `bolagy` (monotirith) | `origin/main`          | 18 flow files through `apps/bolagy/test/journey.test.ts` (Postgres, LiveKit, api/web/workers, fakes)                                | role names, modal dialogs, popovers, uploads, chat streams         |
| `wez-outreach-studio` | local `feat/spana-e2e` | 24 of the 25 `apps/studio` flows (not `funnel.flow.ts`: its Astro site build hangs on jarvis), no retries                           | role names, native dialogs, OOPIF iframes, forms                   |
| `lingo-web`           | `origin/master`        | `spana test --project chromium`, 1 worker (lingo's default), on a fresh database per run (created, migrated, seeded, dropped)       | role names, dialogs, uploads, a11y (axe), storage state            |
| `wez`                 | `origin/main`          | `e2e/run.sh` over 6 specs on one stack (25-attachments, 38-agents-queue, 50-settings, 77-memory, 79-memory-history, 81-crew-import) | the low-level CDP API, uploads, role names, modals, native dialogs |

A client can be marked `required: false` while its suite is broken for reasons unrelated to spana;
say why in `clients.ts`, and turn it back on as soon as it is fixed.

## The gate

[`scripts/canary/verify.ts`](scripts/canary/verify.ts) (also `bun run canary:verify`) passes only
when `release/canary/v<version>.json` exists, its signature verifies against
[`scripts/canary/allowed_signers`](scripts/canary/allowed_signers), its status is `pass`, it ran on a
clean tree, every required client passed, and its source digest equals the digest of the commit
being released. `release:tag` runs it before tagging and the `canary-gate` job of `release.yml` runs
it before anything is built or published — including manual `workflow_dispatch` runs.

## The signing key

The canary host (jarvis-linux) signs with `~/.config/spana-canary/signing_key` (override with
`--key=<path>` or `SPANA_CANARY_KEY`). To let another host run release canaries, generate a key
there (`ssh-keygen -t ed25519 -N "" -f ~/.config/spana-canary/signing_key`) and add a line
`spana-canary namespaces="spana-canary" <public key>` to `scripts/canary/allowed_signers` in a
reviewed commit.

## Useful flags

```sh
bun run canary --only=bolagy,wez   # a subset (never releasable)
bun run canary --setup-only        # worktrees + candidate install only
bun run canary --no-build          # reuse packages/spana/dist (never releasable)
bun run canary --no-lock           # skip /tmp/spana-bench.lock (do not use on a shared host)
```
