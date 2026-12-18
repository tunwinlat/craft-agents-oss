#!/usr/bin/env bash
# Release path verification, Linux AppImage (docs/releasing.md, "Release path verification").
#
# Installs the OLD AppImage like a user (a file in ~/Applications), launches it through the real
# AppImage runtime with a FUSE mount (never --appimage-extract-and-run), seeds settings, a workspace,
# a session and What's New state, lets the app find, download and install the NEW version itself
# through "Restart to update", and checks the relaunch, the in-place file replacement, the seeded
# data, What's New and "up to date".
#
# Meant for a disposable CI runner (or a throwaway VM): it uses $HOME as the test profile and may
# relax the AppArmor user-namespace restriction (sudo sysctl). Needs: libfuse2, Xvfb, Node >= 22.
# libfuse2 is for the OLD AppImage: it is the previous release's, and until that release is built with the
# static type-2 runtime (#90) its legacy runtime dlopens libfuse.so.2.
#
# Environment:
#   FROM_VERSION  installed version, e.g. 1.0.1
#   TO_VERSION    version the app must update itself to (the feed's Latest), e.g. 1.0.2
#   FEED_REPO     owner/repo the packaged app must update from (checked against app-update.yml)
#   DL            directory with Muskeg-Hub-x86_64.AppImage + SHA256SUMS (old), latest-linux.yml and
#                 release-notes.md (the new release's manifest and body)
#   EV            evidence directory (created; upload it)
set -uo pipefail

