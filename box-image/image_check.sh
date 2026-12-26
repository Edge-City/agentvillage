#!/usr/bin/env bash
# The box image's check: a built image, run in throwaway containers, held to the commit it was built from.
#
# Usage: box-image/image_check.sh <image> <commit>
#   <image>   a built image (CI tags it av-box:ci; locally, whatever -t gave it)
#   <commit>  the 40-hex commit it was built from (its OVERLAY_REF). The pins are read from the checkout beside
#             this script, which must be that commit's: the first check holds the image's pins file to it.
#
# CI runs it after the build (.github/workflows/box-image.yml), and a person runs it the same way. It needs docker
# and python3 on the host. It pulls nothing, pushes nothing and logs in nowhere. Every container it starts has no
# network (--network none) and no added capability, and is removed on the way out by the id docker recorded for it
# (--cidfile, then the trap below); nothing else on the host is touched.
#
# Each check prints one line: `image_check <name>=ok` or `image_check <name>=FAILED <why>`; none is skipped. Every
# check runs, so one run shows every failure; the last line is `image_check result=ok (<n> checks)` or
# `image_check result=FAILED <n> failed, <m> ok`. Exit 0, 1 if any check failed, 2 on a bad call.
#
# What this cannot show (box-image/README.md, "CI"): the store's pin (a bind mount, which needs CAP_SYS_ADMIN and a
# provisioned store), approvald's bind and a call through its socket (`agent_home` runs the hook itself, on a store of
# its own), the uid drop under a real gateway start, and a stop inside the host's limit with the flushes. Those need
# Fly.
set -euo pipefail

usage() {
  echo "usage: box-image/image_check.sh <image> <commit>" >&2
  exit 2
}
[ "$#" -eq 2 ] || usage
image=$1
commit=$2
# An image name is never empty and never starts with `-`: docker would read such a name as an option.
case "$image" in '' | -*) usage ;; esac
case "$commit" in '' | *[!0-9a-f]*) usage ;; esac
[ "${#commit}" -eq 40 ] || usage

here=$(cd "$(dirname "$0")" && pwd)
pins_file="$here/pins.env"
command -v docker >/dev/null 2>&1 || { echo "image_check: docker is not on PATH" >&2; exit 2; }
python3 -I "$here/check_pins.py" "$pins_file" >/dev/null || { echo "image_check: $pins_file does not pass check_pins.py" >&2; exit 2; }
docker image inspect "$image" >/dev/null 2>&1 || { echo "image_check: no image $image here" >&2; exit 2; }

# A pin's value (check_pins.py has passed: one plain NAME=value line each).
pin() { sed -n "s/^$1=//p" "$pins_file"; }

work=$(mktemp -d "${TMPDIR:-/tmp}/image-check.XXXXXX")

