# Handoff — client canary, stable release CI, Playwright parity (branch `wip/canary-ci-parity`)

Stopped mid-task because jarvis-linux and minipc go offline. The Mac session below fixed the stress
failures; the jarvis steps are still open. Nothing was released, tagged or merged;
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

## Mac session (2026-11-29): stress failures fixed

Repro tool: 8 `bun test <file> -t <name> --rerun-each=N` processes at once (load like a 4-core
runner). Not usable for files with fixed ports (v013: they collide with each other).

| failure                                                                           | cause                                                                                                                                                                                                                                                                                                                                                                                                                                               | fix                                                                                                                                                                                                                                                                                                                                                                                                                        | old → new                                                           |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| 1.32 framed tap, clicked = 0 (`0af4670`)                                          | **The b.localhost iframe IS an OOPIF** (it has a child session; the earlier "not an OOPIF" was wrong). The scroll was done long before the press; the press went to the parent's `<iframe>` element (DIAG: `pointerdown … target IFRAME`): the browser's hit test still had the frame at its old place. The OOPIF 2-rAF sync already ran. The tap guard never armed: its arm script runs in the top document and cannot reach a cross-origin frame. | For a framed tap whose target the top document cannot reach, arm a guard in the top document: any trusted press there is a miss → stop it, retry (`FRAME_TAP_MISS_GUARD_SCRIPT`, `dom-channel.ts`). New test "a framed tap whose press lands on the parent page retries into the frame" fails on old code. A 2-rAF wait in the main frame, and one inside the frame, did **not** fix it (1/2400, 4/2400) and were dropped. | 3/1200 → 0/4800; 5 misses caught and retried, all landed            |
| v0.16 "OOPIF Clicked"                                                             | same as 1.32                                                                                                                                                                                                                                                                                                                                                                                                                                        | same                                                                                                                                                                                                                                                                                                                                                                                                                       | 1/480 → 0/960                                                       |
| 2.39 fill went to an empty input (`4bd39a9`)                                      | Test page race: the 2nd click's render timer was never cancelled; it added the input, fill typed, then the 3rd click's render replaced it.                                                                                                                                                                                                                                                                                                          | `/oopif-spa` cancels the pending render on a new click (as a router does).                                                                                                                                                                                                                                                                                                                                                 | 43/160 → 0/400                                                      |
| appium-server "exited early with code 1" (`748551e`, new in stress run 13)        | `findFreePort` closes its probe before the child listens; a client socket took the port ("Is port N in use?").                                                                                                                                                                                                                                                                                                                                      | Retry on a new port (3×) when the exit output says the port is in use; listen on `close` so the output is read. New test with a fake that is busy once.                                                                                                                                                                                                                                                                    | 1/300 alone, 3/1500 under load → new test passes; old code fails it |
| warm-launch-lock "all connect" / 2 pids (`88de8e7`, stress loop 2 runs 3, 11, 18) | The holder creates the lock file ("wx"), then writes its pid. A waiter reading in between got "" → pid 0 → "holder dead": it deleted the live lock and launched a 2nd browser; registering that killed the 1st (others then saw ECONNRESET / could not connect).                                                                                                                                                                                    | An empty lock is stale only by age. New test in `daemon-manager.test.ts` (empty lock, future mtime) fails on the old code. Not fixed, rarer: two waiters that both see a really dead holder can both `rmSync` and one can delete the other's fresh lock.                                                                                                                                                                   | 3/100 (4 copies at once) → 0/200                                    |
| 3.35 "probeLeft is not a function" (`49c3ac9`, stress loop 3 runs 18–20)          | `openLink` returns at DOMContentLoaded (by design); the cross-origin iframe could still show its initial empty document. It began to fail when the disk was almost full (loads got slower), then failed 10/10 alone.                                                                                                                                                                                                                                | The test calls `app.waitForLoadState("load")` before the probes.                                                                                                                                                                                                                                                                                                                                                           | 267/320 → 0/320                                                     |
| v0.13 mega-test 5 s timeout                                                       | not reproduced: 40/40 under 10× `yes` load, median 0.6 s, max 0.72 s. The jarvis run was under the canary's own load.                                                                                                                                                                                                                                                                                                                               | none                                                                                                                                                                                                                                                                                                                                                                                                                       | —                                                                   |

Stress loops (`bun run test` × 20, Mac, 12 cores, none of my other jobs running; other sessions on the Mac were busy during loop 4; 883–885 tests):

- loop 1 on `4bd39a9`: 19/20 green; run 13 = the Appium port race (fixed in `748551e`).
- loop 2 on `748551e`: 17/20 green; runs 3, 11, 18 = the warm-launch-lock race (fixed in `88de8e7`).
- loop 3 on `88de8e7`: 17/20 green; runs 18–20 = 3.35 (fixed in `49c3ac9`), and in run 20 also
  ENOSPC: the Mac disk was full (1.1 GB free). I removed 614 leaked `spana-cdp-*` Chrome profiles
  (701 MB) from `$TMPDIR`. Note: a Chromium from another session (`/tmp/spana-cdp-JXYdA3`, pid 44351) is still running; I left it.
- loop 4 on `49c3ac9`: **17/20 green; runs 11–20 green in a row.** Failures, not fixed (not
  reproduced on purpose; the Mac had load average ~7 from other work and 0.4–2.2 GB free disk):
  - runs 1 and 10: the shared browser died mid-run ("CDP error: Session with given id not found",
    "WebSocket … Failed to connect"), then every later test on it failed (4 and 14 fails). No
    Chrome crash report in `~/Library/Logs/DiagnosticReports`. Loop 3 ran the same spana code with
    17 clean runs. Suspect disk/memory pressure; re-check on a quiet host with free disk.
  - run 7: `v0221-sokhem-feedback.browser.test.ts:98` — "a failure on a 40,000-element page fails
    fast on the Playwright engine": no `failed-hierarchy` attachment (capture budget under load?).
- Each full run leaks 3 `spana-cdp-*` Chrome profiles in `$TMPDIR` (about 1 MB each). Not fixed.

## Remaining steps

1. Done on the Mac: the stress fixes above (`0af4670` … `49c3ac9`); lint 0, `CI=1 check-types` 0.
2. Not done: 20 green in a row. Re-run the loop on a quiet host with free disk (or pinned to 4 cores
   with `taskset -c 0-3` on Linux); if the browser-death cascade or the 40,000-element capture
   repeats, debug them. Optional: stop the profile leak.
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
