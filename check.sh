#!/usr/bin/env bash
# check.sh — one command to verify Strom on Linux or macOS.
#
#   bash check.sh              everything below
#   bash check.sh --no-race    without the (slow) race detector run
#   bash check.sh --no-smoke   without scripts/smoke.py (browser smoke suite)
#
# Steps: shell syntax of every script, go vet (host and darwin/arm64),
# go test ./... (normal and with a symlinked TMPDIR like macOS), go test -race
# for internal/mind, internal/ai, internal/fsapi, go build, scripts/smoke.py
# and scripts/mcp_smoke.py (the browser smoke only when python3 + playwright
# exist; otherwise "skipped"). Nothing here touches your real Strom data: the
# Go tests and both smoke scripts use temporary folders of their own.
#
# Result: "N passed, M failed, K skipped". A skipped step did not run and is
# never counted as passed. Exit status is non-zero if anything failed.
#
# Environment (for trying a step on a small scope):
#   CHECK_GO_PKGS    packages for vet/test/build (default ./...)
#   CHECK_RACE_PKGS  packages for the race run (default the three above)
#   CHECK_TEST_FLAGS extra flags for go test (e.g. "-p 1")
set -u
cd "$(dirname "$0")"
ROOT="$(pwd)"

RACE=1; SMOKE=1
for a in "$@"; do
  case "$a" in
    --no-race)  RACE=0 ;;
    --no-smoke) SMOKE=0 ;;
    -h|--help)  sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "Unknown option: $a (try --help)" >&2; exit 2 ;;
  esac
done

PKGS="${CHECK_GO_PKGS:-./...}"
RACE_PKGS="${CHECK_RACE_PKGS:-./internal/mind ./internal/ai ./internal/fsapi}"
TEST_FLAGS="${CHECK_TEST_FLAGS:-}"
GO="${GO:-go}"
PY="python3"; [ -x /usr/bin/python3 ] && [ "$(uname -s)" = "Darwin" ] && PY="/usr/bin/python3"
TMPBASE="${TMPDIR:-/tmp}"; TMPBASE="${TMPBASE%/}" # macOS' TMPDIR ends in "/": no "//" in test paths
WORK="$(mktemp -d "${TMPBASE:-/tmp}/strom-checksh.XXXXXX")" || exit 2
trap 'rm -rf "$WORK"' EXIT
PASS=0; FAIL=0; SKIP=0

ok()   { PASS=$((PASS+1)); echo "  PASS  $1"; }
bad()  { FAIL=$((FAIL+1)); echo "  FAIL  $1"; }
skip() { SKIP=$((SKIP+1)); echo "  SKIP  $1${2:+ — $2}"; }
tailof() { sed 's/^/        /' < "$1" | tail -n "${2:-25}"; }
# step NAME LOGFILE command... : runs, PASS or FAIL with the end of the log
step() {
  local name="$1" log="$2"; shift 2
  if "$@" > "$log" 2>&1; then ok "$name"; return 0; fi
  bad "$name"; tailof "$log" 30; return 1
}

