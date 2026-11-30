#!/usr/bin/env sh
# Run a command under the shared browser-benchmark lock (/tmp/spana-bench.lock), so spana's
# browser tests never overlap a benchmark, a canary or another session's browser run on the same
# host. `-o` closes the lock fd in the command, so a browser that outlives it cannot keep the lock.
# Without flock (stock macOS) the command runs unlocked.
LOCK="${SPANA_BENCH_LOCK:-/tmp/spana-bench.lock}"
if command -v flock >/dev/null 2>&1; then
  exec flock -o "$LOCK" "$@"
fi
echo "with-bench-lock: flock not found, running without $LOCK" >&2
exec "$@"