# Every container is removed by the id docker wrote to its cidfile, whether it is still running, already gone
# (a --rm run that ended) or never started. -v removes its anonymous volume with it. Nothing else is removed.
cleanup() {
  local file id
  for file in "$work"/c.*/cid; do
    [ -f "$file" ] || continue
    id=$(cat "$file")
    if [ -n "$id" ]; then
      docker rm -f -v "$id" >/dev/null 2>&1 || true
    fi
  done
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# A fresh, not yet existing cidfile path (docker refuses one that exists), in its own folder under $work.
cid_file() {
  local dir
  dir=$(mktemp -d "$work/c.XXXXXX")
  echo "$dir/cid"
}

passed=0
failures=0
ok() { echo "image_check $1=ok"; passed=$((passed + 1)); }
failed() { echo "image_check $1=FAILED $2"; failures=$((failures + 1)); }
# The tail of the last command's stderr, on one line, for a FAILED reason.
err_tail() { tail -c 300 "$work/err" 2>/dev/null | tr '\n' ' '; }

# One short-lived container: no network, removed when it exits (--rm) and by the trap by its recorded id.
in_image() {
  docker run --rm --network none --cidfile "$(cid_file)" "$@"
}
# As root (uid 0, cwd /), with <entrypoint> and its arguments.
as_root() {
  local entry=$1
  shift
  in_image --user 0:0 --workdir / --entrypoint "$entry" "$image" "$@"
}
# As <user> (cwd /), with <entrypoint> and its arguments.
as_user() {
  local user=$1 entry=$2
  shift 2
  in_image --user "$user" --workdir / --entrypoint "$entry" "$image" "$@"
}

# A root-owned 0644 regular file holding exactly <want> and one newline: prints `ok` or what is wrong.
ROOT_FILE_PY='import os, stat, sys
path, want = sys.argv[1], sys.argv[2].encode() + b"\n"
try:
    st = os.lstat(path)
except OSError:
    print("missing")
    sys.exit(0)
if not stat.S_ISREG(st.st_mode):
    print("not a regular file")
elif (st.st_uid, st.st_gid) != (0, 0):
    print("owner %d:%d, not 0:0" % (st.st_uid, st.st_gid))
elif stat.S_IMODE(st.st_mode) != 0o644:
    print("mode %o, not 644" % stat.S_IMODE(st.st_mode))
else:
    with open(path, "rb") as handle:
        got = handle.read(len(want) + 1)
    print("ok" if got == want else "its bytes are not the expected ones: %r" % got[:200])'

# Every listener in the container's network namespace, one line each, nothing when none: TCP sockets in LISTEN (state
# 0A) from <net>/tcp and <net>/tcp6, and unix-domain sockets that accept connections (flag 00010000, __SO_ACCEPTCON)
# from <net>/unix. <net> is /proc/net in the container; a test runs it on copies. A missing tcp6 (no IPv6) is no
# listener; anything else it cannot read fails it.
LISTEN_PY='import os, sys
net = sys.argv[1]
found = []
for name in ("tcp", "tcp6"):
    if name == "tcp6" and not os.path.exists(os.path.join(net, name)):
        continue
    with open(os.path.join(net, name)) as handle:
        for row in handle.read().splitlines()[1:]:
            fields = row.split()
            if len(fields) > 3 and fields[3] == "0A":
                found.append(name + " " + fields[1])
with open(os.path.join(net, "unix")) as handle:
    for row in handle.read().splitlines()[1:]:
        fields = row.split()
        if len(fields) > 3 and int(fields[3], 16) & 0x10000:
            found.append("unix " + (fields[7] if len(fields) > 7 else "(no path)"))
for line in found:
    print(line)'

# The supervisor's pidfile against the processes: <proc> (/proc in the container; a test runs it on copies), the file,
# then the entry point's argv. Exactly one process whose cmdline is that argv (found through <proc>, never assumed to be
# pid 1: on a host with its own init it is not), and the file holds that pid and one newline. Prints `ok` or what is
# wrong.
SUPERVISOR_PID_PY='import os, sys
proc, path, want = sys.argv[1], sys.argv[2], [arg.encode() for arg in sys.argv[3:]]
found = []
for name in os.listdir(proc):
    if not name.isdigit():
        continue
    try:
        with open(os.path.join(proc, name, "cmdline"), "rb") as handle:
            argv = handle.read().split(b"\0")
    except OSError:
        continue
    if argv[-1:] == [b""]:
        argv = argv[:-1]
    if argv == want:
        found.append(int(name))
if len(found) != 1:
    print("%d processes run the entry point, not 1: %s" % (len(found), sorted(found)))
    sys.exit(0)
try:
    with open(path, "rb") as handle:
        got = handle.read(64)
except OSError:
    print("missing")
    sys.exit(0)
print("ok" if got == b"%d\n" % found[0] else "it holds %r, not the entry point pid %d" % (got[:40], found[0]))'

# The two Hermes patches' own markers, each written once by its patch: the shell_hooks patch's comment line
# (box-image/vendor/hermes-shell-hooks-fail-closed.py, MARKER) and the Telegram patch's (patch_telegram_conflict.py,
# PATCH_MARKER). A test holds both equal to the scripts'. A base with upstream's Telegram fix has no marker and the
# fixed restart line instead (the build passes it as `upstream-fixed`).
SHELL_HOOKS_MARKER='approval.md patch (DATA-228): a non-zero exit without a block directive fails closed'
TELEGRAM_MARKER='agentvillage overlay patch'
TELEGRAM_UPSTREAM_FIXED='await self._start_polling_once(app, drop_pending_updates=False, error_callback=self._polling_error_callback_ref)'

# No Hermes managed scope, run by Hermes's interpreter on <dir> (/etc/hermes in the image; a test runs it on a folder of
# its own): <dir> absent (Hermes's default scope directory, a scope whenever it exists), and Hermes's own
# get_managed_dir() answering None (it also honours HERMES_MANAGED_DIR). Prints `ok` or what is wrong.
NOT_MANAGED_PY='import os, sys
path = sys.argv[1]
try:
    os.lstat(path)
except FileNotFoundError:
    pass
else:
    print("%s exists: Hermes reads it as a managed scope" % path)
    sys.exit(0)
from hermes_cli import managed_scope
found = managed_scope.get_managed_dir()
print("ok" if found is None else "Hermes answers managed scope %s" % found)'

# THE START's values: a community pair of the right shapes (test values), sleep mode on, one job enabled; and the
# exact bytes the supervisor writes for them (a test holds both equal to supervisor.py's own output).
START_AUDIENCE='agentvillage/imagecheck'
START_LABEL='Image check'
START_JOBS='daily_digest'
COMMUNITY_JSON='{"version": 1, "audience_id": "agentvillage/imagecheck", "share_label": "Image check"}'
POLICY_JSON='{"version": 1, "enabled": ["daily_digest"]}'
# approvald's PATH, the supervisor's own (APPROVALD_PATH).
APPROVALD_PATH='/usr/local/bin:/usr/bin:/bin'
# The supervisor's pidfile (PID_FILE) and the image's entry point, word by word (a test holds both equal to
# supervisor.py's and the Dockerfile's ENTRYPOINT).
PID_FILE='/run/av-supervisor.pid'
ENTRY_POINT='/usr/bin/python3 -I /opt/av-box/supervisor.py'
# The supervisor's HOLD line for an unprovisioned volume, its exit on the image's STOPSIGNAL (SIGINT: 128 + 2) and
# its refusal (78).
HOLD_LINE='av-box: hold reason=store-missing'
# The supervisor's line when it has closed a root-owned home and given it to hermes (supervisor.py ensure_home).
HOME_LINE='[supervisor] home /home/hermes: handed over'
STOP_EXIT=130
REFUSE_EXIT=78
START_WAIT_S=30

echo "image_check: $image against $commit"

# ---- the image's files ---------------------------------------------------------------------------------------------

if as_root /bin/cat /opt/av-box/pins.env >"$work/pins.env" 2>"$work/err"; then
  if cmp -s "$work/pins.env" "$pins_file"; then
    ok pins
  else
    failed pins "the image's /opt/av-box/pins.env is not this checkout's box-image/pins.env (another commit?)"
  fi
else
  failed pins "cannot read /opt/av-box/pins.env: $(err_tail)"
fi

if word=$(as_root /usr/bin/python3 -I -c "$ROOT_FILE_PY" /opt/av-box/OVERLAY_REF "$commit" 2>"$work/err"); then
  if [ "$word" = ok ]; then ok overlay_ref; else failed overlay_ref "/opt/av-box/OVERLAY_REF: $word"; fi
else
  failed overlay_ref "the check did not run: $(err_tail)"
fi

if as_root /usr/bin/test -f /opt/av-box/overlay/install/install.ts 2>"$work/err"; then
  ok overlay_installer
else
  failed overlay_installer "/opt/av-box/overlay/install/install.ts is not a file"
fi

# No entry hermes could write: every entry but a link is root's and has no group or other write bit (a link is
# judged by its target in the hygiene check below).
if found=$(as_root /usr/bin/find /opt/av-box/overlay ! -type l \( ! -user 0 -o -perm /022 \) -print 2>"$work/err"); then
  if [ -z "$found" ]; then
    ok overlay_read_only
  else
    failed overlay_read_only "not root's or writable by group or other: $(echo "$found" | head -n 5 | tr '\n' ' ')"
  fi
else
  failed overlay_read_only "find failed: $(err_tail)"
fi

# ---- the users -----------------------------------------------------------------------------------------------------

passwd=""
group=""
if passwd=$(as_root /usr/bin/getent passwd hermes approvald 2>"$work/err") \
  && group=$(as_root /usr/bin/getent group approvald 2>"$work/err"); then
  IFS=: read -r _ _ h_uid h_gid _ h_home _ <<EOF
$(echo "$passwd" | awk -F: '$1 == "hermes"')
EOF
  IFS=: read -r _ _ a_uid a_gid _ _ a_shell <<EOF
$(echo "$passwd" | awk -F: '$1 == "approvald"')
EOF
  IFS=: read -r g_name _ g_gid g_members <<EOF
$group
EOF
  if [ "$h_home" = /home/hermes ] && [ -n "$h_uid" ] && [ "$h_uid" != 0 ]; then
    ok user_hermes
  else
    failed user_hermes "hermes: uid '$h_uid', home '$h_home' (want /home/hermes, not root)"
  fi
  case "$a_shell" in /usr/sbin/nologin | /sbin/nologin) a_nologin=yes ;; *) a_nologin=no ;; esac
  if [ "$a_uid" = 10001 ] && [ "$g_name" = approvald ] && [ "$a_gid" = "$g_gid" ] && [ -z "$g_members" ] \
    && [ "$a_nologin" = yes ]; then
    ok user_approvald
  else
    failed user_approvald "approvald: uid '$a_uid' gid '$a_gid' shell '$a_shell'; group '$g_name' gid '$g_gid' members '$g_members' (want 10001, its own group with no members, nologin)"
  fi
  if [ -n "$h_uid" ] && [ "$h_uid" != "$a_uid" ] && [ -n "$h_gid" ] && [ "$h_gid" != "$a_gid" ]; then
    ok users_differ
  else
    failed users_differ "hermes $h_uid:$h_gid and approvald $a_uid:$a_gid share a uid or a group"
  fi
