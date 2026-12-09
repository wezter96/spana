#!/usr/bin/env sh
# Nightly mutation run (cron on jarvis-linux): update a clean clone to origin/main, run Stryker
# under the bench lock, and append the score to a log. The HTML report stays in packages/spana/reports/mutation/.
# Usage: scripts/mutation-nightly.sh [clone-dir]   (default: ~/spana-mutation)
set -eu
# Wrapped in main: sh reads the whole function first, so the reset below can rewrite this file safely.
main() {
  DIR="${1:-$HOME/spana-mutation}"
  export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"
  [ -d "$DIR/.git" ] || git clone -q https://github.com/wezter96/spana.git "$DIR"
  cd "$DIR"
  git fetch -q origin main
  git reset -q --hard origin/main
  bun install --frozen-lockfile >/dev/null
  cd packages/spana && mkdir -p reports
  sh ../../scripts/with-bench-lock.sh bun run mutation >reports/mutation-run.log 2>&1 || true
  SCORE=$(grep -E "^All files" reports/mutation-run.log | awk -F'|' '{gsub(/ /,"",$2); print $2}')
  echo "$(date -u +%FT%TZ) $(git rev-parse --short HEAD) mutation-score=${SCORE:-FAILED}"
}
main "$@"