: "${FROM_VERSION:?}" "${TO_VERSION:?}" "${FEED_REPO:?}" "${DL:?}" "${EV:?}"
[[ "$FROM_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$TO_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "bad version input"; exit 2; }
if [ -n "${GH_TOKEN:-}${GITHUB_TOKEN:-}" ]; then echo "a GitHub token is in the test environment; refusing"; exit 2; fi

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CDP=(timeout --kill-after=10 900 node "$HERE/cdp.mjs" 9337)   # cdp.mjs has its own watchdog; this is the backstop
mkdir -p "$EV"
APPS="$HOME/Applications"
APPIMG="$APPS/Muskeg-Hub-x86_64.AppImage"
MAIN_LOG="$HOME/.config/Muskeg Hub/logs/main.log"
UPD_LOG="$HOME/.craft-agent/logs/auto-update.log"
PENDING="$HOME/.cache/muskeg-hub-updater/pending"
SUMMARY="$EV/summary.md"
FAILED=0

{
  echo "### Linux AppImage: $FROM_VERSION -> $TO_VERSION on ${ImageOS:-$(. /etc/os-release && echo "$ID-$VERSION_ID")} ${ImageVersion:-}"
  echo
  echo "| Step | Result | Detail |"
  echo "|---|---|---|"
} > "$SUMMARY"

row() { printf '| %s | %s | %s |\n' "$1" "$2" "$(printf '%s' "$3" | tr '|\n' '/ ' | cut -c1-400)" >> "$SUMMARY"; echo "[$2] $1 - $3"; }
record() {  # record <id> <ok:0|1> <detail>; a failure stops the run (later steps depend on it)
  if [ "$2" = 1 ]; then row "$1" PASS "$3"; else row "$1" FAIL "$3"; FAILED=1; exit 1; fi
}
info() { row "$1" INFO "$2"; }
ok() { [ "$1" = 0 ] && echo 1 || echo 0; }   # exit status -> record's 1/0
wait_until() {  # wait_until <seconds> <command...>
  local end=$((SECONDS + $1)); shift
  while [ $SECONDS -lt $end ]; do "$@" && return 0; sleep 2; done
  return 1
}
log_count() { local n=0; [ -f "$1" ] && n=$(grep -cE "$2" "$1"); echo "${n:-0}"; }   # grep -c prints 0 and exits 1 on no match
b64sha512() { openssl dgst -sha512 -binary "$1" | base64 -w0; }
manifest_sha512() { sed -nE 's/^sha512:[[:space:]]*(\S+).*/\1/p' "$1" | head -n1; }

# Main process(es) of the app: muskeg-hub without --type= (renderer/GPU/utility children have one).
main_pids() { pgrep -x muskeg-hub | while read -r p; do tr '\0' ' ' < "/proc/$p/cmdline" 2>/dev/null | grep -q -- '--type=' || echo "$p"; done; }
app_running() { [ -n "$(main_pids)" ]; }
mount_of() { dirname "$(readlink "/proc/$1/exe")"; }
stop_app() {
  local p
  for p in $(main_pids); do kill -TERM "$p" 2>/dev/null; done
  if ! wait_until 60 bash -c '! pgrep -x muskeg-hub >/dev/null'; then
    echo "::warning::app did not exit within 60s of SIGTERM; killing"
    pkill -KILL -x muskeg-hub; sleep 2; return 1
  fi
  return 0
}
launch() {  # launch <log-name> [extra env...]: start the INSTALLED AppImage file exactly as a user would
  env -u APPIMAGE_EXTRACT_AND_RUN "${@:2}" DISPLAY="$DISPLAY" CRAFT_IS_PACKAGED=false \
    setsid "$APPIMG" --remote-debugging-port=9337 >> "$EV/$1" 2>&1 < /dev/null &
}

collect() {
  stop_app >/dev/null 2>&1 || true
  cp -f "$MAIN_LOG" "$UPD_LOG" "$EV/" 2>/dev/null || true
  grep -E ' fuse' /proc/mounts > "$EV/mounts-at-end.txt" 2>/dev/null || true
  ls -la "$APPS" "$PENDING" > "$EV/files-at-end.txt" 2>&1 || true
  [ -n "${GITHUB_STEP_SUMMARY:-}" ] && cat "$SUMMARY" >> "$GITHUB_STEP_SUMMARY"
  [ -n "${XVFB_PID:-}" ] && kill "$XVFB_PID" 2>/dev/null
  echo "evidence in $EV"
}
trap collect EXIT

# ---- 0. display: a standalone Xvfb (xvfb-run would kill the display when the old app exits for the update)
export DISPLAY=:99
Xvfb :99 -screen 0 1440x900x24 -nolisten tcp >/dev/null 2>&1 &
XVFB_PID=$!
sleep 2

# ---- 1. verify and install the old AppImage
want=$(awk '$2 ~ /Muskeg-Hub-x86_64\.AppImage$/ {print $1}' "$DL/SHA256SUMS")
have=$(sha256sum "$DL/Muskeg-Hub-x86_64.AppImage" | cut -d' ' -f1)
record "1 sha256" "$([ -n "$want" ] && [ "$want" = "$have" ] && echo 1 || echo 0)" "AppImage $FROM_VERSION sha256=$have (SHA256SUMS: $want)"
mkdir -p "$APPS"
install -m 0755 "$DL/Muskeg-Hub-x86_64.AppImage" "$APPIMG"
info "1 libfuse" "$(dpkg-query -W -f='${Package} ${Version}; ' 'libfuse2*' 2>/dev/null) fusermount=$(command -v fusermount || command -v fusermount3 || echo none)"

# ---- 2. AppArmor user-namespace restriction (Ubuntu 23.10+): does a plain launch work?
userns=$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null || echo n/a)
if [ "$userns" = 1 ]; then
  # Probe with a scratch HOME so the real test profile starts clean. Updates are off: a newer Latest would otherwise be
  # downloaded and installed in place when the probe is killed, and step 3 would then find the new version.
  probe_home=$(mktemp -d)
  env -u APPIMAGE_EXTRACT_AND_RUN HOME="$probe_home" MUSKEG_DISABLE_UPDATES=1 DISPLAY="$DISPLAY" setsid "$APPIMG" --remote-debugging-port=9338 > "$EV/probe-default-apparmor.log" 2>&1 < /dev/null &
  # "Launches" = the window is ready AND the app is still running 15 s later (Electron 45 answers on the
  # DevTools port briefly, then exits with "GPU process isn't usable" when its sandboxed helpers fail).
  if wait_until 60 node "$HERE/cdp.mjs" 9338 wait-ready 5 >/dev/null 2>&1 && sleep 15 && pgrep -x muskeg-hub >/dev/null \
    && node "$HERE/cdp.mjs" 9338 wait-ready 5 >/dev/null 2>&1; then probe=launches; else probe="does NOT launch"; fi
  pkill -TERM -x muskeg-hub; sleep 5; pkill -KILL -x muskeg-hub 2>/dev/null; rm -rf "$probe_home"
  # A build from the #89 fix on opens a dialog here instead (the stock AppRun adds --no-sandbox on this host and the app asks first), so it never answers: "does NOT launch" is expected for it.
  info "2 default AppArmor userns restriction" "plain launch $probe (kernel.apparmor_restrict_unprivileged_userns=1); log: probe-default-apparmor.log: $(grep -m1 -E 'FATAL|security sandbox' "$EV/probe-default-apparmor.log" | cut -c1-200)"
  if [ "$probe" != launches ]; then
    sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 >/dev/null
    info "2 relaxed for the rest of the run" "kernel.apparmor_restrict_unprivileged_userns=0 (as on distributions without the restriction)"
  fi
else
  info "2 AppArmor userns restriction" "kernel.apparmor_restrict_unprivileged_userns=$userns"
fi

# ---- 3. launch the old version through FUSE
launch app-1-old.log
wait_until 5 app_running
"${CDP[@]}" wait-ready 180 > /dev/null
rc=$?; record "3 old version starts" "$(ok $rc)" "window ready on 127.0.0.1:9337"
pid=$(main_pids | head -n1)
mnt=$(mount_of "$pid")
fstype=$(awk -v m="$mnt" '$2 == m {print $3}' /proc/mounts)
appimage_env=$(tr '\0' '\n' < "/proc/$pid/environ" | sed -n 's/^APPIMAGE=//p')
extract_env=$(tr '\0' '\n' < "/proc/$pid/environ" | grep -c '^APPIMAGE_EXTRACT_AND_RUN=' || true)
record "3 FUSE mount" "$([[ "$fstype" == fuse* && "$mnt" == /tmp/.mount_* && "$extract_env" = 0 ]] && echo 1 || echo 0)" "pid $pid exe in $mnt ($fstype); APPIMAGE_EXTRACT_AND_RUN set: $extract_env"
record "3 APPIMAGE is the installed file" "$([ "$appimage_env" = "$APPIMG" ] && echo 1 || echo 0)" "APPIMAGE=$appimage_env"
feed=$(cat "$mnt/resources/app-update.yml")
record "3 embedded feed" "$(grep -qE "^repo: ${FEED_REPO#*/}\$" <<<"$feed" && grep -qE "^owner: ${FEED_REPO%%/*}\$" <<<"$feed" && echo 1 || echo 0)" "$(tr '\n' ' ' <<<"$feed")"
info=$("${CDP[@]}" update-info)
record "3 old version, updates supported" "$(node -e 'const i=JSON.parse(process.argv[1]); process.stdout.write(i.current===process.argv[2] && i.supported ? "1" : "0")' "$info" "$FROM_VERSION")" "$info"

# ---- 4. seed user data and What's New state on the old version
"${CDP[@]}" seed "$EV/seed.json" "$HOME" > "$EV/seed.txt" 2>&1
record "4 seed settings, workspace, session" "$(ok $?)" "$(grep -c PASS "$EV/seed.txt") seed checks; seed.json"
"${CDP[@]}" whats-new "$FROM_VERSION" "$EV/whats-new-1-old.png" any > "$EV/whats-new-1-old.txt" 2>&1
record "4 What's New on old version (marks it seen)" "$(ok $?)" "$(tr '\n' ' ' < "$EV/whats-new-1-old.txt")"

# ---- 5. the app finds and downloads the update by itself
"${CDP[@]}" wait-update-ready "$TO_VERSION" 420 > "$EV/update-ready.txt" 2>&1
record "5 found+downloaded" "$(ok $?)" "$(tail -n1 "$EV/update-ready.txt")"
pend=$(find "$PENDING" -maxdepth 1 -name '*.AppImage' -type f | head -n1)
record "5 pending sha512 == latest-linux.yml" "$([ -n "$pend" ] && [ "$(b64sha512 "$pend")" = "$(manifest_sha512 "$DL/latest-linux.yml")" ] && echo 1 || echo 0)" "${pend:-no pending AppImage in $PENDING}"
old_sha=$(sha256sum "$APPIMG" | cut -d' ' -f1)
old_mnt=$mnt
launch_checks=$(log_count "$UPD_LOG" 'Checking for updates on launch')

# ---- 6. "Restart to update": the file is replaced in place and the app relaunches from it
"${CDP[@]}" install-update > "$EV/install-update.txt" 2>&1
new_sha() { [ -f "$APPIMG" ] && [ "$(sha256sum "$APPIMG" | cut -d' ' -f1)" != "$old_sha" ]; }
wait_until 180 new_sha
rc=$?; record "6 AppImage replaced in place" "$(ok $rc)" "$(ls -la "$APPIMG" 2>&1)"
record "6 replaced file == latest-linux.yml" "$([ "$(b64sha512 "$APPIMG")" = "$(manifest_sha512 "$DL/latest-linux.yml")" ] && [ -x "$APPIMG" ] && echo 1 || echo 0)" "sha512 matches the manifest; executable: $([ -x "$APPIMG" ] && echo yes || echo no)"
# The updated build's desktop entry (#89): releases from the sandbox fix on have no --no-sandbox in it.
exec_dir=$(mktemp -d)
( cd "$exec_dir" && "$APPIMG" --appimage-extract '*.desktop' >/dev/null 2>&1 )
info "6 updated AppImage desktop entry" "$(grep -h -m1 '^Exec=' "$exec_dir"/squashfs-root/*.desktop 2>/dev/null || echo 'no Exec line found') (no --no-sandbox expected from the release that fixes #89)"
rm -rf "$exec_dir"
record "6 no second AppImage left behind" "$([ "$(find "$APPS" -maxdepth 1 -iname '*.AppImage' | wc -l)" = 1 ] && echo 1 || echo 0)" "$(ls "$APPS" | tr '\n' ' ')"
old_pid=$pid
relaunched() { local p; for p in $(main_pids); do [ "$p" != "$old_pid" ] && [ "$(mount_of "$p")" != "$old_mnt" ] && return 0; done; return 1; }
wait_until 180 relaunched
rc=$?; record "6 relaunched from a new FUSE mount" "$(ok $rc)" "$(for p in $(main_pids); do printf 'pid %s exe in %s; ' "$p" "$(mount_of "$p")"; done)"
wait_until 60 bash -c "! kill -0 $old_pid 2>/dev/null"
rc=$?; record "6 old process exited" "$(ok $rc)" "pid $old_pid"
more_checks() { [ "$(log_count "$UPD_LOG" 'Checking for updates on launch')" -gt "$launch_checks" ]; }
wait_until 90 more_checks
rc=$?; record "6 relaunched app ran its launch check" "$(ok $rc)" "new 'Checking for updates on launch' in auto-update.log"
# The AppImage runtime unmounts when the process it started exits and nothing uses the mount any more.
mount_holders() {  # processes with exe, cwd, an open fd or a mapping in mount $1, plus AppImage runtimes
  local d p hit
  for d in /proc/[0-9]*; do
    p=${d#/proc/}; hit=""
    case "$(readlink "$d/exe" 2>/dev/null)" in *"$1"*) hit+="exe," ;; esac
    case "$(readlink "$d/cwd" 2>/dev/null)" in *"$1"*) hit+="cwd," ;; esac
    ls -l "$d/fd" 2>/dev/null | grep -qF "$1" && hit+="fd,"
    grep -qF "$1" "$d/maps" 2>/dev/null && hit+="maps,"
    case "$(readlink "$d/exe" 2>/dev/null)" in *.AppImage*) hit+="appimage-runtime," ;; esac
    [ -n "$hit" ] && printf '%s[%s](%s) ' "$p" "${hit%,}" "$(tr '\0' ' ' < "$d/cmdline" 2>/dev/null | cut -c1-60)"
  done
}
unmounted() { ! grep -qF " $old_mnt " /proc/mounts; }
wait_until 30 unmounted
if unmounted; then
  row "6 old mount released" PASS "$old_mnt"