else
  failed user_hermes "getent failed: $(err_tail)"
  failed user_approvald "getent failed"
  failed users_differ "getent failed"
fi

# ---- the pinned programs -------------------------------------------------------------------------------------------

if got=$(as_root /opt/av-box/bin/bun --version 2>"$work/err") && [ "$got" = "$(pin BUN_VERSION)" ]; then
  ok bun_version
else
  failed bun_version "/opt/av-box/bin/bun --version gave '${got:-}' (want $(pin BUN_VERSION)): $(err_tail)"
fi

if got=$(as_root /opt/node/bin/node --version 2>"$work/err") && [ "$got" = "v$(pin NODE_VERSION)" ]; then
  ok node_version
else
  failed node_version "/opt/node/bin/node --version gave '${got:-}' (want v$(pin NODE_VERSION)): $(err_tail)"
fi

# As approvald, from an empty environment with the supervisor's PATH for it: the CLI approvald's loop runs.
if got=$(as_user approvald /usr/bin/env -i "PATH=$APPROVALD_PATH" /usr/local/bin/approval --version 2>"$work/err") \
  && [ "$got" = "$(pin APPROVAL_MD_VERSION)" ]; then
  ok approval_version
else
  failed approval_version "approval --version as approvald gave '${got:-}' (want $(pin APPROVAL_MD_VERSION)): $(err_tail)"
