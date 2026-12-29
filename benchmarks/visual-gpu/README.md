# Visual diff benchmark

How long does Spana need to compare 100 pairs of 1080p RGBA frames? This benchmark times the public
API (`diffRgbaBatch()` and `diffRgbaBatchAsync()` from `spana-test`) and, apart from it, the Metal
kernel alone.

**Result: Rust CPU SIMD is the default (`diffRgbaBatch()`).** The Metal kernel is fast alone,
but the experimental Metal helper hands frames over through temporary files (`preferGpu: true` or
`SPANA_GPU_DIFF=1`), which costs far more than the kernel saves.

## Public API, 100 frame pairs

Apple M4 Pro (12 cores, 48 GB), macOS 27.3, Bun 1.5.0, Spana 0.46.0, commit `cef7509`, recorded
2026-12-29. Median of 5 rounds. Raw values: [`results.json`](./results.json).

| Path                | Changed pixels | Median     | Per frame |
| ------------------- | -------------- | ---------- | --------- |
| `rust-mt-simd`      | 1%             | 12.17 ms   | 0.122 ms  |
| `rust-single-frame` | 1%             | 0.23 ms    | 0.228 ms  |
| `metal-sync`        | 1%             | 3239.33 ms | 32.393 ms |
| `hybrid-async`      | 1%             | 3898.49 ms | 38.985 ms |
| `rust-mt-simd`      | 50%            | 34.70 ms   | 0.347 ms  |
| `rust-single-frame` | 50%            | 2.35 ms    | 2.348 ms  |
| `metal-sync`        | 50%            | 4497.71 ms | 44.977 ms |
| `hybrid-async`      | 50%            | 3035.09 ms | 30.351 ms |

- `rust-mt-simd`: `diffRgbaBatch(frames)` (default), all CPU cores.
- `rust-single-frame`: one frame pair, one thread.
- `metal-sync`: `diffRgbaBatch(frames, { preferGpu: true })`. It starts the helper and compiles the
  shader on each call.
- `hybrid-async`: `diffRgbaBatchAsync(frames, { preferGpu: true })`. A warm Metal helper takes 75%
  of the frames and Rust takes the rest.

The two Metal paths write about 1.66 GB of temporary files per call, so they measure the disk more
than the GPU. Their rounds differ a lot: `metal-sync` at 1% ran from 779 ms to 6,803 ms. Read them as
"seconds, not milliseconds". Do not use them to compare `metal-sync` with `hybrid-async`.

## Metal kernel alone

The helper's own `bench` command. The frames are already in GPU memory, so there is no file copy, no
process start and no shader compilation. You cannot get these times through the public API today.

| Frames | Changed pixels | Median  | Per frame |
| ------ | -------------- | ------- | --------- |
| 64     | 1%             | 4.33 ms | 0.068 ms  |
| 100    | 1%             | 6.71 ms | 0.067 ms  |
| 64     | 50%            | 4.33 ms | 0.068 ms  |
| 100    | 50%            | 6.60 ms | 0.066 ms  |

## 1% and 50% changed pixels

- **Rust depends on the diff.** It skips 64-byte blocks that are equal, so 50% changed pixels takes
  about 3 times as long as 1%.
- **The Metal kernel does not.** It reads every pixel. In this run 1% and 50% took the same time. Its
  times vary more when the machine is busy.

## Compared with earlier numbers

| Source            | Claim                                             | What it timed    |
| ----------------- | ------------------------------------------------- | ---------------- |
| Changelog, 0.46.0 | 64 frames in `4.75 ms`, `0.074 ms` per frame      | Kernel only, ~1% |
| Repository README | 64 frames in 4.95 ms with half the pixels changed | Kernel only, 50% |

This run repeats both: 64 frames take 4.33 ms at 1% and at 50%. The small difference is normal between
runs. But neither earlier number includes the file copy, so neither shows what a caller of
`diffRgbaBatch()` waits for.

The README also says "Metal 4". The helper uses the standard Metal compute API and no Metal 4 calls.

## Run it

```bash
bun install
(cd packages/spana-native && cargo build --release)
bun benchmarks/visual-gpu/bench.ts            # writes results.json here
bun benchmarks/visual-gpu/bench.ts --out /tmp/visual-gpu.json --rounds 3
```

It needs macOS on Apple silicon, Rust, and `swiftc` from the Xcode command line tools. It compiles
the Metal helper to a temporary folder. Set `SPANA_GPU_DIFF_BIN` to use your own build. Keep about
4 GB of disk space free.

The run stops with an error if a path falls back to another backend, or if a backend counts a wrong
number of changed pixels. So each row is the backend it names, with a correct result.

## Limits

- One machine. The load average was about 5 when the run started, so the machine was not idle.
- The frames are synthetic: each has one continuous block of changed pixels. Scattered changes leave
  Rust fewer equal blocks to skip, so it gets slower.
- `toMatchScreenshot()` does not use this batch API. These numbers say nothing about its speed.
- The npm package ships the Metal helper as Swift source, not as a binary. Without a compiled helper,
  Spana uses Rust.
