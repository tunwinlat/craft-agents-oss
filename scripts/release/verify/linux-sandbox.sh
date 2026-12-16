#!/usr/bin/env bash
# Linux AppImage sandbox check (#89), for a disposable ubuntu-24.04 runner.
#
# Usage: linux-sandbox.sh <Muskeg-Hub-x86_64.AppImage> <evidence-dir>
#
# Needs: libfuse2, Xvfb, sudo (sysctl, apparmor_parser). It uses scratch HOMEs, never $HOME's data.
# Writes <evidence-dir>/summary.md (also meant for the job summary) and one log per launch.
#
# What it records, and (MODE=assert) what it requires:
#   - the AppImage's .desktop Exec line carries no --no-sandbox, and the stock AppRun's probe;
#   - `unshare -Ur true` under kernel.apparmor_restrict_unprivileged_userns=1 (exit code, stderr);
#   - for each launch case: flags on the main process, alive after 25 s / 45 s, whether Chromium's
#     process sandbox is on (see sandbox_state), and the first fatal line.
set -uo pipefail

APPIMG=$(readlink -f "${1:?AppImage path}")
EV=${2:?evidence dir}
MODE=${MODE:-assert}              # measure = record only; assert = also fail on a wrong result
mkdir -p "$EV"
SUMMARY="$EV/summary.md"
FAILED=0
export DISPLAY=${DISPLAY:-:99}

{
  echo "### Linux AppImage sandbox on $(. /etc/os-release && echo "$ID-$VERSION_ID") (${ImageVersion:-no image version}), kernel $(uname -r)"
  echo
  echo "| Step | Result | Detail |"
  echo "|---|---|---|"
} > "$SUMMARY"
row() { printf '| %s | %s | %s |\n' "$1" "$2" "$(printf '%s' "$3" | tr '|\n' '/ ' | cut -c1-600)" >> "$SUMMARY"; echo "[$2] $1 - $3"; }
info() { row "$1" INFO "$2"; }
check() {  # check <name> <ok:0|1> <detail>: only fails in assert mode
  if [ "$2" = 1 ]; then row "$1" PASS "$3"
  elif [ "$MODE" = assert ]; then row "$1" FAIL "$3"; FAILED=1
  else row "$1" INFO "(would fail) $3"; fi
}

sysctl_restrict() { sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null || echo n/a; }

# ---- display
if ! pgrep -x Xvfb >/dev/null; then (Xvfb "$DISPLAY" -screen 0 1280x800x24 >/dev/null 2>&1 &); sleep 2; fi

# ---- 0. host facts
restrict=$(sysctl_restrict)
info "0 host" "apparmor_restrict_unprivileged_userns=$restrict unprivileged_userns_clone=$(sysctl -n kernel.unprivileged_userns_clone 2>/dev/null || echo n/a) max_user_namespaces=$(sysctl -n user.max_user_namespaces) apparmor=$(cat /proc/self/attr/apparmor/current 2>/dev/null || cat /proc/self/attr/current 2>/dev/null || echo n/a)"

