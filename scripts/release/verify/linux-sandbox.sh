#!/usr/bin/env bash
# Linux AppImage sandbox check (#89), for a disposable ubuntu-24.04 runner.
#
# Usage: linux-sandbox.sh <Muskeg-Hub-x86_64.AppImage> <evidence-dir>
#
# Needs: fuse3 (fusermount3), Xvfb, x11-utils (xwininfo), sudo (sysctl, apparmor_parser). It uses scratch HOMEs.
# It must NOT have libfuse2 (libfuse.so.2): the AppImage is built with the static type-2 runtime (#90) and
# the launch is meant to prove it starts without it. The CI workflow checks that before running this.
# Writes <evidence-dir>/summary.md (also appended to the job summary) and one log per launch.
#
# Environment:
#   MODE         assert (default) fails on a wrong result; measure only records.
#   README_FILE  README.md: the AppArmor profile it documents (first code block after the
#                "apparmor-profile:" comment) is the profile tested in case 4.
#
# What a launch records, 20 s and then 35 s after the start:
#   alive    the app's main process is still running after 35 s
#   state    Chromium's process sandbox: SANDBOXED when its helpers run in a separate user namespace
#            (a zygote that is not --no-zygote, in a different user namespace than the main process) and
#            carry no --no-sandbox; UNSANDBOXED when its gpu/utility/zygote helpers carry --no-sandbox.
#            Renderers are ignored: a window created with `sandbox: false` gets --no-sandbox on its own.
#   dialog   the "cannot use its security sandbox" dialog is on the X display (xwininfo)
#   exit     the exit code, when the app has already exited
set -uo pipefail

APPIMG=$(readlink -f "${1:?AppImage path}")
EV=${2:?evidence dir}
MODE=${MODE:-assert}
mkdir -p "$EV"
SUMMARY="$EV/summary.md"
FAILED=0
export DISPLAY=${DISPLAY:-:99}
DIALOG_TITLE="security sandbox"

