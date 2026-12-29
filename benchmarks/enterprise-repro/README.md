# Reproduce the enterprise benchmarks

Use this page to run Spana's benchmarks on your own hardware and to check the numbers we publish. It
does not add new benchmarks. It starts the existing harnesses, records the machine they ran on and
checks their output.

```bash
bun benchmarks/enterprise-repro/run.ts --suite=all --dry-run   # show the plan, start nothing
bun benchmarks/enterprise-repro/run.ts --suite=visual-gpu      # run one suite
bun benchmarks/enterprise-repro/verify.ts                      # check the recorded results
```

`--suite` takes `visual-gpu`, `scale`, `cross-platform` or `all`. The dry run also lists the setup
commands that are still missing on your machine.

`run.ts` writes `.out/run.json` (ignored by git) with the time, CPU, cores, RAM, OS, Bun, Node, Spana
version, commit, uncommitted changes, load average and Blood Browser version. It records no host name
and no user name. It marks a suite as failed when the harness exits with an error, writes no output,
or has a runner that did not pass every flow.

`verify.ts` checks that each median and per-frame time follows from the raw runs, and that every
published row passed all its flows. It cannot prove that the runs happened. For that, run them again.

## Where the published numbers come from

| Benchmark             | Machine                                   | Runtime                 | Browser or device                                    | Recorded   |
| --------------------- | ----------------------------------------- | ----------------------- | ---------------------------------------------------- | ---------- |
| Visual diff           | Apple M4 Pro, 12 cores, macOS 27.3        | Bun 1.5.0               | None                                                 | 2026-12-29 |
| Web, 40 flows (Linux) | Ryzen 9 9950X3D, 32 threads, Ubuntu 26.04 | Bun 1.5.0, Node 22.23.5 | Chrome for Testing 147.0.7727.15                     | 2026-12-21 |
| Web, 40 flows (Mac)   | Apple M4 Pro, 12 cores, macOS 27.3        | Bun 1.5.0, Node 24.20.0 | Chrome 159.0.8154.110                                | 2026-12-21 |
| Electron, 10 flows    | Apple M4 Pro, 12 cores, macOS 27.3        | Bun 1.5.0, Node 24.20.0 | Electron 35.7.5                                      | 2026-12-21 |
| Android, 6 flows      | Apple M4 Pro, 12 cores, macOS 27.3        | Bun 1.5.0, Node 24.20.0 | Android 15 emulator `sokhem35`                       | 2026-12-29 |
| Scale film, 800 flows | Ryzen 9 9950X3D, 16 workers               | Bun                     | Blood Browser 0.1.1, Playwright 1.66.1, Chromium 161 | See below  |
| Bloodwright, 60 tests | Ryzen 7 255, 8 pinned CPUs, container     | Bun, Node               | Blood Browser 0.1.12                                 | 2026-12-29 |

The Android date is for the Spana rows. The WebdriverIO, Argent and Maestro rows were recorded
earlier, so the two sides did not run interleaved.

## Commands

Run `bun install` and `bun run --cwd packages/spana build` first. Every command starts in the
repository root.

### Visual diff

```bash
(cd packages/spana-native && cargo build --release)
bun benchmarks/enterprise-repro/run.ts --suite=visual-gpu
```

Needs Rust. The Metal rows also need macOS on Apple silicon and `swiftc`.

### Scale: 800 flows, 14,640 steps

```bash
(cd benchmarks/playwright-scale && npm install --ignore-scripts --no-package-lock \
  && npx playwright install chromium-headless-shell)
bun packages/spana/dist/cli.js install blood-browser
BENCH_WORKERS=16 BENCH_ROUNDS=3 bun benchmarks/enterprise-repro/run.ts --suite=scale
```

This loads every CPU core for many minutes. Without `BENCH_WORKERS` it runs with 16 and with 32
workers. The Blood Browser version in the output comes from the browser itself (`unknown` if it is not
installed). The Playwright and Chromium versions in that file are fixed labels. They are right for the
commands above (Playwright 1.66.1 installs headless shell 161.0.8219.4). Spana takes the newest headless
shell it finds. If a newer one is installed, the two tools run different browsers.

### Cross-platform

```bash
(cd benchmarks/cross-platform-suite && npm install && node node_modules/electron/install.js)
bun benchmarks/enterprise-repro/run.ts --suite=cross-platform   # web and Electron
```