# ---- 1. the packaged desktop entry and the stock AppRun
X=$(mktemp -d)
( cd "$X" && "$APPIMG" --appimage-extract >/dev/null 2>&1 )
ROOT="$X/squashfs-root"
trap 'rm -rf "$X"' EXIT
exec_line=$(grep -m1 '^Exec=' "$ROOT"/*.desktop 2>/dev/null)
cp -f "$ROOT"/*.desktop "$EV/" 2>/dev/null; cp -f "$ROOT/AppRun" "$EV/AppRun.txt" 2>/dev/null
info "1 chrome-sandbox helper" "$(stat -c '%U:%G %a' "$ROOT/chrome-sandbox")  (not setuid root: an AppImage can't ship one)"
check "1 .desktop Exec has no --no-sandbox" "$([[ -n "$exec_line" && "$exec_line" != *--no-sandbox* ]] && echo 1 || echo 0)" "$exec_line"
info "1 stock AppRun probe" "$(grep -n 'unshare\|NO_SANDBOX=(' "$ROOT/AppRun" | head -4)"

# ---- 2. does `unshare -Ur true` fail under the restriction?
for f in "-Ur" "-U" "-Urm"; do
  err=$(unshare $f true 2>&1 >/dev/null); rc=$?
  info "2 unshare $f true (restrict=$restrict)" "exit=$rc stderr=${err:-<none>}"
done
# What the stock AppRun would decide on this host, with the same probe.
if unshare -Ur true 2>/dev/null; then agree="probe PASSES: AppRun would NOT inject --no-sandbox"; else agree="probe FAILS: AppRun injects --no-sandbox"; fi
info "2 stock AppRun decision" "$agree"

# ---- process helpers
cmdline_of() { tr '\0' ' ' < "/proc/$1/cmdline" 2>/dev/null; }
main_pids() { pgrep -x muskeg-hub | while read -r p; do cmdline_of "$p" | grep -q -- '--type=' || echo "$p"; done; }
kill_app() {
  pkill -TERM -x muskeg-hub 2>/dev/null; sleep 3
  # Anchored on the AppImage path, so it can't match this script's own command line.
  pkill -KILL -x muskeg-hub 2>/dev/null; pkill -KILL -f "^$APPIMG" 2>/dev/null; sleep 2
}
# sandbox_state <procs-file>: SANDBOXED when the namespace sandbox is on, UNSANDBOXED when children
# carry --no-sandbox, else UNKNOWN. A sandboxed Chromium forks its helpers from a zygote that lives in
# its own user namespace; --no-sandbox puts everything in the main process's namespace.
snapshot() {  # snapshot <file>: pid type flags seccomp userns for every muskeg-hub process
  : > "$1"
  for p in $(pgrep -x muskeg-hub); do
    c=$(cmdline_of "$p"); t=$(grep -o -- '--type=[a-z-]*' <<<"$c" | head -1); t=${t#--type=}
    f=$(grep -o -- '--no-sandbox\|--no-zygote' <<<"$c" | tr '\n' ',')
    printf '%s type=%s flags=%s seccomp=%s userns=%s\n' "$p" "${t:-main}" "${f:--}" \
      "$(awk '/^Seccomp:/ {print $2}' "/proc/$p/status" 2>/dev/null)" "$(readlink "/proc/$p/ns/user" 2>/dev/null)" >> "$1"
  done
}
sandbox_state() {
  local main_ns; main_ns=$(awk '$2=="type=main" {print $5; exit}' "$1")
  if [ -z "$main_ns" ]; then echo "NO-PROCESS"; return; fi
  if awk '$2!="type=main" && $3 ~ /--no-sandbox/ {f=1} END {exit !f}' "$1"; then echo UNSANDBOXED; return; fi
  if awk -v m="$main_ns" '$2=="type=zygote" && $3 !~ /--no-zygote/ && $5!=m {f=1} END {exit !f}' "$1"; then echo SANDBOXED; return; fi
  echo UNKNOWN
}

# launch_case <name> <expect-state-regex> <env assignments, comma-less words...> -- <app args...>
# expect "-" = record only. Result row: main flags, alive 25 s/45 s, sandbox state, first fatal line.
launch_case() {
  local name=$1 expect=$2; shift 2
  local envs=() args=()
  while [ $# -gt 0 ] && [ "$1" != -- ]; do envs+=("$1"); shift; done
  [ "${1:-}" = -- ] && shift; args=("$@")
  local home; home=$(mktemp -d)
  kill_app
  ( env "${envs[@]}" HOME="$home" CRAFT_IS_PACKAGED=false setsid "${BIN:-$APPIMG}" "${args[@]}" > "$EV/$name.log" 2>&1 < /dev/null; echo "exit=$?" > "$EV/$name.exit" ) &
  sleep 25
  local alive1=no alive2=no
  [ -n "$(main_pids)" ] && alive1=yes
  snapshot "$EV/$name-procs.txt"
  sleep 20
  [ -n "$(main_pids)" ] && alive2=yes
  local state; state=$(sandbox_state "$EV/$name-procs.txt")
  local mainflags; mainflags=$(awk '$2=="type=main" {print $3; exit}' "$EV/$name-procs.txt")
  kill_app
  sleep 1
  local fatal; fatal=$(grep -m1 -E 'FATAL|GPU process isn.t usable|Muskeg Hub needs|sandbox' "$EV/$name.log" | cut -c1-220)
  info "$name" "main flags=${mainflags:--}; alive@25s=$alive1 alive@45s=$alive2; state=$state; exit=$(cat "$EV/$name.exit" 2>/dev/null || echo running); ${fatal:+log: $fatal}"
  if [ "$expect" != "-" ]; then
    check "$name expectation" "$([[ "$alive2/$state" =~ $expect ]] && echo 1 || echo 0)" "want /$expect/ got $alive2/$state"
  fi
  rm -rf "$home"
}

# ---- 3. launches under the restriction, default AppArmor setting
if [ "$restrict" = 1 ]; then
  launch_case "3a flagless, restrict=1" -
  launch_case "3b --no-sandbox, restrict=1" - -- --no-sandbox
  launch_case "3c ELECTRON_DISABLE_SANDBOX=1, restrict=1" - ELECTRON_DISABLE_SANDBOX=1
  # The binary started directly, bypassing AppRun (so nothing injects --no-sandbox): a flagless Chromium.
  BIN="$ROOT/muskeg-hub" launch_case "3d binary without AppRun, flagless, restrict=1" -
fi

# ---- 4. with an AppArmor profile for the AppImage (the README's snippet)
# The profile under test is the one the README documents: the first code block after the marker comment.
PROFILE_SRC=""
if [ -n "${README_FILE:-}" ]; then
  awk '/apparmor-profile:/ {m=1; next} m && /^```/ { if (inb) exit; inb=1; next } m && inb {print}' "$README_FILE" > "$EV/readme-profile.txt"
  [ -s "$EV/readme-profile.txt" ] && PROFILE_SRC="$EV/readme-profile.txt"
  check "4 README documents an AppArmor profile" "$([ -n "$PROFILE_SRC" ] && grep -q '^profile muskeg-hub' "$PROFILE_SRC" && echo 1 || echo 0)" "$(head -c 300 "$EV/readme-profile.txt" | tr '\n' ' ')"
fi
if [ -n "$PROFILE_SRC" ]; then
  sed "s#/path/to/Muskeg-Hub-x86_64.AppImage#$APPIMG#" "$PROFILE_SRC" | sudo tee /etc/apparmor.d/muskeg-hub-ci >/dev/null
  if sudo apparmor_parser -r /etc/apparmor.d/muskeg-hub-ci; then
    info "4 profile loaded" "$(sudo aa-status 2>/dev/null | grep -c muskeg-hub-ci) match in aa-status"
    launch_case "4 flagless + README AppArmor profile, restrict=1" "${PROFILE_EXPECT:--}"
    sudo apparmor_parser -R /etc/apparmor.d/muskeg-hub-ci; sudo rm -f /etc/apparmor.d/muskeg-hub-ci
  else
    check "4 profile loads" 0 "apparmor_parser rejected the README profile"
  fi
fi

# ---- 5. unrestricted host: the namespace sandbox is on without any flag
if [ "$restrict" = 1 ]; then sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 >/dev/null; fi
info "5 unshare -Ur true (restrict=0)" "exit=$(unshare -Ur true >/dev/null 2>&1; echo $?)"
launch_case "5 flagless, restrict=0" "yes/SANDBOXED"
[ "$restrict" = 1 ] && sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=1 >/dev/null

cat "$SUMMARY" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
exit "$FAILED"