fi

# The launcher: root:root 0755, the pinned bytes, and bash reads it.
launcher=/opt/approvald/bin/approvald
if mode=$(as_root /usr/bin/stat -c '%U:%G %a %F' "$launcher" 2>"$work/err") \
  && sum=$(as_root /usr/bin/sha256sum "$launcher" 2>"$work/err") \
  && as_root /bin/bash -n "$launcher" 2>"$work/err"; then
  if [ "$mode" != "root:root 755 regular file" ]; then
    failed launcher "$launcher is '$mode' (want root:root 755 regular file)"
  elif [ "${sum%% *}" != "$(pin APPROVALD_LAUNCHER_SHA256)" ]; then
    failed launcher "$launcher's sha256 is not APPROVALD_LAUNCHER_SHA256"
  else
    ok launcher
  fi
else
  failed launcher "stat, sha256sum or bash -n failed: $(err_tail)"
fi

# ---- both Hermes patches -------------------------------------------------------------------------------------------

# The patched files, found as the build found them (image_hygiene.py, PATCHED_FILES_CODE).
shell_hooks=""
adapter=""
if patched=$(as_root /usr/bin/python3 -I /opt/av-box/build/image_hygiene.py hermes-patched 2>"$work/err"); then
  shell_hooks=$(echo "$patched" | sed -n 1p)
  adapter=$(echo "$patched" | sed -n 2p)
fi