else
  info "6 old mount still mounted while the new version runs" "$old_mnt; holders: $(mount_holders "$old_mnt")"
  ps -eo pid,ppid,stat,args > "$EV/ps-after-relaunch.txt"
fi
stop_app
rc=$?; record "6 relaunched app quits cleanly" "$(ok $rc)" "SIGTERM -> exit within 60s"
# Once no app process is left, no AppImage mount may be left either (a stale mount keeps the replaced
# old AppImage's disk space and its runtime process alive).
no_mounts() { ! grep -q ' /tmp/\.mount_' /proc/mounts; }
wait_until 30 no_mounts
rc=$?; record "6 no stale AppImage mounts after quit" "$(ok $rc)" "$(grep ' /tmp/.mount_' /proc/mounts | cut -d' ' -f2 | tr '\n' ' ')$(no_mounts || printf '; holders: %s' "$(mount_holders /tmp/.mount_)")"

# ---- 7. start the new version by hand: version, data, What's New, up to date
up_pat="auto-update\] Already up to date \(latest: ${TO_VERSION//./\\.}\)"
up_before=$(log_count "$MAIN_LOG" "$up_pat")
launch app-2-new.log
"${CDP[@]}" wait-ready 180 > /dev/null
info=$("${CDP[@]}" update-info)
record "7 runs the new version" "$(node -e 'const i=JSON.parse(process.argv[1]); process.stdout.write(i.current===process.argv[2] ? "1" : "0")' "$info" "$TO_VERSION")" "$info"
"${CDP[@]}" assert-seed "$EV/seed.json" > "$EV/assert-seed.txt" 2>&1
record "7 settings, workspaces, sessions intact" "$(ok $?)" "$(grep -c PASS "$EV/assert-seed.txt") checks passed, $(grep -c FAIL "$EV/assert-seed.txt") failed (assert-seed.txt)"
"${CDP[@]}" whats-new "$TO_VERSION" "$EV/whats-new-2-new.png" expect "$DL/release-notes.md" > "$EV/whats-new-2-new.txt" 2>&1
record "7 What's New shows the new version's note" "$(ok $?)" "$(grep -E 'PASS|FAIL' "$EV/whats-new-2-new.txt" | cut -c1-90 | tr '\n' ' ')"
more_up() { [ "$(log_count "$MAIN_LOG" "$up_pat")" -gt "$up_before" ]; }
wait_until 120 more_up
rc=$?; record "7 up to date" "$(ok $rc)" "main.log: [auto-update] Already up to date (latest: $TO_VERSION)"
stop_app

# ---- 8. kill switch still honoured by the new version
launch app-3-disabled.log MUSKEG_DISABLE_UPDATES=1
"${CDP[@]}" wait-ready 180 > /dev/null
info=$("${CDP[@]}" update-info)
record "8 MUSKEG_DISABLE_UPDATES=1 disables updates" "$(node -e 'const i=JSON.parse(process.argv[1]); process.stdout.write(!i.supported && i.reason==="disabled" ? "1" : "0")' "$info")" "$info"
stop_app

exit $FAILED