`--suite=cross-platform` covers web and Electron only. For Android, start an emulator, install the
test app and call Spana directly:

```bash
cd benchmarks/cross-platform-suite
adb install app/apksim-testapp.apk

# Warm Lean Agent: flows share the running app, as WebdriverIO does
BENCH_ANDROID_ENGINE=agent BENCH_ANDROID_WARM=1 bun ../../packages/spana/dist/cli.js test \
  --config ./spana.android.config.mjs --platform android --workers 1

# Cold Lean Agent: a new activity for each flow
BENCH_ANDROID_ENGINE=agent bun ../../packages/spana/dist/cli.js test \
  --config ./spana.android.config.mjs --platform android --workers 1

# Cold Direct UiAutomator2
BENCH_ANDROID_ENGINE=uiautomator2 bun ../../packages/spana/dist/cli.js test \
  --config ./spana.android.config.mjs --platform android --workers 1
```

The test app is not in this repository. Get `apksim-testapp-0.101.0.apk` from the
[apksim 0.101.0 release](https://github.com/aglose/apksim/releases/tag/v0.101.0) and save it as
`benchmarks/cross-platform-suite/app/apksim-testapp.apk`. `node run.mjs --platform android-apksim`
always uses the `apksim` simulator, so it does not reproduce the emulator rows.

### Bloodwright

Spana has no harness for this one. Clone the other project next to Spana and use its own benchmark:

```bash
git clone https://github.com/raihankhan-rk/bloodwright ../bloodwright
```

Then follow that project's benchmark instructions and compare with
[our recorded runs](../bloodwright/README.md). It is third-party code: read its install scripts before
you run them, and use a container without credentials.

## Results

### Android, 6 Compose flows

Median of 3 runs, every flow passed. Raw runs: [`results.json`](../cross-platform-suite/results.json).

| Runner                          | Median    | Runs (ms)                | Isolation                        |
| ------------------------------- | --------- | ------------------------ | -------------------------------- |
| Spana Lean Agent, warm          | 3,313 ms  | 3,313 / 2,824 / 6,758    | Flows share the running app      |
| Spana Lean Agent, cold          | 8,566 ms  | 7,849 / 10,517 / 8,566   | New activity for each flow       |
| Spana Direct UiAutomator2, cold | 10,708 ms | 10,708 / 11,305 / 9,373  | New activity for each flow       |
| WebdriverIO + Appium            | 16,800 ms | 59,503 / 16,800 / 13,341 | One Appium session for all flows |

Compare the warm Spana row with WebdriverIO: both share one app session. The first WebdriverIO run
installs its server on the device, so the median is a warm run. Three runs are few, and they vary by up
to 2.4 times for Spana. The time to start the emulator (90 s) is not included for any runner.

### Visual diff, 100 frame pairs at 1080p

| Path                            | 1% changed | 50% changed |
| ------------------------------- | ---------- | ----------- |
| Rust, all CPU cores             | 12.17 ms   | 34.70 ms    |
| Rust, one frame on one thread   | 0.23 ms    | 2.35 ms     |
| Metal through `diffRgbaBatch()` | 3239.33 ms | 4497.71 ms  |
| Metal and Rust, warm helper     | 3898.49 ms | 3035.09 ms  |

Rust is the fast path today. The Metal kernel alone is quick (6.71 ms for 100 frames at 1%), but the
API sends frames to it through temporary files. See
[the visual diff benchmark](../visual-gpu/README.md).

## What these commands do not reproduce

- **The 4.49 s in the scale film.** `playwright-scale/run.ts` runs the normal Spana CLI on the Blood
  Browser and Chromium you have installed. The film shows single runs of an experimental native runner
  on Blood Browser 0.1.1, with a fresh context and a screenshot at every step (Playwright: 44.35 s).
  That runner is not what `run.ts` starts. Expect different numbers, and do not use the film's ratio
  as the result of this command.
- **The Bloodwright comparison** without the external repository. It is not part of `--suite=all`.
- **The exact milliseconds.** Browser versions, load and CPU change them. Compare ratios from runs on
  one machine, recorded close together.
- **iOS and `apksim`.** They need extra tools. See the
  [cross-platform suite](../cross-platform-suite/README.md).