# grep -c: the count on stdout, exit 1 for none; anything but a number is a failure of the run itself.
count_in() {
  local got
  got=$(as_root /bin/grep -c -F -- "$1" "$2" 2>"$work/err") || true
  case "$got" in '' | *[!0-9]*) echo "error" ;; *) echo "$got" ;; esac
}

if [ -z "$shell_hooks" ] || [ -z "$adapter" ]; then
  failed shell_hooks_patch "Hermes's interpreter did not name the patched files: $(err_tail)"
  failed telegram_patch "Hermes's interpreter did not name the patched files"
else
  n=$(count_in "$SHELL_HOOKS_MARKER" "$shell_hooks")
  if [ "$n" = 1 ]; then ok shell_hooks_patch; else failed shell_hooks_patch "$shell_hooks holds its marker $n times (want 1)"; fi
  n=$(count_in "$TELEGRAM_MARKER" "$adapter")
  if [ "$n" = 1 ]; then
    ok telegram_patch
  elif [ "$n" = 0 ] && [ "$(count_in "$TELEGRAM_UPSTREAM_FIXED" "$adapter")" = 1 ]; then
    echo "image_check: the base has upstream's Telegram fix; the patch is no longer needed"
    ok telegram_patch
  else
    failed telegram_patch "$adapter holds its marker $n times (want 1)"
  fi
fi

# ---- what hermes can do --------------------------------------------------------------------------------------------

# As hermes: a file in each root-owned folder must fail, and one in its own home must work (so the failures are
# the folders', not a broken touch). Prints `writable <folder>` for each folder it could write, then the control.
WRITE_SH='for d in "$@"; do if /bin/touch "$d/.image-check" 2>/dev/null; then echo "writable $d"; fi; done
/bin/touch /home/hermes/.image-check-control && echo "control $(/usr/bin/id -un)"'
dirs="/opt/av-box /opt/av-box/bin /opt/av-box/overlay /opt/av-box/overlay/install /opt/approvald /opt/approvald/bin"
dirs="$dirs /opt/node /opt/node/bin /opt/hermes"
[ -n "$shell_hooks" ] && dirs="$dirs $(dirname "$shell_hooks")"
[ -n "$adapter" ] && dirs="$dirs $(dirname "$adapter")"
# shellcheck disable=SC2086 # $dirs is a list of plain paths, split on purpose
if got=$(as_user hermes /bin/sh -c "$WRITE_SH" sh $dirs 2>"$work/err"); then
  if [ "$got" = "control hermes" ]; then
    ok hermes_cannot_write
  else
    failed hermes_cannot_write "$(echo "$got" | tr '\n' ' ')(want only 'control hermes')"
  fi
else
  failed hermes_cannot_write "the run as hermes failed: $(err_tail)"
fi

if got=$(as_user hermes /opt/av-box/bin/bun --version 2>"$work/err") && [ "$got" = "$(pin BUN_VERSION)" ]; then
  ok bun_as_hermes
else
  failed bun_as_hermes "bun --version as hermes gave '${got:-}': $(err_tail)"
fi

# The agent's own commands say `bun`, not its path (workspace/AGENTS.md's first-message gates, every skill script): run
# it by name in the shell the agent's terminal is, a login shell as hermes, whose /etc/profile sets PATH. From an empty
# environment, so a PATH the image or this container carries cannot stand in for it.
if got=$(as_user hermes /usr/bin/env -i HOME=/home/hermes /bin/bash -lc 'bun --version' 2>"$work/err") \
  && [ "$got" = "$(pin BUN_VERSION)" ]; then
  ok bun_on_agent_path
else
  failed bun_on_agent_path "bun by name in a login shell as hermes gave '${got:-}': $(err_tail)"
fi

# The installer has no help and no dry run: every run of install/install.ts installs. The cheapest run that
# changes nothing: Bun, as hermes, from the read-only checkout, with no network, runs install/config.ts as an entry
# (constants and imports only: node:*, ./paths, ./sleep_switch, ../skills/.../community and the npm package yaml
# from the build's node_modules), so the module graph resolves offline from the tree the control plane runs.
if in_image --user hermes --workdir /opt/av-box/overlay --entrypoint /opt/av-box/bin/bun "$image" \
  --no-env-file install/config.ts >"$work/out" 2>"$work/err"; then
  ok installer_import_as_hermes
