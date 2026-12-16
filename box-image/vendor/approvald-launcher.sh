#!/bin/bash
# The co-located approval.md daemon's launcher (DATA-228; docs/RAILWAY.md,
# "Co-located approval daemon"). build-checkpoint.js installs this file,
# root-owned 0755, at APPROVALD_BIN (default /opt/approvald/bin/approvald).
#
# The control plane's loop runs it as the approvald user with the tenant's
# 0600 env file already sourced:
#
#   ( set -a; . /var/lib/approvald/<tenant>/env; set +a; exec <APPROVALD_BIN> )
#
# It reads nothing from argv. It turns that environment into flags (core reads
# only the two serve credentials and, from approval-md 0.4.0, the listen
# target from its environment) and runs two children:
#
#   approval up    --dir <store> --no-preflight --no-web [--api-base <relay> | --no-telegram]
#   approval serve --dir <store> --listen <target> --hook-harness-cap <d> --hook-threads 4 --as <agent>
#
# `up` is the daemon (TTL sweep, sampling, QUEUE render) and the Telegram
# channel against the control plane's relay; it reads the policy's token_env
# and chat_id_env from this same environment. Without APPROVAL_RELAY_API_BASE
# the channel is left out (--no-telegram): the relay token is a relay
# credential and must never be sent to api.telegram.org. Both run with the
# store as their working directory, because `up` resolves its log against
# cwd and `serve` against --dir; one log needs both to agree. `serve` is the
# facade the Hermes hook dials (127.0.0.1:<port>, or unix:<path> once core
# has PR #569). Both carry `--dir <store>` in argv: that is how the control
# plane's count recognises a child that outlives this launcher.
#
# No secret is ever in an argv: the tokens reach each child through its
# environment only, and each child gets only the ones it uses (serve the two
# serve tokens, up the relay token). The policy is not rendered or attested
# here (DATA-250 does that in the root step): this launcher never writes
# APPROVAL.md. On an empty store it runs `approval init`, which never
# overwrites.
#
# DATA-259, a third child, only when APPROVAL_RELAY_SECRET is set (the root
# step writes it while APPROVAL_REVIEW_RELAY is on) AND `approval channel relay
# --help` succeeds (approval.md core #577; the same capability probe the root
# step's bootstrap attest uses):
#
#   approval channel relay --dir <store> --listen 127.0.0.1:4684 --proposer agent:edgeos-relay
#
# the EdgeOS route the control plane posts the resident's onboarding review to.
# It alone sees APPROVAL_RELAY_SECRET (up, serve, init and the probe run
# without it) and none of the three tokens. It is optional: its exit is said
# on stderr and stops nothing (the recorder must not fall with it), and it is
# started again after APPROVALD_RELAY_RESTART_S (default 30) seconds, so port
# 4684 is not left free for another uid for long. Until then the control
# plane's listener check answers relay_listener_down (or _foreign).
#
# When `up` or `serve` exits, the other is stopped and the launcher exits, so
# the loop restarts them. TERM, INT and HUP are forwarded to every child.
# Exit codes: the first child's status; 64 for an argument; 78 for a missing
# or malformed setting; 75 for a store it cannot enter or a failed init (the
# loop retries after its 2 s pause either way).
#
# DATA-367, the log: `up`'s stdout and stderr, and every line this launcher
# says (its refusals included), go to $APPROVAL_RUN_DIR/approvald.log
# (approvald 0600, in the run directory the root step makes), each line
# prefixed with its UTC time. The loop's own output is a detached session
# nobody reads, so without this a `up` that exits (a Telegram part refused,
# a bad env) leaves no trace on the box. Its own lines still go to stderr as
# before; `up`'s go to the log only (serve and the relay are unchanged). A
# run directory that is not an absolute plain path, not a directory, or not
# writable leaves `up` writing where it always did, and nothing else changes.
# A writer that dies (only KILL or the OOM killer can end it early) never
# takes the launcher with it: `say` stops writing to the log and the launcher
# still stops its children and exits with the first one's status. `up`
# itself then ends on its next write (EPIPE) and the loop restarts both with
# a fresh writer.
#
# The cap: the file never exceeds APPROVALD_LOG_MAX_BYTES (default 1 MiB,
# 1048576; never below 4096). A line that would take it past the cap first
# renames it to approvald.log.1 (replacing the previous one) and starts a new
# file, and a file already at the cap is rotated when the launcher starts, so
# the two files together hold at most twice the cap. A line is cut at 4096
# bytes (shorter only when the stamped line would not fit a cap that small).
# A rotation removes approvald.log.1 first, so a link planted there is
# replaced, never followed (a directory there cannot be removed and would
# receive the rotated file; only the approvald uid can plant one).
# One writer process (a process substitution
# reading fd 3) owns the file and its byte count; it ignores TERM, INT, HUP
# and PIPE and ends when every holder of fd 3 (this launcher and `up`) has
# closed it. On exit the launcher closes fd 3 and waits up to about 2 s for
# the writer to end, then reaps it, so its last lines are in the file and no
# exited writer is left for pid 1 to reap.
#
# No environment is ever written to it: nothing here runs under `set -x` or
# prints a variable's value, and the writer replaces any of the five secret
# values (the three tokens, the relay secret, the sender key) with
# <redacted> before a line reaches the file, should a child ever print one.
# The writer keeps those values as its positional parameters only and
# unsets the five variables, so nothing it forks (wc, mv, date) is handed one.

