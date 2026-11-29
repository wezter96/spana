# Handoff — client canary, stable release CI, Playwright parity (branch `wip/canary-ci-parity`)

Stopped mid-task because jarvis-linux and minipc go offline. Nothing was released, tagged or merged;
`main` is untouched (still `df7a242`, 0.25.0). Version in `packages/spana/package.json` is still
`0.25.0`; the 0.26.0 CHANGELOG section is a draft.

## Commits on this branch (on top of `df7a242`)

| commit    | part | what                                                                                                                                                                                                                                                                            |
| --------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `d852cc0` | 1    | client canary: `scripts/canary/{run,lib,verify,clients}.ts`, `scripts/release-tag.ts`, `scripts/canary/allowed_signers`, `canary-gate` job in `release.yml`, `RELEASING.md`, root scripts `canary` / `canary:verify` / `release:tag`                                            |
| `6574d0c` | 2    | #11e popup body race fix, Playwright-engine idle-tracker race fix, every `expect(promise).rejects/.resolves` replaced by `rejectionOf()` + a guard test                                                                                                                         |
| `774e4aa` | 3    | uploadFile on label/wrapper/button (file chooser), scroll-to-unobscure inside the nearest scroll container first, `byRole({checked,selected,expanded,disabled})`, `app.$eval/$$eval`, URL predicates, `**` glob fix, key combos; tests in `v0260-client-parity.browser.test.ts` |
| last      | 1+2  | warm-browser launch lock (outreach failure), readable WebSocket connect errors, canary client fixes (lingo seed env, outreach skips `funnel.flow.ts`, wez summary), `dirtyPaths` fix, README/CHANGELOG drafts, this file                                                        |

## Verified

- Gates on the last commit: `bun run lint` 0, `CI=1 bun run check-types` 0. The full `bun run test` was
  last run green on `774e4aa` (stress runs below); the warm-lock commit was only run as its own file.
- Part 3: `v0260-client-parity.browser.test.ts` 22/22 on Direct CDP + Playwright. The popover test
  (3b) fails on the old `scrollToUnobscure` ("Item 4" gone after the page scrolled) and passes now.
- #11e alone: 15/15 after the fix (it failed 1/25 before). v017 mega-test 3/3 on 4 cores.
- Warm-launch lock: `src/runtime/warm-launch-lock.browser.test.ts` (5 processes start together) fails
  2/2 on the old code, passed 3/3 with the fix (that run was before the test moved its process
  start into `beforeAll` for `no-cold-start-in-test`; re-run it once).
- bun's `.rejects` blocks: `expect(p).rejects.toThrow()` returns only after `p` settles (measured:
  300 ms synchronous) — it spins a nested event loop in the test frame.
- Canary on 0.25.0 (all four clients, `--allow-dirty --no-build`, 862 s): **bolagy PASS** (48/49, 1
  skipped, suite 71 s, 259 s with stack + build), **wez PASS** (297 checks, 187 s incl. vite build),
  **wez-outreach FAIL** (groups 4–5 could not connect: the warm-browser race, now fixed in spana),
  **lingo FAIL** at seed (missing auth env, now fixed in `clients.ts`). Neither fix re-run yet.
- Release path refuses without a result: `bun run canary:verify` → "no canary result for v0.25.0
  … refusing to release" (exit 1); `release:tag --dry-run` refuses a dirty tree.

## Stress loop (20 × full suite, `taskset -c 0-3`, under the bench lock)

`stress.sh` (copy below) on `774e4aa`, interrupted after 7 runs: 5 green, 2 red, while my own canary
ran unlocked steps (vite builds, installs) on the same cores — so partly self-inflicted load:

- run 1: `v0.13.0 … byLabel, byRole('list'), … cached axe` (5 s timeout), `v0.16.0 … 2.9 … P3 quick
wins` (OOPIF click: "Expected OOPIF Clicked but got OOPIF Action"), `0.21.0 … route change the main
frame still answers first (2.39)` (fill went into the iframe's input: the main input renders 500 ms
  after the click, the main-frame slice expired under load).
- run 4: `0.21.0 … tap and a focus inside a same-site cross-origin iframe below the fold act at once
(1.32)` — see the open bug.

Run the loop on the Mac without other load first (the done-criterion is 20 green in a row); then
optionally pinned to 4 cores like a GitHub runner.

```sh
for i in $(seq 1 20); do bun run test > /tmp/stress-$i.log 2>&1; echo "run $i rc=$? $(grep -E '^ *[0-9]+ (pass|fail)$' /tmp/stress-$i.log | tr -s ' ' | tr '\n' ' ') $(grep '^(fail)' /tmp/stress-$i.log | cut -c1-140 | tr '\n' '|')"; done
```

## Open bug: framed tap in a same-site iframe below the fold (test 1.32) — clicked = 0