else
  failed installer_import_as_hermes "bun --no-env-file install/config.ts as hermes failed: $(err_tail)"
fi

# No Hermes managed scope (the Dockerfile's /etc/hermes step): asked as hermes, the agent the install and the
# approval check run as, by Hermes's own interpreter and code (NOT_MANAGED_PY): /etc/hermes is absent and
# managed_scope.get_managed_dir() answers None. In managed scope the approval gate's self-check refuses every install.
if word=$(as_user hermes /opt/hermes/.venv/bin/python -I -c "$NOT_MANAGED_PY" /etc/hermes 2>"$work/err"); then
  if [ "$word" = ok ]; then ok hermes_not_managed; else failed hermes_not_managed "$word"; fi
else
  failed hermes_not_managed "Hermes's interpreter did not answer as hermes: $(err_tail)"
fi

# The build's last step again, in the finished image: the same line (a test holds it equal to the Dockerfile's).
if got=$(as_root /usr/bin/python3 -I /opt/av-box/build/image_hygiene.py check /opt/av-box/build/baseline.json --hermes-patched 2>"$work/err") \
  && [ "$(echo "$got" | tail -n 1)" = image_hygiene=clean ]; then
  ok hygiene
else
  failed hygiene "${got:-no output}: $(err_tail)"
fi

# ---- approvald and the agent's home --------------------------------------------------------------------------------

# In one container, as root, laid out with the image's own code (agent_home_check.py says what it holds): approvald's
# real hook judges the agent's own files as the agent's, still guards ~/.ssh, ~/.bashrc, another user's home and its
# own store, and guards everything again when the agent closes its home. Its lines, the classes of each call, are
# shown whatever the answer.
if in_image -i --user 0:0 --workdir / --entrypoint /usr/bin/python3 "$image" -I - \
  <"$here/agent_home_check.py" >"$work/agent_home" 2>"$work/err" \
  && [ "$(tail -n 1 "$work/agent_home")" = agent_home=ok ]; then
  sed 's/^/  /' "$work/agent_home"
  ok agent_home
else
  sed 's/^/  /' "$work/agent_home"
  failed agent_home "$(grep '^wrong ' "$work/agent_home" | tr '\n' ';' || true) $(err_tail)"
fi

# ---- THE START: the supervisor's first run ---------------------------------------------------------------------------

# Its state, or "gone".
# What the agent's shell sees, and where its home is mounted (start_agent_env_on_volume).
AGENT_ENV_SH='printf "%s\n%s\n%s\n" "$HOME" "$HERMES_HOME" "$(stat -c %m "$HOME")"'
AGENT_ENV_WANT='/home/hermes
/home/hermes/.hermes
/home/hermes'
state() { docker inspect -f '{{.State.Running}} {{.State.ExitCode}}' "$1" 2>/dev/null || echo gone; }
# Its stderr (docker logs gives the container's stderr on its own stderr).
stderr_of() { docker logs "$1" 2>&1 >/dev/null || true; }
# Wait up to <seconds> for the container to stop running; prints its final state.
wait_stopped() {
  local id=$1 left=$2 now
  while :; do
    now=$(state "$id")
    case "$now" in "true "*) ;; *) echo "$now"; return 0 ;; esac
    if [ "$left" -le 0 ]; then
      echo "$now"
      return 0
    fi
    sleep 1
    left=$((left - 1))
  done
}

# THE START's checks, in the order they print: when its `docker run` fails, each prints one FAILED line.
START_CHECKS='start_hold start_running start_community_file start_policy_file start_pidfile start_home start_agent_env_on_volume start_no_listener start_stop'

# As the control plane starts a box on a fresh volume, with no capability added: the community pair, sleep mode on,
# one job, and an empty anonymous volume at /home/hermes that Docker does not fill from the image (volume-nocopy),
# so its top is root's 0755, the shape of a fresh host volume, and the supervisor's hand-over is what makes it
# hermes's. Nothing is provisioned, so HOLD (store-missing) is the right answer, and the supervisor must stay up in
# it. The store's pin comes after HOLD, so no capability is needed here. The trap's `docker rm -v` removes the volume.
start=$(cid_file)
cid=""
if docker run -d --network none --cidfile "$start" --mount type=volume,dst=/home/hermes,volume-nocopy=true \
  -e "AV_COMMUNITY_AUDIENCE_ID=$START_AUDIENCE" -e "AV_COMMUNITY_SHARE_LABEL=$START_LABEL" \
  -e AV_SLEEP_MODE=1 -e "AV_COMMUNITY_JOBS=$START_JOBS" "$image" >/dev/null 2>"$work/err"; then
  cid=$(cat "$start")