echo "Strom check — $(date '+%Y-%m-%d %H:%M')"
echo "commit: $(git rev-parse --short HEAD 2>/dev/null || echo 'n/a (no git)')  $(grep -o 'version = "[^"]*"' main.go | head -1)  $(uname -sm)"
if ! command -v "$GO" >/dev/null 2>&1; then
  bad "Go is not installed (Linux: your package manager; macOS: brew install go)"
  echo; echo "Result: $PASS passed, $FAIL failed, $SKIP skipped"; exit 1
fi
echo "go: $("$GO" version)"
echo ""

echo "== Scripts"
SHFAIL=0
for s in check.sh check-strom.sh build-strom.sh scripts/*.sh; do
  [ -f "$s" ] || continue
  bash -n "$s" > "$WORK/sh.log" 2>&1 || { SHFAIL=1; bad "bash -n $s"; tailof "$WORK/sh.log" 10; }
done
[ $SHFAIL -eq 0 ] && ok "bash -n on every script"

echo "== Go"
# shellcheck disable=SC2086
{
step "go vet ($PKGS)" "$WORK/vet.log" "$GO" vet $PKGS
step "go vet GOOS=darwin GOARCH=arm64" "$WORK/vet-darwin.log" env GOOS=darwin GOARCH=arm64 "$GO" vet $PKGS
step "go test -count=1 ($PKGS)" "$WORK/test.log" "$GO" test -count=1 $TEST_FLAGS $PKGS
}
# a symlinked TMPDIR like macOS' /var -> /private/var (unique per run, so parallel runs don't collide)
mkdir -p "$WORK/realtmp" && ln -sfn "$WORK/realtmp" "$WORK/vartmp"
# shellcheck disable=SC2086
step "go test -count=1 with a symlinked TMPDIR" "$WORK/test-symtmp.log" env TMPDIR="$WORK/vartmp" "$GO" test -count=1 $TEST_FLAGS $PKGS
if [ $RACE -eq 1 ]; then
  # shellcheck disable=SC2086
  step "go test -race ($RACE_PKGS)" "$WORK/race.log" "$GO" test -race -count=1 $TEST_FLAGS $RACE_PKGS
else
  skip "go test -race" "--no-race"
fi
# shellcheck disable=SC2086
step "the tree page in the app is complete, local and without the old design" "$WORK/tree-page.log" "$GO" test -count=1 -run TestTreePageIsCompleteLocalAndClean .
if command -v node >/dev/null 2>&1; then
  step "node --test web/jstest (Pilot hands; tree gestures and branches; list order)" "$WORK/jstest.log" node --test web/jstest/pilot.test.js web/jstest/tree.test.js web/jstest/sort.test.js
else skip "node --test web/jstest" "node not installed (not needed on the Mac; the Go and smoke checks cover the app)"; fi
if command -v node >/dev/null 2>&1; then
  step "node --test web/jstest/theme.test.js (Appearance: System, Light, Dark)" "$WORK/jstest-theme.log" node --test web/jstest/theme.test.js
  step "node --test web/jstest/glass.test.js (native look: SF Symbols, drag regions, system fonts)" "$WORK/jstest-glass.log" node --test web/jstest/glass.test.js
  step "node --test web/jstest/look.test.js (Look: Mac or Classic, switched live)" "$WORK/jstest-look.log" node --test web/jstest/look.test.js
fi
step "go build" "$WORK/build.log" "$GO" build -o "$WORK/strom-bin" .
# the full smoke suite also covers the model features, which only an experimental build has
step "go build (experimental)" "$WORK/build-exp.log" "$GO" build -ldflags "-X strom/internal/fsapi.ExperimentalBuild=1" -o "$WORK/strom-exp" .
[ "$PKGS" = "./..." ] && { step "go build ./..." "$WORK/buildall.log" "$GO" build ./... ; }

echo "== Smoke"
if [ "$SMOKE" -eq 0 ]; then
  skip "scripts/smoke.py" "--no-smoke"
elif ! command -v "$PY" >/dev/null 2>&1; then
  skip "scripts/smoke.py" "python3 not installed"
elif ! "$PY" -c "import playwright" >/dev/null 2>&1; then
  skip "scripts/smoke.py" "python3 playwright not installed (pip3 install playwright; python3 -m playwright install chromium)"
else
  BROWSER=chrome; [ "$(uname -s)" = "Darwin" ] && BROWSER=webkit
  if env STROM_OLLAMA_LAUNCH=off STROM_AI_FILE_KEYS=1 STROM_SETTINGS_FILE=1 TMPDIR="$WORK" \
       "$PY" scripts/smoke.py --browser "$BROWSER" --binary "$WORK/strom-exp" --shots "$WORK/shots" > "$WORK/smoke.log" 2>&1; then
    ok "scripts/smoke.py ($BROWSER): $(tail -n 1 "$WORK/smoke.log")"
  else bad "scripts/smoke.py ($BROWSER)"; grep -E "FAIL|Error|Traceback" "$WORK/smoke.log" | head -n 12 | sed 's/^/        /'; fi
fi
if [ "$SMOKE" = 1 ] && command -v "$PY" >/dev/null 2>&1 && "$PY" -c "import playwright" 2>/dev/null; then
  if "$PY" scripts/smoke_normal.py --binary "$WORK/strom-bin" > "$WORK/smoke-normal.log" 2>&1; then ok "scripts/smoke_normal.py (normal build: tree, no models, no agents): $(tail -n 1 "$WORK/smoke-normal.log")"
  else bad "scripts/smoke_normal.py"; grep -E "FAIL|Error|Traceback" "$WORK/smoke-normal.log" | head -n 12 | sed 's/^/        /'; fi
fi
if [ ! -f scripts/mcp_smoke.py ]; then skip "scripts/mcp_smoke.py" "not in this version"
elif ! command -v "$PY" >/dev/null 2>&1; then skip "scripts/mcp_smoke.py" "python3 not installed"
else
  if env -u STROM_CONFIG STROM_OLLAMA_LAUNCH=off STROM_AI_FILE_KEYS=1 STROM_SETTINGS_FILE=1 TMPDIR="$WORK" \
       "$PY" -I scripts/mcp_smoke.py > "$WORK/mcp.log" 2>&1; then
    ok "scripts/mcp_smoke.py: $(tail -n 1 "$WORK/mcp.log")"
  else bad "scripts/mcp_smoke.py"; tailof "$WORK/mcp.log" 15; fi
fi

echo ""
echo "Result: $PASS passed, $FAIL failed, $SKIP skipped   (skipped steps did not run and are not counted as passed)"
if [ "$PASS" -eq 0 ]; then echo "FAIL: nothing ran."; exit 1; fi
[ "$FAIL" -eq 0 ]
