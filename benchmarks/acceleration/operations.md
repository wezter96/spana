# Avoiding repeated work in Spana

These are local Bun 1.4.5 measurements on Apple silicon. The timings cover different operations and cannot be multiplied.

## Repeated setup

Run `bun run --cwd packages/spana build` and then `bun benchmarks/acceleration/setup.ts --extended`.
The loopback app simulates 500 ms of server work on each setup request. One Chromium CDP worker runs all 48 flows using hot-cache isolation, alternating between two identities. Each flow checks its HttpOnly cookie through the server, local and session storage, absence of prior mutations, and the result of a button click. A four-flow negative control runs both ways and requires every broken button assertion to fail.

| Strategy                                      | Setup requests | Two CLI wall times |
| --------------------------------------------- | -------------: | -----------------: |
| Repeat setup                                  |             48 | 26.358 s, 26.347 s |
| Use app.snapshot per identity with validation |              2 |   3.372 s, 3.378 s |

The 7.8× ratio compares two ways of writing the same checks. Snapshot reuse was already available. On the preceding revision the corresponding times were 26.557 and 26.394 s versus 3.726 and 3.436 s. Two samples per arm are insufficient to establish a smaller version-to-version change. The new implementation captures the URL with storage, reads independent driver state concurrently and reserves the snapshot key before setup. Use separate keys for different identities. A browser snapshot cannot reset server state.

## Screenshot assertions

Run `bun packages/spana/scripts/benchmark-visual-cache.ts`. After one warmup, the median of nine comparisons of the same two 1920 × 1080 PNGs was 25.466 ms directly and 0.052 ms cached with JavaScript, or 2.595 ms and 0.024 ms with the local Rust release library. Both inputs are solid colors apart from a 100 × 100 change. These small compressed images are cheap to hash. The benchmark excludes capture, masks, and file reads. Unique images still require comparison.

Only successful comparisons are cached, up to 256 per process. Matching depends on the bytes of both images and the comparison settings. The benchmark tightens the tolerance and requires a failure with a diff. For concurrent comparisons set `visualRegression.comparisonWorkers` to 1–8. The default 0 compares inline. Worker startup and copying may outweigh the benefit on small runs.

## Device reads

The hierarchy cache test starts 20 concurrent requests with the same driver and parser and checks for one dump and one parse. A second test completes a pre-mutation dump after its replacement and verifies that the replacement stays cached. These are request counts from a controlled driver, without a physical-device timing claim. Setting `hierarchyCacheTtl` to zero disables reuse.
