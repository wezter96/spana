#!/usr/bin/env bash
# The emulator action stops the AVD before the next workflow step. Collect evidence here.
set -euo pipefail
mode=$1
shard=$2
logs=spana-conformance-output/diagnostics
mkdir -p "$logs"

finish() {
  result=$?
  set +e
  if (( result != 0 )); then
    timeout 15 adb shell dumpsys window > "$logs/window.txt"
    timeout 15 adb shell dumpsys activity activities > "$logs/activities.txt"
    timeout 15 adb logcat -d -b all -t 6000 > "$logs/logcat.txt"
    timeout 15 adb exec-out screencap -p > "$logs/screen.png"
  fi
  if [[ $mode == direct ]]; then
    timeout 10 adb shell settings delete global hidden_api_policy
  fi
  exit "$result"
}
trap finish EXIT

# sys.boot_completed can precede PackageManager and the first usable launcher window.
timeout 60 adb wait-for-device
timeout 120 adb shell 'until [ "$(getprop sys.boot_completed)" = 1 ] && pm path android | grep -q package:; do sleep 1; done'
adb shell settings put global device_provisioned 1
adb shell settings put secure user_setup_complete 1
adb shell wm dismiss-keyguard
timeout 60 adb shell am start -W -a android.intent.action.MAIN -c android.intent.category.HOME
timeout 90 adb shell 'until dumpsys window | grep -Ei "m(CurrentFocus|FocusedApp)=.*launcher"; do sleep 1; done'

if [[ $mode == direct ]]; then
  adb shell settings put global hidden_api_policy 1
  driver=(--driver local)
else
  driver=(--driver appium --appium-auto-start)
fi
timeout 18m bun ./dist/cli.js test "${driver[@]}" --platform android \
  --shard "$shard" --config ./conformance.config.ts 2>&1 | tee "$logs/driver.log"
grep -Eq '^<testsuites name="spana" tests="[1-9][0-9]*"' "$SPANA_OUTPUT_DIR/junit-report.xml" || {
  echo "::error::Android $mode $shard produced no results"
  exit 1
}