set -u
umask 077
PATH="${PATH:-/usr/local/bin:/usr/bin:/bin}"
export PATH

STOP_GRACE_S=10

# DATA-367: 1 when fd 3 is the log writer's pipe (open_log below); the writer's pid.
log_open=0
log_pid=

say() {
  printf 'approvald-launcher: %s\n' "$*" >&2
  # A dead writer must not end the launcher with SIGPIPE before it stops its
  # children: the write is made with PIPE ignored, and a failed one closes the log.
  if [ "$log_open" = 1 ]; then
    trap '' PIPE
    printf 'approvald-launcher: %s\n' "$*" >&3 2>/dev/null || log_open=0
    trap - PIPE
  fi
  return 0
}
die() {
  say "$1"
  exit "${2:-78}"
}

# DATA-367: the log writer. Its own process; reads lines on stdin until EOF,
# never exits before (a dead reader would end `up` with EPIPE).
LOG_LINE_MAX=4096
log_writer() {
  trap '' TERM INT HUP PIPE
  local f="$1" max="$2" line size n ts lim stamp=0
  # Bytes, not characters, for ${#line} and ${line:0:n}; UTC for the stamp.
  LC_ALL=C
  TZ=UTC0
  export LC_ALL TZ
  # bash 4.2 and later stamp with a builtin; older ones (macOS's 3.2) fork date.
  if [ "${BASH_VERSINFO[0]}" -gt 4 ] || { [ "${BASH_VERSINFO[0]}" -eq 4 ] && [ "${BASH_VERSINFO[1]}" -ge 2 ]; }; then stamp=1; fi
  set -- "${APPROVAL_SERVE_AGENT_TOKEN:-}" "${APPROVAL_SERVE_TENANT_TOKEN:-}" "${APPROVAL_RELAY_TOKEN:-}" "${APPROVAL_RELAY_SECRET:-}" "${APPROVAL_SENDER_KEY:-}"
  # The values live on as $1..$5 only: nothing this writer forks is handed one.
  unset APPROVAL_SERVE_AGENT_TOKEN APPROVAL_SERVE_TENANT_TOKEN APPROVAL_RELAY_TOKEN APPROVAL_RELAY_SECRET APPROVAL_SENDER_KEY
  size=$(wc -c 2>/dev/null <"$f")
  size=$((${size:-0} + 0))
  if [ "$size" -ge "$max" ]; then
    rm -f "$f.1" 2>/dev/null
    mv -f "$f" "$f.1" 2>/dev/null
    size=0
  fi
  while IFS= read -r line || [ -n "$line" ]; do
    for s in "$@"; do
      [ -n "$s" ] && line="${line//"$s"/<redacted>}"
    done
    if [ "$stamp" = 1 ]; then printf -v ts '%(%Y-%m-%dT%H:%M:%SZ)T' -1; else ts=$(date -u +%Y-%m-%dT%H:%M:%SZ); fi
    # Cut at LOG_LINE_MAX bytes, or shorter when the stamped line would not fit the cap.
    lim=$((max - ${#ts} - 2))
    [ "$lim" -le "$LOG_LINE_MAX" ] || lim=$LOG_LINE_MAX
    line="${line:0:$lim}"
    n=$((${#ts} + 1 + ${#line} + 1))
    if [ "$size" -gt 0 ] && [ $((size + n)) -gt "$max" ]; then
      rm -f "$f.1" 2>/dev/null
      mv -f "$f" "$f.1" 2>/dev/null
      size=0
    fi
    printf '%s %s\n' "$ts" "$line" >>"$f" 2>/dev/null && size=$((size + n))
    line=
  done
}

# Opens fd 3 onto the writer, or leaves log_open=0 (up then writes where it always did).
open_log() {
  local dir="${APPROVAL_RUN_DIR:-}" f max
  case "$dir" in /*) ;; *) return 1 ;; esac
  case "$dir" in *[!A-Za-z0-9._/-]* | *..*) return 1 ;; esac
  [ -d "$dir" ] && [ ! -L "$dir" ] && [ -w "$dir" ] || return 1
  f="$dir/approvald.log"
  # Only ever a regular file of this uid's: a link or anything else there is removed first.
  if [ -L "$f" ] || { [ -e "$f" ] && [ ! -f "$f" ]; }; then rm -f "$f" 2>/dev/null || return 1; fi
  : >>"$f" 2>/dev/null && chmod 0600 "$f" 2>/dev/null || return 1
  max="${APPROVALD_LOG_MAX_BYTES:-1048576}"
  case "$max" in '' | *[!0-9]*) max=1048576 ;; esac
  [ "${#max}" -le 12 ] || max=1048576
  [ "$max" -ge 4096 ] || max=4096
  # The writer's stdout and stderr are /dev/null for good (not saved copies of the launcher's).
  exec 3> >(exec >/dev/null 2>&1; log_writer "$f" "$max") || return 1
  log_pid=$!
  log_open=1
  trap close_log EXIT
}

# On exit: close fd 3 and reap the writer, so its last lines are written and no
# exited writer is left to pid 1. bash 4.4 and later can `wait` for a process
# substitution; 3.2 cannot ("not a child"), but reaps it itself, so the writer
# is polled until it has exited (a zombie in /proc) or is gone, for at most
# about 2 s: one a grandchild of up keeps the pipe open for is left to finish alone.
close_log() {
  [ -n "$log_pid" ] || return 0
  log_open=0
  exec 3>&-
  local i=0 st
  while [ "$i" -lt 20 ]; do
    if [ -r "/proc/$log_pid/stat" ]; then
      st=
      # The group's 2>/dev/null covers the redirection itself: the writer may exit between the -r test and
      # the open, and a bare `<file 2>/dev/null` opens the file before the 2> applies (bash prints the error).
      { read -r st <"/proc/$log_pid/stat"; } 2>/dev/null
      case "$st" in *") "[ZX]" "*) break ;; esac
    fi
    kill -0 "$log_pid" 2>/dev/null || break
    sleep 0.1
    i=$((i + 1))
  done
  [ "$i" -lt 20 ] && wait "$log_pid" 2>/dev/null
  return 0
}

open_log || say "APPROVAL_RUN_DIR is not a usable directory: approval up's output is not logged"

[ "$#" -eq 0 ] || die "takes no arguments; its settings come from the environment" 64

need() {
  # Presence only: a value is never printed (two of these are credentials).
  eval "[ -n \"\${$1:-}\" ]" || die "$1 is not set"
}
need APPROVAL_TENANT
need APPROVAL_STORE
need APPROVAL_SERVE_LISTEN
need APPROVAL_SERVE_HOOK_HARNESS_CAP
need APPROVAL_SERVE_AGENT_TOKEN
need APPROVAL_SERVE_TENANT_TOKEN

# The daemon id is the tenant id (a canonical lowercase uuid from the control
# plane); core's own pattern, at most 64 characters.
case "$APPROVAL_TENANT" in
  [a-z0-9]*) ;;
  *) die "APPROVAL_TENANT is not a daemon id" ;;
esac
case "$APPROVAL_TENANT" in
  *[!a-z0-9._-]*) die "APPROVAL_TENANT is not a daemon id" ;;
esac
[ "${#APPROVAL_TENANT}" -le 64 ] || die "APPROVAL_TENANT is not a daemon id"

# An absolute path of plain characters: the count splits argv at spaces, so a
# store path with a space (or anything stranger) would hide a child from it.
case "$APPROVAL_STORE" in
  /*) ;;
  *) die "APPROVAL_STORE must be an absolute path" ;;
esac
case "$APPROVAL_STORE" in
  *[!A-Za-z0-9._/-]* | *..*) die "APPROVAL_STORE must be [A-Za-z0-9._/-] only, without .." ;;
esac

# Two listen forms, passed through unchanged: tcp on loopback (today), and a
# unix socket by absolute path (approval-md with PR #569). Anything else is
# refused here rather than handed to serve.
case "$APPROVAL_SERVE_LISTEN" in
  127.0.0.1:*)
    port="${APPROVAL_SERVE_LISTEN#127.0.0.1:}"
    case "$port" in
      '' | *[!0-9]*) die "APPROVAL_SERVE_LISTEN must be 127.0.0.1:<port> or unix:<absolute path>" ;;
    esac
    ;;
  unix:/*)
    case "${APPROVAL_SERVE_LISTEN#unix:}" in
      *[!A-Za-z0-9._/-]* | *..*) die "APPROVAL_SERVE_LISTEN must be 127.0.0.1:<port> or unix:<absolute path>" ;;
    esac
    ;;
  *) die "APPROVAL_SERVE_LISTEN must be 127.0.0.1:<port> or unix:<absolute path>" ;;
esac

case "$APPROVAL_SERVE_HOOK_HARNESS_CAP" in
  *[!0-9a-z]*) die "APPROVAL_SERVE_HOOK_HARNESS_CAP must be a duration like 300s" ;;
esac

AGENT="${APPROVAL_AGENT:-agent:hermes}"
case "$AGENT" in
  agent:?*) ;;
  *) die "APPROVAL_AGENT must be agent:<id>" ;;
esac
case "${AGENT#agent:}" in
  *[!A-Za-z0-9._-]*) die "APPROVAL_AGENT must be agent:<id>" ;;
esac

command -v approval >/dev/null 2>&1 || die "approval is not on PATH ($PATH)"

export APPROVAL_DAEMON_ID="$APPROVAL_TENANT"
export APPROVAL_HERMES_HOME=/home/hermes/.hermes
# Every child runs with the AGENT's home as HOME. The hook anchors its guarded list
# on HOME: with the store there, every path under /home/hermes was "another user's home", so
# even the agent's own skill scripts came back files.write.guarded, whose floor no policy
# lifts (two cards on every first message). The daemon's own per-user state is named in the
# store, so nothing of the daemon's is read from or written to the agent's home; the store
# stays --dir and the working directory, as below.
export APPROVAL_STATE_DIR="$APPROVAL_STORE/state"
export HOME=/home/hermes
# HOME is the agent's, and the agent can write there, so nothing the daemon or its children
# read as configuration may come from it: git's global config and every XDG location point
# into the store. (Neither up nor serve runs npm or bun.)
export GIT_CONFIG_GLOBAL="$APPROVAL_STORE/gitconfig"
export XDG_CONFIG_HOME="$APPROVAL_STORE/xdg/config"
export XDG_CACHE_HOME="$APPROVAL_STORE/xdg/cache"
export XDG_DATA_HOME="$APPROVAL_STORE/xdg/data"
export XDG_STATE_HOME="$APPROVAL_STORE/xdg/state"

# DATA-259: the EdgeOS relay's secret moves into an unexported variable before
# any child starts, so only the relay (below) is ever handed it.
relay_secret="${APPROVAL_RELAY_SECRET:-}"
unset APPROVAL_RELAY_SECRET

# Both children run IN the store. `approval up` resolves its log, QUEUE.md
# and tasks directory against the working directory (approval-md
# src/cli/up.ts: --log/--out/--tasks default relative to cwd), while
# `approval serve --dir` resolves under --dir: from any other directory the
# daemon and the facade would write two different logs. `--dir` stays in
# both argv for the control plane's count.
cd "$APPROVAL_STORE" 2>/dev/null || die "cannot enter APPROVAL_STORE" 75

# Scaffold an empty store once. init appends nothing and never overwrites;
# the AV policy and its attestation are the root step's (DATA-250).
if [ ! -d "$APPROVAL_STORE/.approval" ]; then
  approval init --dir "$APPROVAL_STORE" --json >/dev/null </dev/null || die "approval init failed in $APPROVAL_STORE" 75
fi

up_args=(up --dir "$APPROVAL_STORE" --no-preflight --no-web)
if [ -n "${APPROVAL_RELAY_API_BASE:-}" ]; then
  up_args+=(--api-base "$APPROVAL_RELAY_API_BASE")
else
  up_args+=(--no-telegram)
  say "APPROVAL_RELAY_API_BASE is not set: approval up runs without the Telegram channel"
fi

serve_args=(serve --dir "$APPROVAL_STORE" --listen "$APPROVAL_SERVE_LISTEN"
  --hook-harness-cap "$APPROVAL_SERVE_HOOK_HARNESS_CAP" --hook-threads 4 --as "$AGENT")

up_pid=
serve_pid=
relay_pid=
stopping=0

stop_children() {
  local sig="$1"
  [ -n "$up_pid" ] && kill "-$sig" "$up_pid" 2>/dev/null
  [ -n "$serve_pid" ] && kill "-$sig" "$serve_pid" 2>/dev/null
  [ -n "$relay_pid" ] && kill "-$sig" "$relay_pid" 2>/dev/null
  return 0
}

alive() { [ -n "$1" ] && kill -0 "$1" 2>/dev/null; }

# TERM every child, wait up to STOP_GRACE_S for them to go, then KILL what is left.
reap_children() {
  stop_children TERM
  local waited=0
  while { alive "$up_pid" || alive "$serve_pid" || alive "$relay_pid"; } && [ "$waited" -lt $((STOP_GRACE_S * 10)) ]; do
    sleep 0.1
    waited=$((waited + 1))
  done
  stop_children KILL
  [ -n "$up_pid" ] && wait "$up_pid" 2>/dev/null
  [ -n "$serve_pid" ] && wait "$serve_pid" 2>/dev/null
  [ -n "$relay_pid" ] && wait "$relay_pid" 2>/dev/null
  return 0
}

on_signal() {
  stopping=1
  stop_children TERM
}
trap on_signal TERM INT HUP

# Each child sees only its own credentials. DATA-367: up's stdout and stderr
# go to the log when it is open; no other child holds the writer's pipe.
(
  unset APPROVAL_SERVE_AGENT_TOKEN APPROVAL_SERVE_TENANT_TOKEN
  [ "$log_open" = 1 ] && exec approval "${up_args[@]}" </dev/null >&3 2>&3 3>&-
  exec approval "${up_args[@]}" </dev/null
) &
up_pid=$!
(
  unset APPROVAL_RELAY_TOKEN
  exec approval "${serve_args[@]}" </dev/null 3>&-
) &
serve_pid=$!

# DATA-259: the EdgeOS relay, behind its secret and the capability probe.
start_relay() {
  (
    unset APPROVAL_SERVE_AGENT_TOKEN APPROVAL_SERVE_TENANT_TOKEN APPROVAL_RELAY_TOKEN
    APPROVAL_RELAY_SECRET="$relay_secret"
    export APPROVAL_RELAY_SECRET
    exec approval channel relay --dir "$APPROVAL_STORE" --listen 127.0.0.1:4684 --proposer agent:edgeos-relay </dev/null 3>&-
  ) &
  relay_pid=$!
  relay_started_at=$SECONDS
}
relay_wanted=0
relay_started_at=0
# A dead relay is started again after this many seconds (a port taken by another uid fails each
# start; the pause keeps that from spinning). A free 4684 is a port another uid could take.
RELAY_RESTART_S="${APPROVALD_RELAY_RESTART_S:-30}"
case "$RELAY_RESTART_S" in '' | *[!0-9]*) RELAY_RESTART_S=30 ;; esac
if [ -n "$relay_secret" ]; then
  case "$relay_secret" in
    *[!A-Za-z0-9_-]*) relay_secret_ok=0 ;;
    *) if [ "${#relay_secret}" -ge 24 ]; then relay_secret_ok=1; else relay_secret_ok=0; fi ;;
  esac
  if [ "$relay_secret_ok" != 1 ]; then
    say "APPROVAL_RELAY_SECRET is malformed: the EdgeOS relay is not started"
  elif approval channel relay --help >/dev/null 2>&1 </dev/null; then
    relay_wanted=1
    start_relay
  else
    say "approval channel relay is not in this approval.md: the EdgeOS relay is not started"
  fi
fi
[ "$relay_wanted" = 1 ] || relay_secret=

# Portable to any bash (no `wait -n`): poll the children, sleeping in a waited
# background `sleep` so a forwarded signal is handled at once.
first=
while [ "$stopping" = 0 ]; do
  if ! alive "$up_pid"; then
    first=up
    break
  fi
  if ! alive "$serve_pid"; then
    first=serve
    break
  fi
  if [ -n "$relay_pid" ] && ! alive "$relay_pid"; then
    wait "$relay_pid" 2>/dev/null
    say "approval channel relay exited ($?); approval up and serve keep running"
    relay_pid=
  fi
  if [ "$relay_wanted" = 1 ] && [ -z "$relay_pid" ] && [ $((SECONDS - relay_started_at)) -ge "$RELAY_RESTART_S" ]; then
    say "starting approval channel relay again"
    start_relay
  fi
  sleep 1 3>&- &
  wait "$!" 2>/dev/null
done

status=143
if [ "$first" = up ]; then
  wait "$up_pid" 2>/dev/null
  status=$?
  up_pid=
  say "approval up exited ($status); stopping approval serve"
elif [ "$first" = serve ]; then
  wait "$serve_pid" 2>/dev/null
  status=$?
  serve_pid=
  say "approval serve exited ($status); stopping approval up"
fi
reap_children
exit "$status"