fi
if [ -z "$cid" ]; then
  why="docker run failed: $(err_tail)"
  # shellcheck disable=SC2086 # a list of plain names, split on purpose
  for name in $START_CHECKS; do
    failed "$name" "$why"
  done
else
  logs=""
  left=$START_WAIT_S
  while :; do
    logs=$(stderr_of "$cid")
    case "$logs" in *"$HOLD_LINE"*) break ;; esac
    case "$(state "$cid")" in "true "*) ;; *) break ;; esac
    [ "$left" -le 0 ] && break
    sleep 1
    left=$((left - 1))
  done
  now=$(state "$cid")
  case "$logs" in
    *"$HOLD_LINE"*) ok start_hold ;;
    *) failed start_hold "no '$HOLD_LINE' (waited up to ${START_WAIT_S} s; (running, exit) is '$now'); stderr: $(echo "$logs" | tail -c 400 | tr '\n' ' ')" ;;
  esac
  case "$now" in
    "true "*) ok start_running ;;
    *) failed start_running "the supervisor is not running in HOLD ((running, exit) is '$now')" ;;
  esac

  # The supervisor's one-time writes, as root, in the root-owned /opt/av-box (supervisor.py write_community and
  # write_policy; this branch has both).
  for pair in "start_community_file /opt/av-box/community.json COMMUNITY_JSON" \
    "start_policy_file /opt/av-box/post-village-policy.json POLICY_JSON"; do
    set -- $pair
    if word=$(docker exec -u 0 "$cid" /usr/bin/python3 -I -c "$ROOT_FILE_PY" "$2" "${!3}" 2>"$work/err"); then
      if [ "$word" = ok ]; then ok "$1"; else failed "$1" "$2: $word"; fi
    else
      failed "$1" "docker exec failed: $(err_tail)"
    fi
  done

  # The supervisor's pidfile, which the host's go signal reads (supervisor.py write_pidfile): root's and 0644, owner
  # and mode in one read, then its content against the one process that runs the entry point, found by its command
  # line through /proc as root (SUPERVISOR_PID_PY): pid 1 under plain docker, but not assumed.
  # shellcheck disable=SC2086 # $ENTRY_POINT is the entry point's plain words, split on purpose
  if got=$(docker exec -u 0 "$cid" /usr/bin/stat -c '%U %a' "$PID_FILE" 2>"$work/err"); then
    if [ "$got" != "root 644" ]; then
      failed start_pidfile "$PID_FILE is '$got' (owner and mode; want 'root 644')"
    elif word=$(docker exec -u 0 "$cid" /usr/bin/python3 -I -c "$SUPERVISOR_PID_PY" /proc "$PID_FILE" $ENTRY_POINT \
      2>"$work/err"); then
      if [ "$word" = ok ]; then ok start_pidfile; else failed start_pidfile "$PID_FILE: $word"; fi
    else
      failed start_pidfile "docker exec failed: $(err_tail)"
    fi
  else
    failed start_pidfile "$PID_FILE cannot be read (missing?): $(err_tail)"
  fi

  # The fresh volume's top, root's 0755 when mounted, is hermes's after the start, closed to everyone but approvald's
  # group, which may only pass through (0710: open_home); owner, group and mode in one read, and the supervisor says
  # it handed it over (ensure_home): so the check passes on the hand-over itself, not on a directory the image
  # already had.
  if got=$(docker exec -u 0 "$cid" /usr/bin/stat -c '%U %G %a' /home/hermes 2>"$work/err"); then
    if [ "$got" != "hermes approvald 710" ]; then
      failed start_home "/home/hermes is '$got' (owner, group and mode; want 'hermes approvald 710')"
    else
      case "$(stderr_of "$cid")" in
        *"$HOME_LINE"*) ok start_home ;;
        *) failed start_home "/home/hermes is 'hermes approvald 710' but the supervisor's stderr has no '$HOME_LINE'" ;;
      esac
    fi
  else
    failed start_home "docker exec failed: $(err_tail)"
  fi

  # One home, on the volume (the pinned base's config has HERMES_HOME=/opt/data, off it). As the control plane's host
  # exec becomes the agent (runuser -u hermes -- bash --noprofile --norc -c), in this container, whose volume is at
  # /home/hermes: HOME is /home/hermes, HERMES_HOME is its .hermes, and the home's mount point is /home/hermes. So
  # the $HOME/.hermes/.env the control plane writes is the file Hermes reads, and a stop does not lose it.
  if got=$(docker exec -u 0 "$cid" runuser -u hermes -- bash --noprofile --norc -c "$AGENT_ENV_SH" 2>"$work/err"); then
    if [ "$got" = "$AGENT_ENV_WANT" ]; then
      ok start_agent_env_on_volume
    else
      failed start_agent_env_on_volume "HOME, HERMES_HOME and the home's mount point are '$(echo "$got" | tr '\n' ' ')' (want '$(echo "$AGENT_ENV_WANT" | tr '\n' ' ')')"
    fi
  else
    failed start_agent_env_on_volume "docker exec failed: $(err_tail)"
  fi

  # Nothing listens: no TCP and no unix-domain listener. With the image's ss when it has one (found by absolute path),
  # else (the pinned base has none) read from /proc/net by the image's python, as root (LISTEN_PY).
  if ! ss_bin=$(docker exec -u 0 "$cid" /bin/sh -c \
    'for p in /usr/bin/ss /bin/ss /usr/sbin/ss /sbin/ss; do if [ -x "$p" ]; then echo "$p"; break; fi; done' \
    2>"$work/err"); then
    failed start_no_listener "docker exec failed: $(err_tail)"
  elif [ -n "$ss_bin" ]; then
    if got=$(docker exec -u 0 "$cid" "$ss_bin" -H -ltnx 2>"$work/err"); then
      if [ -z "$got" ]; then ok start_no_listener; else failed start_no_listener "listening: $(echo "$got" | tr '\n' ' ')"; fi
    else
      failed start_no_listener "ss failed: $(err_tail)"
    fi
  elif got=$(docker exec -u 0 "$cid" /usr/bin/python3 -I -c "$LISTEN_PY" /proc/net 2>"$work/err"); then
    if [ -z "$got" ]; then
      ok start_no_listener
    else
      failed start_no_listener "listening (read from /proc/net, no ss): $(echo "$got" | tr '\n' ' ')"
    fi
  else
    failed start_no_listener "the image has no ss, and reading /proc/net failed: $(err_tail)"
  fi

  # docker stop sends the image's STOPSIGNAL (SIGINT); in HOLD the supervisor exits at once with 128 + 2. A kill
  # at the deadline would read 137.
  docker stop -t 20 "$cid" >/dev/null 2>"$work/err" || true
  now=$(state "$cid")
  if [ "$now" = "false $STOP_EXIT" ]; then
    ok start_stop
  else
    failed start_stop "after docker stop, (running, exit) is '$now' (want 'false $STOP_EXIT')"
  fi
fi

# A second start without the community pair: the supervisor refuses (78) before anything starts.
second=$(cid_file)
cid=""
if docker run -d --network none --cidfile "$second" "$image" >/dev/null 2>"$work/err"; then
  cid=$(cat "$second")
fi
if [ -z "$cid" ]; then
  failed start_without_community "docker run failed: $(err_tail)"
else
  now=$(wait_stopped "$cid" "$START_WAIT_S")
  logs=$(stderr_of "$cid")
  if [ "$now" = "false $REFUSE_EXIT" ]; then
    case "$logs" in
      *"refused to start"*) ok start_without_community ;;
      *) failed start_without_community "exit $REFUSE_EXIT but no 'refused to start' line" ;;
    esac
  else
    failed start_without_community "(running, exit) is '$now' (want 'false $REFUSE_EXIT' within ${START_WAIT_S} s)"
  fi
fi

if [ "$failures" -eq 0 ]; then
  echo "image_check result=ok ($passed checks)"
  exit 0
fi
echo "image_check result=FAILED $failures failed, $passed ok"
exit 1
