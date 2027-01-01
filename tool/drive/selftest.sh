#!/bin/bash
# selftest.sh [device id]
#
# Proves drive.mjs against this repo's test_app on a simulator: starts the app, walks it
# (dump, tap by text, tap by key, type, a new page and back, two pictures) and checks
# what the screen says after each step. Ends "drive selftest passed" and exit 0, or says
# which step failed. Needs a booted simulator (name it when several are booted) and
# Flutter. Pictures and the run log go to build/drive-selftest/. The app is stopped at
# the end, whatever happened.
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
out="$repo/build/drive-selftest"
port="${DRIVE_PORT:-50177}"
mkdir -p "$out"; rm -f "$out"/*.png "$out/run.log"
export DRIVE_LOG="$out/run.log"
drive() { node "$here/drive.mjs" "$@"; }
fail() { echo "drive selftest FAILED: $1"; exit 1; }

device="${1:-}"
if [ -z "$device" ]; then
  booted=$(xcrun simctl list devices booted | grep -c "(Booted)")
  [ "$booted" = 1 ] || fail "$booted simulators are booted: boot one, or name the device id"
  device=$(xcrun simctl list devices booted | sed -n 's/.*(\([0-9A-F-]\{36\}\)) (Booted).*/\1/p' | head -1)
fi

cd "$repo/test_app" || fail "no test_app"
# The test app is kept without its platform folders (they are git-ignored): make the
# iPhone one the first time.
[ -d ios ] || flutter create --platforms=ios --project-name test_app . > "$out/create.log" 2>&1 \
  || { tail -20 "$out/create.log"; fail "could not make the test app's ios folder"; }
flutter run -d "$device" --debug --vm-service-port="$port" --disable-service-auth-codes > "$DRIVE_LOG" 2>&1 &
run_pid=$!
trap 'kill "$run_pid" 2>/dev/null; wait "$run_pid" 2>/dev/null' EXIT

for _ in $(seq 1 180); do
  grep -q "VM Service.*available at" "$DRIVE_LOG" && break
  kill -0 "$run_pid" 2>/dev/null || { tail -20 "$DRIVE_LOG"; fail "flutter run ended before the app started"; }
  sleep 2
done
grep -q "VM Service.*available at" "$DRIVE_LOG" || fail "the app did not start in six minutes"
sleep 3

expect() { # expect <regex> <what>
  drive dump "$1" | grep -q . || { drive dump; fail "$2"; }
}

drive dump > "$out/first-dump.txt" || fail "dump"
expect '^Home Page$' "the home page is not on screen"
drive shot "$out/before.png" || fail "shot before"
expect '^Counter: 0$' "the counter does not start at 0"
drive tap '^Increment$' || fail "tap by text"
expect '^Counter: 1$' "a tap by text did not reach the button"
drive key increment_button || fail "tap by key"
expect '^Counter: 2$' "a tap by key did not reach the button"
drive key search_field , type "drive selftest" || fail "type"
expect '^EDIT\[drive selftest\]' "the typed text is not in the field"
expect '^CHECK\[true\]$' "the checkbox is not in the dump"
drive texts '^Counter' | grep -q '"t":"Counter: 2"' || fail "texts is not the dump as JSON"
drive tap '^Go to Detail$' || fail "open the detail page"
expect '^Detail Page$' "the detail page did not open"
expect '^TIP\[Back\]$' "the back button's tooltip is not in the dump"
# The home page is still in the app, under this one: its button must not be tapped.
drive key increment_button > "$out/under.txt"; [ $? = 1 ] && grep -q "^NOT FOUND key increment_button" "$out/under.txt" || fail "a key under another page was tapped"
drive back || fail "back"
expect '^Home Page$' "back did not return to the home page"
expect '^Counter: 2$' "the counter changed while the home page was under another"
drive back > "$out/root.txt"; [ $? = 1 ] || { cat "$out/root.txt"; fail "back on the first page did not end with exit 1"; }
drive shot "$out/after.png" || fail "shot after"
drive simshot "$out/sim.png" "$device" || fail "simulator picture"
drive tap '^No such button$' > "$out/miss.txt"; [ $? = 1 ] && grep -q "^NOT FOUND" "$out/miss.txt" || fail "a missing text did not end with NOT FOUND and exit 1"
[ -s "$out/before.png" ] && [ -s "$out/after.png" ] && [ -s "$out/sim.png" ] || fail "a picture is empty"

echo "pictures: $out/before.png $out/after.png"
echo "drive selftest passed"