{
  echo "### Linux AppImage sandbox on $(. /etc/os-release && echo "$ID-$VERSION_ID") (${ImageVersion:-no image version}), kernel $(uname -r)"
  echo
  echo "| Step | Result | Detail |"
  echo "|---|---|---|"
} > "$SUMMARY"
row() { printf '| %s | %s | %s |\n' "$1" "$2" "$(printf '%s' "$3" | tr '|\n' '/ ' | cut -c1-700)" >> "$SUMMARY"; echo "[$2] $1 - $3"; }
info() { row "$1" INFO "$2"; }
check() {  # check <name> <ok:0|1> <detail>: only fails in assert mode
  if [ "$2" = 1 ]; then row "$1" PASS "$3"
  elif [ "$MODE" = assert ]; then row "$1" FAIL "$3"; FAILED=1
  else row "$1" INFO "(would fail) $3"; fi
}
finish() { cat "$SUMMARY" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"; exit "$FAILED"; }

restrict_now() { sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null || echo n/a; }

if ! pgrep -x Xvfb >/dev/null; then (Xvfb "$DISPLAY" -screen 0 1280x800x24 >/dev/null 2>&1 &); sleep 2; fi

# ---- 0. host facts
restrict=$(restrict_now)
info "0 host" "apparmor_restrict_unprivileged_userns=$restrict unprivileged_userns_clone=$(sysctl -n kernel.unprivileged_userns_clone 2>/dev/null || echo n/a) max_user_namespaces=$(sysctl -n user.max_user_namespaces) apparmor=$(cat /proc/self/attr/apparmor/current 2>/dev/null || cat /proc/self/attr/current 2>/dev/null || echo n/a)"

# ---- 1. the packaged desktop entry and the stock AppRun
X=$(mktemp -d)
trap 'rm -rf "$X"' EXIT
( cd "$X" && "$APPIMG" --appimage-extract >/dev/null 2>&1 )
ROOT="$X/squashfs-root"
exec_line=$(grep -m1 '^Exec=' "$ROOT"/*.desktop 2>/dev/null)
cp -f "$ROOT"/*.desktop "$EV/" 2>/dev/null; cp -f "$ROOT/AppRun" "$EV/AppRun.txt" 2>/dev/null
check "1 .desktop Exec has no --no-sandbox" "$([[ -n "$exec_line" && "$exec_line" != *--no-sandbox* ]] && echo 1 || echo 0)" "$exec_line"
info "1 chrome-sandbox helper" "$(stat -c '%U:%G %a' "$ROOT/chrome-sandbox") (not setuid root: an AppImage can't ship one)"
info "1 stock AppRun probe" "$(grep -n 'unshare -Ur\|NO_SANDBOX=(--' "$ROOT/AppRun" | head -3)"

# ---- 2. does `unshare -Ur true` fail under the restriction? (the probe AppRun uses)
for f in "-Ur" "-U"; do
  err=$(unshare $f true 2>&1 >/dev/null); rc=$?
  info "2 unshare $f true (restrict=$restrict)" "exit=$rc stderr=${err:-<none>}"
done
if unshare -Ur true 2>/dev/null; then info "2 stock AppRun decision (restrict=$restrict)" "probe passes: AppRun does not add --no-sandbox"
else info "2 stock AppRun decision (restrict=$restrict)" "probe FAILS: AppRun adds --no-sandbox"; fi

# ---- process helpers
cmdline_of() { tr '\0' ' ' < "/proc/$1/cmdline" 2>/dev/null; }
main_pids() { pgrep -x muskeg-hub | while read -r p; do cmdline_of "$p" | grep -q -- '--type=' || echo "$p"; done; }
stop_app() {  # graceful first: killing helpers first makes Chromium abort with a spurious "GPU process isn't usable"
  local p
  for p in $(main_pids); do kill -TERM "$p" 2>/dev/null; done
  local end=$((SECONDS + 12))
  while [ $SECONDS -lt $end ] && [ -n "$(pgrep -x muskeg-hub)" ]; do sleep 1; done
  pkill -KILL -x muskeg-hub 2>/dev/null
  pkill -KILL -f "^$APPIMG" 2>/dev/null   # anchored on the path, so it can't match this script
  sleep 2
}
snapshot() {  # snapshot <file>: pid type flags seccomp userns for every muskeg-hub process
  : > "$1"
  for p in $(pgrep -x muskeg-hub); do
    c=$(cmdline_of "$p"); t=$(grep -o -- '--type=[a-z-]*' <<<"$c" | head -1); t=${t#--type=}
    f=$(grep -o -- '--no-sandbox\|--no-zygote' <<<"$c" | sort -u | tr '\n' ',')
    printf '%s type=%s flags=%s seccomp=%s userns=%s\n' "$p" "${t:-main}" "${f:--}" \
      "$(awk '/^Seccomp:/ {print $2}' "/proc/$p/status" 2>/dev/null)" "$(readlink "/proc/$p/ns/user" 2>/dev/null)" >> "$1"
  done
}
sandbox_state() {
  local main_ns; main_ns=$(awk '$2=="type=main" {print $5; exit}' "$1")
  if [ -z "$main_ns" ]; then echo NO-PROCESS; return; fi
  if awk '$2!="type=main" && $2!="type=renderer" && $3 ~ /--no-sandbox/ {f=1} END {exit !f}' "$1"; then echo UNSANDBOXED; return; fi
  if awk -v m="$main_ns" '$2=="type=zygote" && $3 !~ /--no-zygote/ && $5!=m {f=1} END {exit !f}' "$1"; then echo SANDBOXED; return; fi
  echo UNKNOWN
}
dialog_visible() { xwininfo -root -tree 2>/dev/null | grep -qi "$DIALOG_TITLE" && echo yes || echo no; }

# launch_case <name> <want> [VAR=value ...] [-- app args...]
#   BIN=<path>   start this instead of the AppImage (no AppRun)
#   PRE=<shell>  run with $home set, before the launch (seed a marker file)
#   want         space-separated tokens that must all appear in "alive=.. state=.. dialog=.. exit=..";
#                "-" records only.
launch_case() {
  local name=$1 want=$2; shift 2
  local envs=() args=()
  while [ $# -gt 0 ] && [ "$1" != -- ]; do envs+=("$1"); shift; done
  [ "${1:-}" = -- ] && shift; args=("$@")
  local slug; slug=$(tr -c 'A-Za-z0-9\n' '_' <<<"$name")
  local home; home=$(mktemp -d)
  stop_app
  [ -n "${PRE:-}" ] && eval "$PRE"
  rm -f "$EV/$slug.exit"
  ( env "${envs[@]}" HOME="$home" XDG_CONFIG_HOME="$home/.config" MUSKEG_DISABLE_UPDATES=1 CRAFT_IS_PACKAGED=false setsid "${BIN:-$APPIMG}" "${args[@]}" > "$EV/$slug.log" 2>&1 < /dev/null; echo "$?" > "$EV/$slug.exit" ) &
  sleep 20
  local dialog; dialog=$(dialog_visible)
  snapshot "$EV/$slug-procs.txt"
  sleep 15
  local alive=no; [ -n "$(main_pids)" ] && alive=yes
  local state; state=$(sandbox_state "$EV/$slug-procs.txt")
  local mainflags; mainflags=$(awk '$2=="type=main" {print $3; exit}' "$EV/$slug-procs.txt")
  local code=""; [ -f "$EV/$slug.exit" ] && [ "$alive" = no ] && code=" exit=$(cat "$EV/$slug.exit")"
  stop_app
  local got="alive=$alive state=$state dialog=$dialog$code"
  local first; first=$(grep -m1 -E 'FATAL|cannot use its security sandbox' "$EV/$slug.log" | cut -c1-200)
  info "$name" "$got; main flags=${mainflags:--}${first:+; log: $first}"
  if [ "$want" != "-" ]; then
    local ok=1 tok
    for tok in $want; do grep -qw -- "$tok" <<<"$got" || ok=0; done
    check "$name: expect $want" "$ok" "got $got"
  fi
  rm -rf "$home"; unset PRE BIN
}

if [ "$restrict" = 1 ]; then
  # ---- 3. default AppArmor restriction, stock AppRun (adds --no-sandbox: probe fails)
  # The app must not carry on unsandboxed without asking. The test hook can only pick Quit.
  launch_case "3a restricted, flagless, hook=quit" "alive=no exit=1 dialog=no" MUSKEG_TEST_SANDBOX_DIALOG=quit
  grep -q "cannot use its security sandbox" "$EV/3a_restricted__flagless__hook_quit.log" 2>/dev/null \
    && check "3a stderr names the problem" 1 "$(grep -m1 'cannot use' "$EV/3a_restricted__flagless__hook_quit.log" | cut -c1-200)" \
    || check "3a stderr names the problem" 0 "no message in the log"
  # The real dialog is shown (nothing else has opened: no main window before the answer).
  launch_case "3b restricted, flagless, dialog shown" "alive=yes dialog=yes"
  # Opt-ins: nothing is asked, and the app stays up.
  launch_case "3c restricted, ELECTRON_DISABLE_SANDBOX=1 via AppRun" "alive=yes dialog=no state=UNSANDBOXED" ELECTRON_DISABLE_SANDBOX=1
  PRE='mkdir -p "$home/.config/Muskeg Hub"; echo saved > "$home/.config/Muskeg Hub/allow-no-sandbox"' \
    launch_case "3d restricted, saved always marker" "alive=yes dialog=no state=UNSANDBOXED"
  # Electron's own switch, with no flag and no AppRun: honoured by the binary before any JS runs.
  BIN="$ROOT/muskeg-hub" launch_case "3e restricted, binary, ELECTRON_DISABLE_SANDBOX=1" "alive=yes state=UNSANDBOXED" ELECTRON_DISABLE_SANDBOX=1
  # Without AppRun nothing injects the flag: Chromium aborts before any JS (nothing for the app to do).
  BIN="$ROOT/muskeg-hub" launch_case "3f restricted, binary without AppRun, flagless" "alive=no state=NO-PROCESS"
  # An extracted AppImage run through its AppRun (the libfuse2 workaround) has no APPIMAGE set but gets the same
  # injected flag: the app asks all the same.
  BIN="$ROOT/AppRun" launch_case "3g restricted, extracted AppImage through its AppRun, flagless" "alive=yes dialog=yes"
  grep -q "SUID sandbox" "$EV/3f_restricted__binary_without_AppRun__flagless.log" 2>/dev/null \
    && info "3f Chromium's own failure" "$(grep -m1 'SUID sandbox' "$EV/3f_restricted__binary_without_AppRun__flagless.log" | cut -c1-160)"

  # ---- 4. the README's AppArmor profile
  PROFILE_SRC=""
  if [ -n "${README_FILE:-}" ]; then
    awk '/apparmor-profile:/ {m=1; next} m && /^```/ { if (inb) exit; inb=1; next } m && inb {print}' "$README_FILE" > "$EV/readme-profile.txt"
    [ -s "$EV/readme-profile.txt" ] && PROFILE_SRC="$EV/readme-profile.txt"
  fi
  check "4 README documents an AppArmor profile" "$([ -n "$PROFILE_SRC" ] && grep -q '^profile muskeg-hub' "$PROFILE_SRC" && echo 1 || echo 0)" "$(head -c 300 "$EV/readme-profile.txt" 2>/dev/null | tr '\n' ' ')"
  if [ -n "$PROFILE_SRC" ]; then
    sed "s#/path/to/Muskeg-Hub-x86_64.AppImage#$APPIMG#" "$PROFILE_SRC" | sudo tee /etc/apparmor.d/muskeg-hub >/dev/null
    if sudo apparmor_parser -r /etc/apparmor.d/muskeg-hub; then
      info "4 profile loaded" "$(sudo aa-status 2>/dev/null | grep -c 'muskeg-hub') line(s) mentioning muskeg-hub in aa-status"
      launch_case "4 restricted, flagless, README AppArmor profile" "alive=yes dialog=no state=SANDBOXED"
      sudo apparmor_parser -R /etc/apparmor.d/muskeg-hub; sudo rm -f /etc/apparmor.d/muskeg-hub
    else
      check "4 profile loads" 0 "apparmor_parser rejected the README profile"
    fi
  fi
  sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 >/dev/null
fi

# ---- 5. no restriction (distributions without it, or the sysctl relaxed): sandboxed with no flag
info "5 unshare -Ur true (restrict=$(restrict_now))" "exit=$(unshare -Ur true >/dev/null 2>&1; echo $?)"
launch_case "5a unrestricted, flagless" "alive=yes dialog=no state=SANDBOXED"
# A launcher's own --no-sandbox on a host that allows the sandbox is the user's choice: no dialog.
launch_case "5b unrestricted, explicit --no-sandbox" "alive=yes dialog=no state=UNSANDBOXED" -- --no-sandbox
[ "$restrict" = 1 ] && sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=1 >/dev/null

finish