`src/drivers/v0210-client-feedback.browser.test.ts`, "a tap and a focus inside a same-site
cross-origin iframe below the fold act at once (1.32)" (page `/frame-below-xo`: `a.localhost` page,
`b.localhost` iframe after a 200vh spacer). Also failed the 0.21.0 release run in CI. Locally 1/30
alone on 4 cores, 1/7 in the loop.

What I learned:

- The tap returns success in ~90 ms but the iframe's `window.clicked` stays 0: the click went
  somewhere else, and no tap-guard miss was reported.
- `a.localhost` / `b.localhost` are same-site, so the iframe is **not** an OOPIF: there is no child
  session, and `CdpDomChannel.applyChildOffset`'s 2-rAF compositor sync (0.25, `compositorSyncNeeded`,
  `frameLayoutChangedAt`, `cdp-client.ts` ~1235 and ~2104) never runs for it.
- `waitForSelectorOnce` (`cdp-client.ts` ~2075) calls `revealFrameElement`, which scrolls the main
  page to bring the iframe into view, then the click point is computed and clicked. The likely race:
  the click is dispatched before the main frame painted after that scroll, so the browser's hit
  test still uses the pre-scroll layer positions.
- Fix to try first: when `revealFrameElement` (or the follow-up `scrollIntoView`) actually scrolled
  and the frame is not an OOPIF, wait 2 animation frames in the **main** frame before resolving the
  click point (`evaluateOnSessionWithTimeout(undefined, "new Promise(r => requestAnimationFrame(() =>
requestAnimationFrame(r)))", 1000)`), mirroring the OOPIF sync. Then loop that test 50× pinned to
  4 cores; it must reach 0 failures. Also check why the tap guard did not flag the miss.

The other three run-1 failures (2.39 main-frame slice, the v0.16 OOPIF click, the v0.13 mega-test
timeout) need the same treatment once the machine is quiet: reproduce alone in a loop, then fix.
Mega-tests that do 20+ steps in one 5 s test are a CI risk by themselves (no raising timeouts:
split them per feature if they stay near the budget).

## Remaining steps

1. (any machine) Re-run `warm-launch-lock.browser.test.ts` and the full suite on this branch.
2. (any machine) Fix the 1.32 framed-tap race (above) and the other stress failures; reach 20 green
   full-suite runs in a row; commit.
3. **(jarvis)** Canary on this branch: `bun run canary --allow-dirty --no-build --only=wez-outreach-studio,lingo-web`
   to confirm the two fixed clients, then a full clean run (`bun run canary` on a committed tree).
   Needs everything listed under "jarvis-only" below.
4. **(jarvis)** Regression demo: worktree `~/.cache/spana-canary/demo`, local branch
   `canary-demo/byrole-017-regression` (commit `677f729`, **never push**) reverts `isSpacedNameChild`
   to the 0.17 rule. Rebase it onto the final commit, `bun install`, run
   `bun scripts/canary/run.ts --only=bolagy` from that worktree: bolagy's `admin.flow.ts:108`
   (`getByRole("button", { name: "${carls} Join as support" })`, a flex button of spans) must fail.
   Then the clean build passes (step 3).
5. Bump `packages/spana/package.json` to 0.26.0, finish the CHANGELOG (drop/adjust anything not
   landed, add the warm-launch fix), merge to `main` (`git pull --ff-only` first — another session
   pushes to main), push.
6. **(jarvis, or a host whose key is in `scripts/canary/allowed_signers`)** `bun run canary` on that
   commit → `bun run release:tag` → `gh run watch` (the `canary-gate` job verifies the signed result
   before `build-native`/`publish`) → `npm view spana-test version`.

## jarvis-only (the canary cannot run on the Mac as-is)

- Client checkouts: `~/repos/monotirith` (`origin/main`), `~/wez-outreach` (**local branch
  `feat/spana-e2e`, not pushed**), `~/repos/lingo` (`origin/master`), `~/repos/wez` (`origin/main`).
  Paths are in `scripts/canary/clients.ts`.
- Services: Docker with `monotirith-test-pg` (postgres:19) and the `livekit/livekit-server:v1.13.11`
  image for Bolagy's `journey.test.ts`; `lingo-postgres` on 5433 (a database per run is created,
  migrated, seeded and dropped); wrangler for outreach; Playwright Chromium + headless shell in
  `~/.cache/ms-playwright`.
- Canary worktrees/caches: `~/.cache/spana-canary/{worktrees,runs,spana,stress,demo}`.
- Signing key: `~/.config/spana-canary/signing_key` (public half in `scripts/canary/allowed_signers`).
  To release from another host, add that host's key there in a reviewed commit (RELEASING.md).
- `/tmp/spana-bench.lock` is shared with other sessions' benchmarks on jarvis.
