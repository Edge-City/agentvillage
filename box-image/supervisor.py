#!/usr/bin/env python3
"""The box image's root supervisor (v3 hosting spec 3.1 and 4.1; box agent design 2.1; box image plan B2).

It is the image's first process, as root, on Fly and Maritime. Railway boxes have no image and never run it.
It owns two children, started in this order: approvald (the approval daemon's launcher) and the Hermes gateway.

  - One-time checks, as root, before anything else: the named list, the user, the stop settings, the community
    record, the job policy and the home (below). Any refusal: exit 78, nothing started.
  - The ready check (ready_check): approvald's user and uid, its store and env file under the agent's home (owned
    by approvald, modes 0700 and 0600, opened through descriptors with no link followed), the image's overlay ref
    and the ref the last overlay install recorded on the volume. Not ready: HOLD. The supervisor starts nothing,
    writes `av-box: hold reason=<word>` (again only when the word changes), reaps orphans, and checks again only
    on SIGUSR1 (the control plane provisions by host exec, then sends it). HOLD never creates, chowns or
    initialises the store. A box with no approvald user, or an image with no overlay ref, is a refusal (78).
  - Ready: the store, as judged through its descriptor, is bind-mounted (by that descriptor) onto STORE_PIN, a
    root-made folder under /run, and checked through the pin (the same device and inode, approvald's, 0700, its
    env file approvald's and 0600). The home is the agent's, so no path through it is trusted after the check:
    approvald only ever sees the pin. A pin that fails: `av-box: refuse reason=store-pin`, exit 78. The pin is
    made once and detached on every way out. Then SOCKET_DIR is made fresh (emptied of the endpoint approvald
    binds, owned by approvald, 0755), so an endpoint there can only come from the approvald started next.
    approvald starts as its own user, in the pinned store, with HOME, TMPDIR and PATH only, through the control
    plane's own loop form: a shell that sources the env file and execs the launcher. The supervisor never reads,
    parses or logs the env file's values.
  - It waits, polling every 0.2 s for at most AV_BOX_APPROVALD_READY_S (default 30 s), until SOCKET exists, is a
    unix-domain endpoint (S_ISSOCK) and approvald's uid owns it. approvald exits first, or the bound passes:
    approvald's group is stopped, `av-box: approvald not ready`, exit 69, and the gateway never starts.
  - It starts the gateway (`hermes gateway run --external-supervisor`) as the non-root user AV_BOX_USER (default
    `hermes`), with a fresh environment that holds only the names in `hermes-env.names` that the host env sets
    (`env -i` plus the named list, done with exec's own env so no value appears in an argv) and GATEWAY_CONSTANTS,
    HOME and the working directory its passwd home. Anything else in the host env (host tokens, the stop settings)
    never reaches Hermes.
    Its tree runs under RLIMIT_NPROC GATEWAY_NPROC and nice +GATEWAY_NICE (gateway_limits); approvald does not.
    Past 80 percent of the cap, one line `av-box: gateway-nproc-high` (TaskWatch, a count each minute).
    approvald must still be alive at that moment (a reap just before); else `av-box: approvald exited`, exit 69.
  - While both run: approvald exits (any status) -> the gateway is stopped, exit 69; approvald is never
    restarted. The gateway exits 75 (Hermes's own restart under --external-supervisor) -> it is started again, at
    most 5 restarts in any 600 s; the sixth is `av-box: gateway restart limit`, approvald is stopped, exit 69. The
    gateway exits otherwise -> approvald is stopped and the supervisor exits with the gateway's code.
  - On SIGINT or SIGTERM: the same signal to the gateway only; when it has gone, or its grace (AV_BOX_STOP_GRACE_S,
    default 15 s) has passed, its process group is killed; then SIGTERM to approvald, its own grace
    (AV_BOX_APPROVALD_STOP_GRACE_S, default 12 s), and its process group is killed. Exit 128 + the signal. The two
    graces plus 2 s must fit in the host's stop timeout (AV_BOX_STOP_TIMEOUT_S, default 30 s), or it refuses (78).
  - Before the one-time checks pass, the home: the user's passwd home (/home/hermes in the image), never the host
    env's HOME, made sure to be a real directory the user owns (ensure_home): the control plane mounts the box's
    volume directly on it, so a fresh one is root's. A link, not a directory or someone else's: exit 78. Then
    approvald's group gets search (x) on that one directory, nothing more (open_home): it judges the paths the agent
    writes to, and one it cannot look up it treats as another user's home.
  - The community record (AV_COMMUNITY_AUDIENCE_ID and AV_COMMUNITY_SHARE_LABEL from the host env, never passed on)
    goes to a root-owned file the plugins read and the agent cannot write (write_community). Without both: 78.
  - The community's job list (AV_COMMUNITY_JOBS from the host env, never passed on) goes to a root-owned policy
    file beside it, as AV_SLEEP_MODE says (write_policy). Sleep mode on and a malformed list: 78.
  - The pidfile (PID_FILE, root's, 0644): its pid, written as root once SIGUSR1 is handled and before the checks,
    removed on every way out of main, so the host's go signal finds the supervisor without assuming pid 1. A
    failed write is one line and the box goes on (write_pidfile).
  - On Fly (v3 O1b), as root, after the home and before HOLD: the suspend-only proxy for Fly's machine socket
    (setup_fly_proxy). Fly's socket at /.fly/api is bind-mounted onto FLY_REAL in a folder only root can reach; a
    socket the supervisor makes (root, the gateway user's group, 0660) is bind-mounted over /.fly/api, and the proxy
    child (fly_proxy.py, as root) passes exactly one request: this machine's suspend. A setup that fails is undone
    and the box starts all the same (`av-box: fly-proxy state=failed`). The proxy is the third child: its exit is one
    line (`av-box: fly-proxy exited`), it is never restarted and never a reason to exit. On every way out after a
    setup that started, after approvald has stopped, its group is killed and both mounts are detached.
  - It opens no port and reads no input; its one listening socket is the Fly proxy's unix-domain socket, made for
    that child. Everything it runs as root it names by absolute path (/bin/sh, /usr/bin/python3).

Standard library only: it runs before anything is installed for it.
"""
import errno
import json
import os
import pwd
import re
import resource
import select
import signal
import socket
import stat
import subprocess
import sys
import time
from collections import deque
from pathlib import Path

NAMES_FILE = Path(__file__).resolve().parent / "hermes-env.names"
#: --external-supervisor (Hermes v2026.9.24, hermes_cli/subcommands/gateway.py): an in-chat restart or update exits
#: back to this process with status 75 instead of spawning a detached gateway this process did not start.
DEFAULT_COMMAND = ["hermes", "gateway", "run", "--external-supervisor"]
DEFAULT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
#: THE STOP SETTINGS, from the host env and never passed to a child. A value that is not a number of seconds in
#: (0, max] is a refusal (exit 78); unset or empty, the default. The two graces run one after the other (the
#: gateway's, then approvald's), so their sum plus STOP_MARGIN_S (the kills and the reaping) must fit in the host's
#: stop timeout, which the control plane sets at create (30 s) and passes as AV_BOX_STOP_TIMEOUT_S. All proposals
#: until the flush time is measured (plan B3).
GRACE_SECONDS = 15.0
GRACE_VAR = "AV_BOX_STOP_GRACE_S"
MAX_GRACE_SECONDS = 300.0
APPROVALD_GRACE_SECONDS = 12.0
APPROVALD_GRACE_VAR = "AV_BOX_APPROVALD_STOP_GRACE_S"
MAX_APPROVALD_GRACE_SECONDS = 60.0
STOP_TIMEOUT_SECONDS = 30.0
STOP_TIMEOUT_VAR = "AV_BOX_STOP_TIMEOUT_S"
MAX_STOP_TIMEOUT_SECONDS = 300.0
STOP_MARGIN_S = 2.0
#: How long approvald has to make its endpoint, and how often the supervisor looks.
READY_SECONDS = 30.0
READY_VAR = "AV_BOX_APPROVALD_READY_S"
MAX_READY_SECONDS = 120.0
READY_POLL_S = 0.2
EX_CONFIG = 78
EX_UNAVAILABLE = 69
EX_NOT_STARTED = 127
#: Hermes's "restart me" status (gateway/restart.py GATEWAY_SERVICE_RESTART_EXIT_CODE), and the restart limit: a
#: restart is a start after an exit 75 (the first start is not one); at most RESTART_LIMIT in any RESTART_WINDOW_S.
RESTART_STATUS = 75
RESTART_LIMIT = 5
RESTART_WINDOW_S = 600.0
#: THE GATEWAY'S LIMITS (O.196), set in the gateway's child after the switch to its user and before exec, so a
#: starved box still runs the control plane's root exec (a stricter approval choice). Never root, approvald or this.
#: RLIMIT_NPROC, soft and hard: Linux counts every process and thread of the user, so the agent's user as a whole.
GATEWAY_NPROC = 512
#: The gateway's nice increment, on the supervisor's own (0 unless the host set one): root's exec runs first.
GATEWAY_NICE = 10
#: The gateway user's tasks (threads included) are counted at most this often while it runs.
NPROC_CHECK_S = 60.0
#: Above this share of GATEWAY_NPROC: one line `av-box: gateway-nproc-high tasks=<n> cap=<GATEWAY_NPROC>`.
NPROC_WARN_SHARE = 0.8
#: Where the count is read. Like the paths below, only a test points it elsewhere.
PROC_ROOT = "/proc"
#: Every deadline and the restart window are read on this clock (a test steps it; nothing else sets it).
CLOCK = time.monotonic
#: COMMUNITY AUDIENCE (v3 O2a; hosting spec v8 8.0 item 10): the control plane's community record for this box, as
#: two host env values, written for the plugins to a root-owned file in this root-owned folder (village-memory's
#: community_audience, community.ts communityAudience read it). Not in hermes-env.names: Hermes never sees the names,
#: and an agent's `.env` cannot change what the plugins read. Neither set: the box does not start (review S2 on
#: ov#647): the readers take a missing file for Edge City India 2026, the Railway path, which never runs this image,
#: so a Fly machine whose env lost the pair would otherwise run as India; the control plane sets India's pair
#: explicitly for an India box on an image host. The shapes are the readers' own (a test holds them together).
COMMUNITY_FILE = Path("/opt/av-box/community.json")
AUDIENCE_VAR = "AV_COMMUNITY_AUDIENCE_ID"
LABEL_VAR = "AV_COMMUNITY_SHARE_LABEL"
AUDIENCE_ID_SHAPE = re.compile(r"agentvillage/[a-z0-9]{1,63}")
SHARE_LABEL_SHAPE = re.compile(r"[A-Z0-9](?:[A-Za-z0-9 .-]{0,62}[A-Za-z0-9])?")
#: THE COMMUNITY'S JOB LIST (v3 O4; Fly path spec v2.1, 2.8): the control plane's list of the post-village jobs that
#: are on for this box, as one host env value, a comma list of policy keys (no spaces), written for the overlay to a
#: root-owned file beside the community record, so the agent cannot open its own gate. The body is the overlay's own
#: policy shape, `{"version": 1, "enabled": [...]}` (post-village-policy.ts parsePostVillagePolicy), the keys in
#: POLICY_KEYS order (POST_VILLAGE_KEYS's: a test holds the two equal). Not in hermes-env.names. What a value does
#: depends on sleep mode (write_policy; README: the table).
POLICY_FILE = Path("/opt/av-box/post-village-policy.json")
JOBS_VAR = "AV_COMMUNITY_JOBS"
POLICY_KEYS = ("daily_digest", "opportunity_midday", "opportunity_evening", "negotiation_summary", "pending_alert",
               "zzz_pairs", "zzz_event_autonomy", "zzz_owner_repeating", "welcome_seed")
#: The overlay's sleep switch, read here as it reads it (install/sleep_switch.ts TRUTHY and sleepModeOn: the value
#: trimmed as JavaScript's trim() trims, lowercased, one of these words; a test holds both equal). Only the host env
#: is read: never $HERMES_HOME/.env, the agent's own file.
SLEEP_MODE_VAR = "AV_SLEEP_MODE"
TRUTHY = ("1", "true", "yes", "on")
JS_TRIM = ("\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
           "\u2028\u2029\u202f\u205f\u3000\ufeff")  # ECMAScript WhiteSpace and LineTerminator; str.strip() differs
#: THE AGENT'S HOME (lead ruling on ov#647 review N1; F-37 run 1c item 5): /home/hermes on every host, as on Railway.
#: The Dockerfile makes it the user's passwd home (the pinned base had /opt/data). The child's HOME is that passwd
#: home whatever the host env says (HOME is not on hermes-env.names), and so is its cwd. The control plane mounts the
#: box's volume directly at /home/hermes, so at start it may be a fresh, root-owned mount hiding the image's
#: directory: ensure_home closes its top (HOME_MODE) and hands it to the user, as root, before the drop.
#: HERMES'S DATA FOLDER (F-37 run 1c C24): <home>/.hermes, given to the child whatever the host env says, as HOME is.
#: The pinned base's image config sets HERMES_HOME=/opt/data, a folder off the box's volume, and a container's
#: processes inherit an image's ENV: passed on as it came, Hermes would read /opt/data/.env, never the
#: $HOME/.hermes/.env the control plane's setEnv writes, and keep its state where a stop loses it. The Dockerfile sets
#: the same value for the processes this supervisor does not start (the control plane's host exec).
HERMES_DIR = ".hermes"
#: SET IN THE GATEWAY'S ENVIRONMENT AS CONSTANTS, whatever the host env says (none is on hermes-env.names).
#: HERMES_GATEWAY_EXTERNAL_SUPERVISOR=1 (Hermes v2026.9.24, hermes_cli/main.py _under_gateway_supervisor,
#: gateway/restart.py): the gateway runs under this supervisor from its first line, so its home is the HERMES_HOME
#: given here and never one a profile pointer file in the home names. The gate hardening patch refuses the name from
#: every env file and config value.
#: HERMES_HOME_MODE=0701 (Hermes v2026.9.24, hermes_constants.py apply_secure_dir_policy): the mode Hermes gives its
#: home and the folders it keeps in it, "pass through, no listing" for others. Others are approvald only: the home
#: above is closed to everyone but the agent and approvald's group (open_home). Unset, Hermes closes .hermes to 0700
#: and approvald can look up nothing the agent writes there. The Dockerfile sets it for host execs too, and
#: patch_home_mode.py makes Hermes's credential saves keep it.
GATEWAY_CONSTANTS = {"HERMES_GATEWAY_EXTERNAL_SUPERVISOR": "1", "HERMES_HOME_MODE": "0701"}
#: A home made or handed over here: useradd -m's on Debian trixie, the base's distribution (Railway's, by cp notes).
HOME_MODE = 0o700
#: What open_home adds to the home for approvald's group: search (x), so it can look up a path whose name it was
#: given. No listing (r) and no write (w), and what it may do with what it finds is each file's own mode.
HOME_SEARCH = 0o010
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
#: A file opened for a look (fstat) or a short read: no link followed, and a fifo the agent planted never blocks.
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
#: Where ensure_home's walk starts, itself checked like every directory below it: "/" in the image, always. A
#: constant in this root-owned file, read from no env variable and no file, so neither the host env nor the agent can
#: move it; only a test that imports the module points it at its own folder (CI's /tmp is 1777, not root's).
WALK_ROOT = "/"
#: APPROVALD (box image plan B2, section 7). Every path below is a constant of this root-owned file, like WALK_ROOT:
#: no env variable and no file moves one; only a test that imports the module points them at its own folder.
#: The user and its uid, which the hook checks the endpoint's owner against (AV_APPROVAL_DAEMON_UID, 10001).
APPROVALD_USER = "approvald"
APPROVALD_UID = 10001
#: The control plane's launcher, root's in the image (`approval up` and `approval serve`).
APPROVALD_BIN = "/opt/approvald/bin/approvald"
#: The store, on the volume under the agent's home (lead ruling: a missing or wrongly owned store is HOLD, never a
#: fresh init), and the env file the control plane writes into it (the values never pass through this process).
STORE_DIR = "/home/hermes/.approvald"
STORE_MODE = 0o700
ENV_FILE = "/home/hermes/.approvald/env"
ENV_MODE = 0o600
#: approvald's environment, exactly: HOME (the store), TMPDIR (the store's run/) and this PATH. The loop form is
#: the control plane's own (sandbox-exec.js): `set -a` exports what the env file sets, then exec the launcher.
APPROVALD_PATH = "/usr/local/bin:/usr/bin:/bin"
APPROVALD_SHELL = "/bin/sh"
APPROVALD_LOOP = 'set -a; . "$1"; set +a; exec "$2"'
#: The unix-domain endpoint approvald binds (the env file's APPROVAL_SERVE_LISTEN names it), in a root-made folder
#: outside the store so the store stays 0700 and the hook can still reach it.
SOCKET_DIR = "/run/av-approvald"
SOCKET_DIR_MODE = 0o755
SOCKET = "/run/av-approvald/serve.sock"
#: THE STORE'S PIN. The store sits in the agent's home, and the agent owns the home: after the check, the path
#: /home/hermes/.approvald can be renamed aside and replaced at any moment, so no path through the home is trusted
#: once the store has been judged. Root keeps the descriptor it judged the store on and bind-mounts that directory
#: (by /proc/self/fd/<fd>, not by path) onto this root-made folder, checks through the pin that it is the same
#: directory (device and inode), and from then on approvald sees only the pin: its working directory, HOME,
#: TMPDIR and the env file it sources. The pin is made once per supervisor and detached on the way out.
STORE_PIN = "/run/av-approvald-store"
STORE_PIN_MODE = 0o755
#: THE SUPERVISOR'S PIDFILE: this process's pid in decimal and one newline, root's, 0644, in the root-owned /run.
#: The control plane sends SIGUSR1 to the pid it reads here: on a host that runs its own init the image's entry
#: point is not pid 1. A pointer, not a proof: the reader still checks the process (argv, exe, uid 0) before it
#: signals. Written as soon as SIGUSR1 is handled and removed on every way out of main; a supervisor killed by
#: SIGKILL leaves it, which is why the reader checks. Like the paths above, only a test that imports the module
#: points it elsewhere.
PID_FILE = "/run/av-supervisor.pid"
#: Written only by a supervisor running as this uid (root, in the image); any other skips it, silently. Only a test
#: that imports the module sets it to its own uid.
PID_FILE_UID = 0
#: mount(2) and umount2(2) flags (Linux).
MS_BIND = 4096
MNT_DETACH = 2
UMOUNT_NOFOLLOW = 8
#: The overlay commit the image was built from (root's, in the image), and the one the last install on the volume
#: recorded (one line, the agent's file: faking it skips only an install of files the agent can already edit).
OVERLAY_REF_FILE = "/opt/av-box/OVERLAY_REF"
INSTALLED_REF_FILE = "/home/hermes/.hermes/av-events/installed-overlay-ref"
REF_MAX_BYTES = 4096
#: THE FLY MACHINE SOCKET (v3 O1b). Fly mounts its Machines API socket at FLY_API, root's: user hermes cannot open it,
#: and handing it to the agent's group would hand the agent's shell the whole Machines API. So root keeps it,
#: bind-mounted onto FLY_REAL inside FLY_DIR (root's, 0700), binds a socket of its own (FLY_PROXY_SOCK: root, the
#: gateway user's primary group, FLY_PROXY_MODE) over FLY_API, and the proxy child passes one request. Every path is a
#: constant of this root-owned file, like WALK_ROOT; only a test points them at its own folder. FLY_REAL is
#: fly_proxy.py's REAL_SOCKET, and the shapes are its own (a test holds the two files together).
FLY_APP_VAR = "FLY_APP_NAME"
FLY_MACHINE_VAR = "FLY_MACHINE_ID"
FLY_APP_SHAPE = re.compile(r"[a-z0-9][a-z0-9-]{0,62}")
FLY_MACHINE_SHAPE = re.compile(r"[a-z0-9]{1,32}")
FLY_API = "/.fly/api"
FLY_DIR = "/run/av-fly"
FLY_DIR_MODE = 0o700
FLY_REAL = "/run/av-fly/real.sock"
FLY_PROXY_SOCK = "/run/av-fly/proxy.sock"
FLY_PROXY_MODE = 0o660
FLY_PROXY_BACKLOG = 8
#: The proxy child: the image's root interpreter (the build checks it is root's), isolated, the script in /opt/av-box.
FLY_PROXY_PYTHON = "/usr/bin/python3"
FLY_PROXY_SCRIPT = "/opt/av-box/fly_proxy.py"
FLY_PROXY_PATH = "/usr/bin:/bin"
FLY_PROXY_FD = 3
FLY_STEPS = {2: "fly-socket", 3: "folder", 4: "mount-real", 5: "proxy-socket", 6: "mount-api", 7: "proxy-child"}


def log(message):
    print(f"[supervisor] {message}", file=sys.stderr, flush=True)


def say(line):
    """One of the fixed `av-box: ...` lines the control plane reads (no value from the environment, ever)."""
    print(line, file=sys.stderr, flush=True)


def named_list(path=NAMES_FILE):
    lines = path.read_text().splitlines()
    return [line.strip() for line in lines if line.strip() and not line.lstrip().startswith("#")]


def child_env(host_env, names):
    """Only the named variables the host sets; PATH always, so the command can be found."""
    env = {name: host_env[name] for name in names if name in host_env}
    env.setdefault("PATH", DEFAULT_PATH)
    return env


def _seconds(host_env, var, default, most):
    """`var` from the host env as seconds in (0, most]; unset or empty: `default`. Anything else is a refusal
    (ValueError, exit 78), whose message names the variable, never its value."""
    raw = host_env.get(var, "").strip()
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError:
        value = float("nan")
    if 0 < value <= most:  # nan and inf fail here
        return value
    raise ValueError(f"{var} is not a number of seconds in (0, {most:g}]")


def grace_seconds(host_env):
    """The gateway's stop grace: AV_BOX_STOP_GRACE_S, default 15 s, at most 300."""
    return _seconds(host_env, GRACE_VAR, GRACE_SECONDS, MAX_GRACE_SECONDS)


def approvald_grace_seconds(host_env):
    """approvald's stop grace: AV_BOX_APPROVALD_STOP_GRACE_S, default 12 s, at most 60."""
    return _seconds(host_env, APPROVALD_GRACE_VAR, APPROVALD_GRACE_SECONDS, MAX_APPROVALD_GRACE_SECONDS)


def ready_seconds(host_env):
    """The bound on approvald's readiness: AV_BOX_APPROVALD_READY_S, default 30 s, at most 120."""
    return _seconds(host_env, READY_VAR, READY_SECONDS, MAX_READY_SECONDS)


def stop_timeout_seconds(host_env):
    """The host's stop timeout: AV_BOX_STOP_TIMEOUT_S, default 30 s, at most 300."""
    return _seconds(host_env, STOP_TIMEOUT_VAR, STOP_TIMEOUT_SECONDS, MAX_STOP_TIMEOUT_SECONDS)


def stop_settings(host_env):
    """(gateway grace, approvald grace, readiness bound): refused (ValueError) when the two graces plus
    STOP_MARGIN_S do not fit in the host's stop timeout, so the host never cuts the stop short."""
    grace, approvald_grace = grace_seconds(host_env), approvald_grace_seconds(host_env)
    ready, timeout = ready_seconds(host_env), stop_timeout_seconds(host_env)
    if grace + approvald_grace + STOP_MARGIN_S > timeout:
        raise ValueError(f"{GRACE_VAR} {grace:g} s + {APPROVALD_GRACE_VAR} {approvald_grace:g} s + "
                         f"{STOP_MARGIN_S:g} s is more than {STOP_TIMEOUT_VAR} {timeout:g} s")
    return grace, approvald_grace, ready


def write_community(host_env, path=COMMUNITY_FILE):
    """Write the community record for the plugins (0644, replaced whole). A pair not set, half set or misshapen
    raises ValueError: the box does not start, rather than share as Edge City India 2026 (no pair) or label a
    community's lines with another's name. A refusal leaves the disk as it was: a file left from an earlier start
    is not removed, since no file reads as India, the very default a refusal must not fall back to."""
    audience, label = host_env.get(AUDIENCE_VAR, ""), host_env.get(LABEL_VAR, "")
    if not audience and not label:
        raise ValueError(f"neither {AUDIENCE_VAR} nor {LABEL_VAR} is set: an image box must name its community")
    if not (AUDIENCE_ID_SHAPE.fullmatch(audience) and audience != "agentvillage/private"
            and SHARE_LABEL_SHAPE.fullmatch(label) and label.lower() != "private"):
        raise ValueError(f"{AUDIENCE_VAR} and {LABEL_VAR} must both be set, an agentvillage/ id and a label")
    body = json.dumps({"version": 1, "audience_id": audience, "share_label": label}) + "\n"
    _replace_file(path, body)
    return body


def _replace_file(path, body):
    """`body` to `path`, root's file in a root-owned folder, 0644 whatever the umask, replaced whole: written to a
    fresh temp file beside it (O_EXCL, O_NOFOLLOW), synced, then renamed over it."""
    temp = path.with_name(f".{path.name}.tmp")
    try:
        temp.unlink()
    except FileNotFoundError:
        pass
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o644)
    try:
        os.fchmod(fd, 0o644)  # whatever the umask
        os.write(fd, body.encode("ascii"))
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(temp, path)


def write_pidfile(path=PID_FILE):
    """This process's pid and one newline to `path` (_replace_file: a root file in the root-owned /run, 0644 whatever
    the umask, a fresh temp renamed over the name, so a file left there by an earlier process, or a link, is replaced
    and never followed). Returns the pid written. A failed write never stops the box: one line, the temp and any file
    at the name removed (a stale pid is never left to be read), and None; the control plane then finds the
    supervisor by its process match."""
    path = Path(path)
    pid = os.getpid()
    try:
        _replace_file(path, f"{pid}\n")
    except OSError as err:
        log(f"pidfile {path}: not written ({errno.errorcode.get(err.errno, err.errno)})")
        for leftover in (path.with_name(f".{path.name}.tmp"), path):
            try:
                leftover.unlink()
            except OSError:
                pass
        return None
    return pid


def remove_pidfile(pid, path=PID_FILE):
    """Remove `path` on the way out, only from the process that wrote it (`pid`, write_pidfile's answer: a forked
    child that fails before its exec must never remove it) and only while it still holds that pid (another
    process's file, or a link, is left as it is). Best effort: an error is ignored."""
    if pid is None or os.getpid() != pid:
        return
    try:
        fd = os.open(path, FILE_FLAGS)
        try:
            held = os.read(fd, 64)
        finally:
            os.close(fd)
        if held == f"{pid}\n".encode("ascii"):
            os.unlink(path)
    except OSError:
        pass


def sleep_mode_on(host_env):
    """AV_SLEEP_MODE as the overlay's sleepModeOn reads it from an environment: on only for a TRUTHY word."""
    return host_env.get(SLEEP_MODE_VAR, "").strip(JS_TRIM).lower() in TRUTHY


def job_keys(raw):
    """The keys of the comma list `raw`, in POLICY_KEYS order; None when it is malformed: an item that is not one of
    the keys (an empty item, so a leading, trailing or doubled comma; a space; a capital; any other character) or a
    key named twice."""
    items = raw.split(",")
    if any(item not in POLICY_KEYS for item in items) or len(set(items)) != len(items):
        return None
    return [key for key in POLICY_KEYS if key in items]


def write_policy(host_env, path=POLICY_FILE):
    """Write the community's job list for the overlay (0644, replaced whole) when the table says to, and return its
    body (None when no file is written). AV_COMMUNITY_JOBS against sleep mode:
      - on, a valid list: written, those keys enabled;
      - on, unset or empty: written with no key enabled (every covered job is refused);
      - on, malformed: ValueError (exit 78), nothing written;
      - off, unset or empty: nothing written, nothing touched (the box before this change);
      - off, malformed: ignored, nothing written, one line naming the variable;
      - off, a valid list: written (the list is the control plane's word either way).
    A refusal leaves the disk as it was, as write_community's does. No message ever holds the value."""
    raw = host_env.get(JOBS_VAR, "")
    on = sleep_mode_on(host_env)
    if not raw:
        if not on:
            return None
        enabled = []
    else:
        enabled = job_keys(raw)
        if enabled is None and on:
            raise ValueError(f"{JOBS_VAR} is not a comma list of known job keys, each named once, and "
                             f"{SLEEP_MODE_VAR} is on")
        if enabled is None:
            log(f"{JOBS_VAR} is not a comma list of known job keys: ignored ({SLEEP_MODE_VAR} is off), "
                f"no policy file written")
            return None
    body = json.dumps({"version": 1, "enabled": enabled}) + "\n"
    _replace_file(path, body)
    return body


class _AgentPath(Exception):
    """A directory in the agent's own part of a path (its home or below) is missing, a link or not a directory."""

    def __init__(self, err):
        super().__init__(err)
        self.errno = err


def _open_dir(name, dir_fd, what):
    """`name` in the directory `dir_fd`, opened as a directory without following a link (FileNotFoundError when
    there is nothing there; ValueError for a link or anything not a directory)."""
    try:
        return os.open(name, DIR_FLAGS, dir_fd=dir_fd)
    except OSError as err:
        if err.errno in (errno.ELOOP, errno.ENOTDIR, errno.EMLINK):  # a link (EMLINK: BSD's word for it), a file
            raise ValueError(f"{what} is reached through a link or something not a directory") from None
        raise


def _names(path, what):
    """`path`'s names below WALK_ROOT (ValueError for a path that is not plain, absolute and below it)."""
    parts = path.split("/")
    if not path.startswith("/") or len(parts) < 2 or any(part in ("", ".", "..") for part in parts[1:]):
        raise ValueError(f"{what} {path!r} is not a plain absolute path below /")
    above = [] if WALK_ROOT == "/" else WALK_ROOT.split("/")[1:]  # [] in the image
    if parts[1:len(above) + 1] != above or len(parts) < len(above) + 2:
        raise ValueError(f"{what} {path} is not below {WALK_ROOT}")
    return parts[len(above) + 1:]


def _open_parent(path, what, home=None):
    """(fd, name): the directory `path` is in, and `path`'s last name. Each directory is opened from the one above
    it, from WALK_ROOT down, with O_NOFOLLOW, never by path. Every directory above `home` (every directory, when
    `home` is None) must be root's (or this process's) and writable by no group or other (ValueError otherwise):
    only root can replace them. `home` and anything below it are the agent's: opened the same way but not
    owner-checked, and a missing one, a link or a non-directory there raises _AgentPath for the caller to name."""
    names = _names(path, what)
    if home is None:
        checked = len(names) - 1
    else:
        home_names = _names(home, "the home")
        if len(names) <= len(home_names) or names[:len(home_names)] != home_names:
            raise ValueError(f"{what} {path} is not below the home {home}")
        checked = len(home_names) - 1  # WALK_ROOT and the directories above the home
    trusted = {0, os.geteuid()}
    fd = os.open(WALK_ROOT, DIR_FLAGS)
    try:
        for depth, name in enumerate([None, *names[:-1]]):  # None: WALK_ROOT itself, checked like the rest
            if name is not None:
                if depth <= checked:
                    parent, fd = fd, _open_dir(name, fd, f"{what} {path}")
                else:
                    try:
                        parent, fd = fd, os.open(name, DIR_FLAGS, dir_fd=fd)
                    except OSError as err:
                        raise _AgentPath(err.errno) from None
                os.close(parent)
            if depth <= checked:
                st = os.fstat(fd)
                if st.st_uid not in trusted or st.st_mode & 0o022:
                    raise ValueError(f"{what} {path} is below a directory that someone other than root can change")
    except BaseException:
        os.close(fd)
        raise
    return fd, names[-1]


def ensure_home(home, uid, gid):
    """Make sure `home` is a real directory that the user (uid, gid) owns. It runs as root before the drop (the
    volume is mounted directly on the home, so a fresh one is root's):
      - missing: made, HOME_MODE, and given to the user;
      - owned by root (or by this process, which is root in the image): its top directory set to HOME_MODE and given
        to the user (a fresh volume's top is root's 0755: handed over as it is, the home would be open to all);
      - owned by the user: left as it is, its mode too;
      - a link, not a directory, or anyone else's: ValueError, and the box does not start.
    Nothing inside the home is ever read, followed, chowned or chmodded: no recursion.

    Why the agent cannot point this at something else: every directory from / (WALK_ROOT) to the home's parent must be a
    real directory owned by root (or this process) and writable by no group or other, so only root can rename,
    replace or plant the entries the home is reached through (/ and /home in the image; /home/hermes is a mount point
    or an image directory under them). Each is opened from the one above with O_NOFOLLOW, never by path, so a link
    is refused, not followed; the home itself is opened the same way, and checked and changed through that one
    descriptor (fstat, fchmod, fchown), so what is checked is what is changed. No agent process runs yet at this
    point."""
    fd, name = _open_parent(home, "the home")
    try:
        made = False
        try:
            top = _open_dir(name, fd, f"the home {home}")
        except FileNotFoundError:
            os.mkdir(name, HOME_MODE, dir_fd=fd)
            made = True
            top = _open_dir(name, fd, f"the home {home}")
        try:
            st = os.fstat(top)
            if not stat.S_ISDIR(st.st_mode):
                raise ValueError(f"the home {home} is not a directory")
            if st.st_uid == uid:
                if made:
                    os.fchmod(top, HOME_MODE)  # whatever the umask
                return "made" if made else "kept"
            if st.st_uid not in {0, os.geteuid()}:
                raise ValueError(f"the home {home} is owned by uid {st.st_uid}, neither root nor the user's {uid}")
            # The top only, through the descriptor checked above: a fresh volume (or the directory just made) is
            # closed to everyone else (whatever its mode or the umask), then becomes the user's.
            os.fchmod(top, HOME_MODE)
            os.fchown(top, uid, gid)
            return "made" if made else "handed over"
        finally:
            os.close(top)
    finally:
        os.close(fd)


def open_home(home, uid, gid):
    """Let approvald look up paths in the agent's home: the home's group becomes approvald's (`gid`) and the group's
    bits exactly HOME_SEARCH; the owner's and everyone else's bits stay. Only this one directory, reached and changed
    as ensure_home does it (which ran just before). True when something changed.

    approvald judges the paths the agent writes to (APPROVAL_AGENT_HOME, set by its launcher). On a home it cannot
    pass through, every path is "another user's home" and every write there asks. Its own HOME and store are
    elsewhere (approvald_env), and it reads no setting from this home. The agent is not in approvald's group, so it
    can take this away (chmod, chgrp) and gains nothing by it: the writes ask again, until the next start."""
    fd, name = _open_parent(home, "the home")
    try:
        top = _open_dir(name, fd, f"the home {home}")
        try:
            st = os.fstat(top)
            if st.st_uid != uid:
                raise ValueError(f"the home {home} is owned by uid {st.st_uid}, not the user's {uid}")
            rest = stat.S_IMODE(st.st_mode) & 0o707
            if st.st_gid == gid and stat.S_IMODE(st.st_mode) == rest | HOME_SEARCH:
                return False
            os.fchmod(top, rest)  # no group bits while the group changes
            os.fchown(top, -1, gid)
            os.fchmod(top, rest | HOME_SEARCH)
            return True
        finally:
            os.close(top)
    finally:
        os.close(fd)


def share_home(user):
    """open_home for approvald's group. Never a refusal to start: without it approvald judges as it always did, and
    every write in the home asks. A box with no approvald user is the ready check's to refuse, and to name."""
    try:
        group = approvald_entry().pw_gid
    except ValueError:
        return
    try:
        if open_home(user.pw_dir, user.pw_uid, group):
            log(f"home {user.pw_dir}: search given to {APPROVALD_USER}'s group")
    except (OSError, ValueError) as err:
        log(f"home {user.pw_dir}: no search for {APPROVALD_USER}: {err}")


def drop_to(user, who="Hermes"):
    """Popen's uid arguments for `user`, and its passwd entry (None for no user). An empty name means "stay as
    I am", for a run outside the image only."""
    if not user:
        if os.geteuid() == 0:
            raise ValueError("AV_BOX_USER is empty and this is root: Hermes never runs as root")
        return {}, None
    try:
        entry = pwd.getpwnam(user)
    except KeyError:
        raise ValueError(f"no such user: {user}") from None
    if entry.pw_uid == 0:
        raise ValueError(f"{user} is root: {who} never runs as root")
    if os.geteuid() == entry.pw_uid:
        return {}, entry
    if os.geteuid() != 0:
        raise ValueError(f"not root, cannot become {user}")
    return {"user": entry.pw_uid, "group": entry.pw_gid, "extra_groups": os.getgrouplist(user, entry.pw_gid)}, entry


def approvald_entry():
    """approvald's passwd entry. No such user (an image built before approvald was added), root, or a uid other
    than APPROVALD_UID (the one the hook checks the endpoint's owner against): ValueError, exit 78."""
    try:
        entry = pwd.getpwnam(APPROVALD_USER)
    except KeyError:
        raise ValueError(f"no such user: {APPROVALD_USER} (approvald-user)") from None
    if entry.pw_uid == 0 or entry.pw_uid != APPROVALD_UID:
        raise ValueError(f"the user {APPROVALD_USER} has uid {entry.pw_uid}, not {APPROVALD_UID} (approvald-user)")
    return entry


def _open_file(name, dir_fd):
    """(fd, fstat) of the regular file `name` in `dir_fd`, opened without following a link and without blocking;
    None when there is nothing there, or a link, a fifo, an endpoint, a directory: anything but a regular file."""
    try:
        fd = os.open(name, FILE_FLAGS, dir_fd=dir_fd)
    except OSError as err:
        if err.errno in (errno.ENOENT, errno.ELOOP, errno.EMLINK, errno.ENXIO, errno.ENOTDIR, errno.EOPNOTSUPP):
            return None
        raise
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        os.close(fd)
        return None
    return fd, st


def _read_ref(fd):
    """At most REF_MAX_BYTES + 1 bytes: one more than a ref may hold, so an overlong file is seen as one."""
    data = b""
    while len(data) <= REF_MAX_BYTES:
        chunk = os.read(fd, REF_MAX_BYTES + 1 - len(data))
        if not chunk:
            break
        data += chunk
    return data


def image_ref():
    """The overlay commit the image was built from. Unreadable or empty: ValueError (exit 78), a fault of the image."""
    try:
        fd = os.open(OVERLAY_REF_FILE, FILE_FLAGS)
    except OSError:
        raise ValueError(f"the image's overlay ref {OVERLAY_REF_FILE} cannot be read") from None
    try:
        data = _read_ref(fd) if stat.S_ISREG(os.fstat(fd).st_mode) else b""
    finally:
        os.close(fd)
    if not data.strip() or len(data) > REF_MAX_BYTES:
        raise ValueError(f"the image's overlay ref {OVERLAY_REF_FILE} is empty or not one ref")
    return data.strip()


def ready_check(home):
    """The HOLD word, or None when the box is ready to run (_ready, with the store's descriptor closed)."""
    word, store = _ready(home)
    if store is not None:
        os.close(store)
    return word


def _ready(home):
    """(None, the store's descriptor) when the box is ready to run: the descriptor the store was judged on, left
    open for the pin. Else (the HOLD word, None): the first that applies, in this order: store-missing,
    store-not-dir (a link too), store-owner, store-mode, env-missing, env-owner, env-mode, install-ref-missing,
    install-ref-mismatch. Refusals raise ValueError (exit 78): no approvald user or the wrong uid (first), an image
    without its overlay ref (after the env file), a path that is not where it must be.

    It only looks. Every path below the agent's home (`home`; None outside the image, where every directory is
    checked like the ones above a home) is opened from the directory above it with O_NOFOLLOW and judged through
    the open descriptor (fstat), so the agent cannot swap a link in. It never creates, chowns or initialises
    anything: a store the agent moved aside or replaced is HOLD, and only the control plane provisions."""
    approvald_entry()
    if os.path.dirname(ENV_FILE) != STORE_DIR:
        raise ValueError(f"the env file {ENV_FILE} is not in the store {STORE_DIR}")
    try:
        parent, name = _open_parent(STORE_DIR, "approvald's store", home)
    except _AgentPath as err:
        return ("store-missing" if err.errno == errno.ENOENT else "store-not-dir"), None
    try:
        try:
            store = os.open(name, DIR_FLAGS, dir_fd=parent)
        except FileNotFoundError:
            return "store-missing", None
        except OSError as err:
            if err.errno in (errno.ELOOP, errno.ENOTDIR, errno.EMLINK):
                return "store-not-dir", None
            raise
    finally:
        os.close(parent)
    keep = False
    try:
        word = _judge_store(store)
        if word is not None:
            return word, None
        image = image_ref()
        try:
            parent, name = _open_parent(INSTALLED_REF_FILE, "the install's ref", home)
        except _AgentPath:
            return "install-ref-missing", None
        try:
            opened = _open_file(name, parent)
        finally:
            os.close(parent)
        if opened is None:
            return "install-ref-missing", None
        fd, _st = opened
        try:
            data = _read_ref(fd)
        finally:
            os.close(fd)
        if not data.strip():
            return "install-ref-missing", None
        if len(data) > REF_MAX_BYTES or data.strip() != image:
            return "install-ref-mismatch", None
        keep = True
        return None, store
    finally:
        if not keep:
            os.close(store)


def _judge_store(store):
    """The store's HOLD word, or None, judged through its descriptor: a directory approvald owns, STORE_MODE, holding
    a regular env file approvald owns, ENV_MODE (looked at, never read)."""
    st = os.fstat(store)
    if not stat.S_ISDIR(st.st_mode):
        return "store-not-dir"
    if st.st_uid != APPROVALD_UID:
        return "store-owner"
    if stat.S_IMODE(st.st_mode) != STORE_MODE:
        return "store-mode"
    opened = _open_file(os.path.basename(ENV_FILE), store)
    if opened is None:
        return "env-missing"
    fd, st = opened
    os.close(fd)
    if st.st_uid != APPROVALD_UID:
        return "env-owner"
    if stat.S_IMODE(st.st_mode) != ENV_MODE:
        return "env-mode"
    return None


class StorePinError(ValueError):
    """The store could not be pinned, or the pin is not the store that was judged: a refusal (78), not a HOLD."""

    def __init__(self, message, err=None):
        super().__init__(message)
        self.errno = err


def _libc():
    import ctypes  # only here: the mount calls are the one use, and a test replaces both functions
    return ctypes, ctypes.CDLL(None, use_errno=True)


def bind_mount(src, dst):
    """mount(src, dst, NULL, MS_BIND, NULL) as root, through libc (no mount(8), no PATH). OSError on failure."""
    ctypes, libc = _libc()
    libc.mount.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_ulong, ctypes.c_void_p]
    if libc.mount(os.fsencode(src), os.fsencode(dst), None, MS_BIND, None) != 0:
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err), dst)


def unmount(path):
    """umount2(path, MNT_DETACH | UMOUNT_NOFOLLOW). OSError on failure (EINVAL: nothing is mounted there)."""
    ctypes, libc = _libc()
    libc.umount2.argtypes = [ctypes.c_char_p, ctypes.c_int]
    if libc.umount2(os.fsencode(path), MNT_DETACH | UMOUNT_NOFOLLOW) != 0:
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err), path)


def _open_pin():
    parent, name = _open_parent(STORE_PIN, "the store's pin")
    try:
        try:
            return _open_dir(name, parent, f"the store's pin {STORE_PIN}"), parent, name
        except FileNotFoundError:
            return None, parent, name
    except BaseException:
        os.close(parent)
        raise


def pin_store(store):
    """Bind-mount the store judged on the descriptor `store` onto STORE_PIN, as root, and check the pin through a
    descriptor: the same directory (st_dev, st_ino), approvald's, STORE_MODE, its env file approvald's regular file,
    ENV_MODE. Before: a pin left from an earlier start is detached, and STORE_PIN made (root's, STORE_PIN_MODE) the
    careful way, from the directory above with no link followed. Any failure: whatever was mounted here is
    detached again and StorePinError (exit 78). Returns once pinned."""
    judged = os.fstat(store)
    try:
        unmount(STORE_PIN)  # a pin left from an earlier start; EINVAL or ENOENT: there was none
    except OSError as err:
        if err.errno not in (errno.EINVAL, errno.ENOENT):
            raise StorePinError(f"the old pin {STORE_PIN} could not be detached", err.errno) from None
    try:
        fd, parent, name = _open_pin()
        try:
            if fd is None:
                os.mkdir(name, STORE_PIN_MODE, dir_fd=parent)
                fd = _open_dir(name, parent, f"the store's pin {STORE_PIN}")
        finally:
            os.close(parent)
        try:
            st = os.fstat(fd)
            if not stat.S_ISDIR(st.st_mode) or st.st_uid not in {0, os.geteuid()}:
                raise ValueError(f"the store's pin {STORE_PIN} is not a directory root owns")
            if os.geteuid() == 0 and (st.st_uid, st.st_gid) != (0, 0):
                os.fchown(fd, 0, 0)
            if stat.S_IMODE(st.st_mode) != STORE_PIN_MODE:
                os.fchmod(fd, STORE_PIN_MODE)
        finally:
            os.close(fd)
    except OSError as err:
        raise StorePinError(f"the store's pin {STORE_PIN} could not be made: {err}", err.errno) from None
    except ValueError as err:
        raise StorePinError(str(err)) from None
    try:
        bind_mount(f"/proc/self/fd/{store}", STORE_PIN)
    except OSError as err:
        raise StorePinError(f"the store could not be bound onto {STORE_PIN}", err.errno) from None
    try:
        pin, parent, _name = _open_pin()
        os.close(parent)
        if pin is None:
            raise ValueError("the pin is gone")
        try:
            st = os.fstat(pin)
            if (st.st_dev, st.st_ino) != (judged.st_dev, judged.st_ino):
                raise ValueError("the pin is not the store that was checked")
            if _judge_store(pin) is not None:
                raise ValueError("the store seen through the pin is not approvald's")
        finally:
            os.close(pin)
    except (OSError, ValueError) as err:
        release_pin()
        raise StorePinError(f"{STORE_PIN}: {err}") from None


def release_pin():
    """Detach the pin, best effort: a failure is logged and changes no exit code."""
    try:
        unmount(STORE_PIN)
    except OSError as err:
        log(f"could not detach {STORE_PIN}: {errno.errorcode.get(err.errno, err.errno)}")


def make_endpoint_dir(gid):
    """SOCKET_DIR made fresh, as root, before approvald starts: made if missing, owned by approvald (APPROVALD_UID,
    `gid`), SOCKET_DIR_MODE, and the entry at SOCKET removed. So an endpoint there afterwards can only come from the
    approvald about to start: a leftover never counts as ready. ValueError (exit 78) when SOCKET_DIR is a link, not
    a directory, or a directory someone other than root or approvald owns, or when SOCKET is a directory."""
    if os.path.dirname(SOCKET) != SOCKET_DIR:
        raise ValueError(f"{SOCKET} is not in {SOCKET_DIR}")
    what = f"approvald's run folder {SOCKET_DIR}"
    parent, name = _open_parent(SOCKET_DIR, "approvald's run folder")
    try:
        try:
            fd = _open_dir(name, parent, what)
        except FileNotFoundError:
            os.mkdir(name, SOCKET_DIR_MODE, dir_fd=parent)
            fd = _open_dir(name, parent, what)
    finally:
        os.close(parent)
    try:
        st = os.fstat(fd)
        if not stat.S_ISDIR(st.st_mode) or st.st_uid not in {0, os.geteuid(), APPROVALD_UID}:
            raise ValueError(f"{what} is owned by uid {st.st_uid}, neither root nor {APPROVALD_USER}")
        if (st.st_uid, st.st_gid) != (APPROVALD_UID, gid):
            os.fchown(fd, APPROVALD_UID, gid)
        if stat.S_IMODE(st.st_mode) != SOCKET_DIR_MODE:
            os.fchmod(fd, SOCKET_DIR_MODE)
        leaf = os.path.basename(SOCKET)
        try:
            old = os.stat(leaf, dir_fd=fd, follow_symlinks=False)
        except FileNotFoundError:
            return
        if stat.S_ISDIR(old.st_mode):
            raise ValueError(f"{SOCKET} is a directory")
        os.unlink(leaf, dir_fd=fd)  # a stale endpoint from an earlier start (or anything else under its name)
    finally:
        os.close(fd)


def approvald_is_ready():
    """SOCKET exists, is a unix-domain endpoint (S_ISSOCK, by lstat) and approvald's uid owns it. Only a look at the
    file: the supervisor makes no connection (a listener that has bound and not yet begun to accept is covered by
    the hook, which fails closed)."""
    try:
        st = os.lstat(SOCKET)
    except OSError:
        return False
    return stat.S_ISSOCK(st.st_mode) and st.st_uid == APPROVALD_UID


def approvald_command():
    """Through the pin only: the env file approvald's shell sources is the pinned store's, never a path in the home."""
    return [APPROVALD_SHELL, "-c", APPROVALD_LOOP, "av-approvald", f"{STORE_PIN}/{os.path.basename(ENV_FILE)}",
            APPROVALD_BIN]


def approvald_env():
    return {"HOME": STORE_PIN, "TMPDIR": f"{STORE_PIN}/run", "PATH": APPROVALD_PATH}


def start_approvald(ids):
    """approvald as its own user (`ids`, from drop_to), in its own session, in the pinned store, with approvald_env()
    and nothing from the host env. The env file's path is an argument; its values reach only the shell's exec."""
    return subprocess.Popen(approvald_command(), env=approvald_env(), cwd=STORE_PIN, stdin=subprocess.DEVNULL,
                            start_new_session=True, **ids)


def gateway_limits():
    """The gateway's preexec_fn: in the child, after Popen's switch to the user and before exec. GATEWAY_NPROC as
    both limits (never above the hard limit it inherits: the user cannot raise it, and a raise here would fail the
    start), then nice +GATEWAY_NICE. Its whole tree inherits both. Neither call can fail: both only lower."""
    hard = resource.getrlimit(resource.RLIMIT_NPROC)[1]
    cap = GATEWAY_NPROC if hard == resource.RLIM_INFINITY else min(GATEWAY_NPROC, hard)
    resource.setrlimit(resource.RLIMIT_NPROC, (cap, cap))
    os.nice(GATEWAY_NICE)


def start_gateway_process(command, env, cwd, ids):
    """The gateway as its user (`ids`, from drop_to), in its own session, stdin /dev/null. Under gateway_limits only
    with a switch of user (root to the agent's): a run outside the image, as the user itself, keeps its own limits."""
    return subprocess.Popen(command, env=env, cwd=cwd, stdin=subprocess.DEVNULL, start_new_session=True,
                            preexec_fn=gateway_limits if ids else None, **ids)


def user_tasks(uid, proc=PROC_ROOT):
    """The tasks whose real uid is `uid`, threads included, as RLIMIT_NPROC counts them: the Threads of every
    <proc>/<pid>/status whose Uid line's first field is `uid`. A pid gone, unreadable or malformed is skipped; None
    when <proc> cannot be listed. Never raises."""
    try:
        pids = [name for name in os.listdir(proc) if name.isdigit()]
    except OSError:
        return None
    total = 0
    for pid in pids:
        try:
            with open(f"{proc}/{pid}/status", encoding="ascii", errors="replace") as f:
                fields = {}
                for line in f:
                    key, _, value = line.partition(":")
                    fields.setdefault(key, value)  # the first of each: the kernel's own lines come first
            if int(fields["Uid"].split()[0]) == uid:
                total += int(fields["Threads"])
        except (OSError, ValueError, KeyError, IndexError):
            continue
    return total


class TaskWatch:
    """The gateway user's task count against GATEWAY_NPROC, at most once each NPROC_CHECK_S: one line when it
    passes NPROC_WARN_SHARE of the cap, none while it stays there, another only after it has fallen back."""

    def __init__(self, uid, proc=PROC_ROOT):
        self.uid, self.proc, self.high, self.due = uid, proc, False, None

    def check(self, now):
        """Count if due; the seconds until the next count (the main loop's bound on its sleep)."""
        if self.due is None or now >= self.due:
            self.due = now + NPROC_CHECK_S
            tasks = user_tasks(self.uid, self.proc)
            if tasks is not None:  # no /proc: nothing known, nothing changes
                if tasks > GATEWAY_NPROC * NPROC_WARN_SHARE and not self.high:
                    say(f"av-box: gateway-nproc-high tasks={tasks} cap={GATEWAY_NPROC}")
                self.high = tasks > GATEWAY_NPROC * NPROC_WARN_SHARE
        return self.due - now


def task_watch(ids):
    """A TaskWatch on the gateway's user when the limits are in force (a switch of user), else None."""
    return TaskWatch(ids["user"]) if ids else None


def exit_code(status):
    return 128 + os.WTERMSIG(status) if os.WIFSIGNALED(status) else os.WEXITSTATUS(status)


class Events:
    """The signals and the children's exits, as flags the main loop reads: the handlers only record. A wake-up
    pipe (signal.set_wakeup_fd) lets the loop sleep in select() until a signal, a child's exit (SIGCHLD) or a
    deadline on CLOCK, with no timer signal: each stop step has its own monotonic deadline."""

    def __init__(self):
        self.stop = None  # the first SIGINT or SIGTERM; a second one changes nothing
        self.recheck = False  # SIGUSR1: read only in HOLD
        self.exited = {}  # pid -> wait status, for the children started here
        self.ours = set()
        self.lines = {}  # pid -> the one line its exit writes when it is reaped (the Fly proxy's): news, not a rule
        self._r, self._w = os.pipe()
        os.set_blocking(self._r, False)
        os.set_blocking(self._w, False)

    def arm(self):
        signal.set_wakeup_fd(self._w, warn_on_full_buffer=False)
        signal.signal(signal.SIGINT, self._on_stop)
        signal.signal(signal.SIGTERM, self._on_stop)
        signal.signal(signal.SIGUSR1, self._on_recheck)  # its default action would end the supervisor
        signal.signal(signal.SIGCHLD, self._on_child)

    def _on_stop(self, signum, _frame):
        if self.stop is None:
            self.stop = signum

    def _on_recheck(self, _signum, _frame):
        self.recheck = True

    def _on_child(self, _signum, _frame):
        pass  # the wake-up pipe is what matters

    def track(self, popen, line=None):
        """Watch a child just started. A status left under its pid (an earlier child that had the same pid) is
        dropped first: a tracked pid never carries an old status. No reap runs between the start and this call, so
        no status of this child can be lost here. With `line`, that line is written once when the child is reaped
        (every exit rule reads one child's pid, so a third child's exit is never taken for another's)."""
        self.exited.pop(popen.pid, None)
        self.lines.pop(popen.pid, None)
        self.ours.add(popen.pid)
        if line is not None:
            self.lines[popen.pid] = line
        return popen

    def forget(self, pid):
        """A child whose exit has been handled: no longer ours, its status gone, so a later child that gets the same
        pid is never read as exited. Only for a child nothing will wait on or signal again."""
        self.exited.pop(pid, None)
        self.ours.discard(pid)
        self.lines.pop(pid, None)

    def reap(self):
        """Reap every child that has exited, orphans included (the first process must); never blocks."""
        while True:
            try:
                pid, status = os.waitpid(-1, os.WNOHANG)
            except ChildProcessError:
                return
            if pid == 0:
                return
            if pid in self.ours:
                self.exited[pid] = status
                line = self.lines.pop(pid, None)
                if line is not None:
                    say(line)

    def wait(self, seconds=None):
        """Sleep until a signal or a child's exit, at most `seconds` (None: no bound), then reap."""
        try:
            select.select([self._r], [], [], None if seconds is None else max(0.0, seconds))
        except InterruptedError:
            pass
        try:
            while os.read(self._r, 512):
                pass
        except BlockingIOError:
            pass
        self.reap()

    def wait_exit(self, pid, deadline):
        """True once `pid` has exited (and been reaped); False when CLOCK passes `deadline` first."""
        while pid not in self.exited:
            left = deadline - CLOCK()
            if left <= 0:
                return False
            self.wait(left)
        return True

    def wait_reaped(self, pid):
        while pid not in self.exited:
            self.wait()


def _killpg(pgid, signum):
    try:
        os.killpg(pgid, signum)
    except (ProcessLookupError, PermissionError):
        pass


def _group_alive(pgid):
    try:
        os.killpg(pgid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def stop_gateway(events, pid, signum, grace):
    """The signal to the gateway, then up to `grace` s for it to exit, then SIGKILL of its whole process group
    (always: nothing the gateway started outlives it). Returns once the gateway has been reaped."""
    if pid not in events.exited:
        log(f"{signal.Signals(signum).name}: passing it on to the gateway, {grace:g} s to exit")
        try:
            os.kill(pid, signum)
        except ProcessLookupError:
            pass
        if not events.wait_exit(pid, CLOCK() + grace):
            log("the gateway is still running at its deadline: killing its process group")
    _killpg(pid, signal.SIGKILL)
    events.wait_reaped(pid)


def stop_approvald(events, pid, grace):
    """SIGTERM to approvald, up to `grace` s for it to exit, then SIGKILL of its whole process group. When
    approvald has already exited, SIGTERM goes to what is left of its group, which gets the same grace before the
    kill. Returns once approvald has been reaped."""
    deadline = CLOCK() + grace
    if pid not in events.exited:
        log(f"stopping approvald, {grace:g} s to exit")
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        if not events.wait_exit(pid, deadline):
            log("approvald is still running at its deadline: killing its process group")
    else:
        _killpg(pid, signal.SIGTERM)
        while _group_alive(pid) and CLOCK() < deadline:
            events.wait(min(READY_POLL_S, deadline - CLOCK()))
    _killpg(pid, signal.SIGKILL)
    events.wait_reaped(pid)


def as_root():
    """True when this process is root: only then is the Fly proxy set up (the tests' stand-in box says so itself)."""
    return os.geteuid() == 0


def on_fly(host_env):
    """Step 1: both Fly names set in the host env, and something at FLY_API. Else not on Fly: nothing is made."""
    return bool(host_env.get(FLY_APP_VAR) and host_env.get(FLY_MACHINE_VAR) and os.path.lexists(FLY_API))


class FlyProxy:
    """What a Fly proxy setup has made so far, for its undo (a failure) and for the way out."""

    def __init__(self, app, machine):
        self.app, self.machine = app, machine
        self.step = 2
        self.dir_made = False
        self.real_mounted = False
        self.api_mounted = False
        self.listener = None
        self.child = None


def _fly_api_stat():
    """FLY_API by lstat, reached from WALK_ROOT through directories only root can change, no link followed."""
    parent, name = _open_parent(FLY_API, "Fly's machine socket")
    try:
        return os.stat(name, dir_fd=parent, follow_symlinks=False)
    finally:
        os.close(parent)


def _remove_fly_dir():
    """FLY_DIR and its entries removed, opened the careful way (from the directory above, no link followed): it must
    be a directory root owns, holding no directory. Nothing there: nothing to do. ValueError or OSError otherwise."""
    what = f"the Fly proxy's folder {FLY_DIR}"
    parent, name = _open_parent(FLY_DIR, "the Fly proxy's folder")
    try:
        try:
            fd = _open_dir(name, parent, what)
        except FileNotFoundError:
            return
        try:
            if os.fstat(fd).st_uid not in {0, os.geteuid()}:
                raise ValueError(f"{what} is not root's")
            for entry in os.listdir(fd):
                if stat.S_ISDIR(os.stat(entry, dir_fd=fd, follow_symlinks=False).st_mode):
                    raise ValueError(f"{what} holds a directory")
                os.unlink(entry, dir_fd=fd)
        finally:
            os.close(fd)
        os.rmdir(name, dir_fd=parent)
    finally:
        os.close(parent)


def make_proxy_socket(gid):
    """Step 5: the proxy's listening socket at FLY_PROXY_SOCK, made by the supervisor itself: bound (under a umask
    that leaves it root's alone until the chown), owner root and the group `gid` (the gateway user's), FLY_PROXY_MODE,
    listening (backlog FLY_PROXY_BACKLOG). The path is in FLY_DIR, which only root can change, so no link can be
    planted there. (the socket, its lstat); ValueError or OSError, the socket closed, on any failure."""
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        old = os.umask(0o177)
        try:
            listener.bind(FLY_PROXY_SOCK)
        finally:
            os.umask(old)
        os.chown(FLY_PROXY_SOCK, os.geteuid(), gid, follow_symlinks=False)  # root: only root runs the setup
        os.chmod(FLY_PROXY_SOCK, FLY_PROXY_MODE)
        st = os.lstat(FLY_PROXY_SOCK)
        if (not stat.S_ISSOCK(st.st_mode) or (st.st_uid, st.st_gid) != (os.geteuid(), gid)
                or stat.S_IMODE(st.st_mode) != FLY_PROXY_MODE):
            raise ValueError(f"{FLY_PROXY_SOCK} is not a socket root and the group own, mode {FLY_PROXY_MODE:o}")
        listener.listen(FLY_PROXY_BACKLOG)
    except BaseException:
        listener.close()
        raise
    return listener, st


def fly_proxy_command():
    return [FLY_PROXY_PYTHON, "-I", FLY_PROXY_SCRIPT]


def fly_proxy_env(app, machine):
    """The proxy's environment, exactly: the two Fly names (checked shapes) and a PATH. Nothing else from the host."""
    return {FLY_APP_VAR: app, FLY_MACHINE_VAR: machine, "PATH": FLY_PROXY_PATH}


def start_fly_proxy(listener, app, machine):
    """The proxy child, as root (this process's user), in its own session, stdin /dev/null, the working directory /,
    fly_proxy_env(), and `listener` as its descriptor FLY_PROXY_FD (3), the only descriptor it gets beyond 0 to 2."""
    fd = listener.fileno()
    held = None
    if fd != FLY_PROXY_FD:
        try:
            os.fstat(FLY_PROXY_FD)
        except OSError:  # 3 is free here: a copy of the listener takes it, so Popen's own pipe cannot
            held = fd = os.dup2(fd, FLY_PROXY_FD, inheritable=False)

    def onto_fd_3():  # in the child, before exec: the listener moved to 3 (dup2 leaves the copy inheritable)
        if fd != FLY_PROXY_FD:
            os.dup2(fd, FLY_PROXY_FD)
            os.close(fd)

    try:
        return subprocess.Popen(fly_proxy_command(), env=fly_proxy_env(app, machine), cwd="/",
                                stdin=subprocess.DEVNULL, start_new_session=True,
                                pass_fds=tuple(sorted({fd, FLY_PROXY_FD})), preexec_fn=onto_fd_3)
    finally:
        if held is not None:
            os.close(held)


def _fly_steps(events, fly, gid):
    """Steps 2 to 7 of setup_fly_proxy, each checked before the next; `fly` records what has been made."""
    fly.step = 2
    if not (FLY_APP_SHAPE.fullmatch(fly.app) and FLY_MACHINE_SHAPE.fullmatch(fly.machine)):
        raise ValueError(f"{FLY_APP_VAR} or {FLY_MACHINE_VAR} is misshapen")
    if os.path.dirname(FLY_REAL) != FLY_DIR or os.path.dirname(FLY_PROXY_SOCK) != FLY_DIR:
        raise ValueError(f"{FLY_REAL} and {FLY_PROXY_SOCK} must be in {FLY_DIR}")
    seen = _fly_api_stat()
    if not stat.S_ISSOCK(seen.st_mode):
        raise ValueError(f"{FLY_API} is not a unix socket")

    fly.step = 3
    try:
        unmount(FLY_REAL)  # a mount left from an earlier start in this boot; EINVAL or ENOENT: there was none
    except OSError as err:
        if err.errno not in (errno.EINVAL, errno.ENOENT):
            raise
    _remove_fly_dir()  # a folder left from an earlier start
    parent, name = _open_parent(FLY_DIR, "the Fly proxy's folder")
    try:
        os.mkdir(name, FLY_DIR_MODE, dir_fd=parent)
        fly.dir_made = True
        fd = _open_dir(name, parent, f"the Fly proxy's folder {FLY_DIR}")
    finally:
        os.close(parent)
    try:
        st = os.fstat(fd)
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.geteuid():
            raise ValueError(f"the Fly proxy's folder {FLY_DIR} is not a directory root owns")
        if stat.S_IMODE(st.st_mode) != FLY_DIR_MODE:
            os.fchmod(fd, FLY_DIR_MODE)  # whatever the umask

        fly.step = 4
        real = os.path.basename(FLY_REAL)
        os.close(os.open(real, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=fd))
        bind_mount(FLY_API, FLY_REAL)
        fly.real_mounted = True
        through = os.stat(real, dir_fd=fd, follow_symlinks=False)
        if not stat.S_ISSOCK(through.st_mode) or (through.st_dev, through.st_ino) != (seen.st_dev, seen.st_ino):
            raise ValueError(f"{FLY_REAL} is not the socket that was checked at {FLY_API}")

        fly.step = 5
        fly.listener, made = make_proxy_socket(gid)

        fly.step = 6
        bind_mount(FLY_PROXY_SOCK, FLY_API)
        fly.api_mounted = True
        there = _fly_api_stat()
        if (not stat.S_ISSOCK(there.st_mode) or (there.st_dev, there.st_ino) != (made.st_dev, made.st_ino)
                or there.st_gid != gid or stat.S_IMODE(there.st_mode) != FLY_PROXY_MODE):
            raise ValueError(f"{FLY_API} is not the proxy's socket")
    finally:
        os.close(fd)

    fly.step = 7
    fly.child = events.track(start_fly_proxy(fly.listener, fly.app, fly.machine), line="av-box: fly-proxy exited")
    fly.listener.close()  # the child holds it now: with the child gone, a connection is refused, never queued
    fly.listener = None


def setup_fly_proxy(events, host_env, gid):
    """THE FLY PROXY (v3 O1b), as root, once, after the home and before HOLD (README: the Fly machine socket):
      1. Not on Fly (on_fly): None. Nothing is made and no line is written.
      2. The two names' shapes; FLY_API a unix socket by lstat, reached through directories only root can change.
      3. FLY_DIR made fresh: a mount left at FLY_REAL detached and a folder left from an earlier start removed first,
         then made, root's, FLY_DIR_MODE, the careful way.
      4. FLY_API bind-mounted onto FLY_REAL (a fresh empty file as the target), and checked through the mount: a
         socket, the device and inode step 2 saw.
      5. The proxy's socket (make_proxy_socket), with `gid` the gateway user's primary group.
      6. FLY_PROXY_SOCK bind-mounted over FLY_API, checked through FLY_API: a socket, the proxy socket's device and
         inode, its group and mode.
      7. The proxy child (start_fly_proxy), tracked as the third child. `av-box: fly-proxy state=started`.
    Returns the running FlyProxy, for stop_fly_proxy on the way out. Any failure in steps 2 to 7 is undone in
    reverse (undo_fly_proxy), writes `av-box: fly-proxy state=failed` and one log line with the step and the errno
    name, and returns None: the box starts all the same. It never raises. Nothing here changes the owner, group or
    mode of Fly's socket, so at no point of a failed or half-done setup can the agent's user reach it."""
    if not on_fly(host_env):
        return None
    fly = FlyProxy(host_env[FLY_APP_VAR], host_env[FLY_MACHINE_VAR])
    try:
        _fly_steps(events, fly, gid)
    except Exception as err:  # noqa: BLE001 - a setup that fails never stops the box
        code = err.errno if isinstance(err, OSError) else None
        undo_fly_proxy(events, fly)
        say("av-box: fly-proxy state=failed")
        log(f"fly-proxy setup failed at step {fly.step} ({FLY_STEPS[fly.step]}): "
            f"errno={errno.errorcode.get(code, 'none') if code else 'none'}")
        return None
    say("av-box: fly-proxy state=started")
    log(f"started the fly proxy as pid {fly.child.pid}")
    return fly


def _detach(path):
    """umount2 of `path`, best effort: a failure is one log line and changes no exit code."""
    try:
        unmount(path)
    except OSError as err:
        log(f"could not detach {path}: {errno.errorcode.get(err.errno, err.errno)}")


def _end_fly_child(events, fly):
    """SIGKILL to the proxy's process group (it holds no state: no grace), then reap it. Its exit here is the
    supervisor's own doing, so it writes no line. Already reaped: its group is left alone (the pid may be reused)."""
    pid = fly.child.pid
    events.lines.pop(pid, None)
    if pid not in events.exited:
        _killpg(pid, signal.SIGKILL)
        events.wait_reaped(pid)
    fly.child.returncode = exit_code(events.exited[pid])  # reaped here: subprocess must not wait for it again


def undo_fly_proxy(events, fly):
    """A failed setup undone in reverse: the child (if started), FLY_API detached first, then FLY_REAL, the socket
    closed, the folder removed. Best effort: each failure one log line."""
    if fly.child is not None:
        _end_fly_child(events, fly)
    if fly.api_mounted:
        _detach(FLY_API)
    if fly.real_mounted:
        _detach(FLY_REAL)
    if fly.listener is not None:
        fly.listener.close()
        fly.listener = None
    if fly.dir_made:
        try:
            _remove_fly_dir()
        except (OSError, ValueError) as err:
            log(f"could not remove {FLY_DIR}: {errno.errorcode.get(getattr(err, 'errno', None), 'none')}")


def stop_fly_proxy(events, fly):
    """The way out, on every path after a setup that started, once approvald has stopped: the proxy's group killed
    (SIGKILL, no grace, so the stop budget is unchanged) and reaped, then FLY_API detached, then FLY_REAL. Best
    effort: each failure one log line, no exit code changed."""
    _end_fly_child(events, fly)
    _detach(FLY_API)
    _detach(FLY_REAL)


class RestartWindow:
    """The gateway's restarts (starts after an exit 75; the first start is not one), as CLOCK times. A restart is
    allowed when fewer than RESTART_LIMIT remain after dropping those more than RESTART_WINDOW_S old."""

    def __init__(self):
        self.times = deque()

    def allow(self, now):
        while self.times and now - self.times[0] > RESTART_WINDOW_S:
            self.times.popleft()
        if len(self.times) >= RESTART_LIMIT:
            return False
        self.times.append(now)
        return True


def main(argv):
    events = Events()
    events.arm()  # first: a SIGUSR1 before this point would end the supervisor
    # The pidfile next, before anything that can take time or fail: its presence means SIGUSR1 is handled from now
    # on, so it is never written before arm() (the signal's default action would end the supervisor).
    written = write_pidfile(PID_FILE) if os.geteuid() == PID_FILE_UID else None
    try:
        return supervise(events, argv)
    finally:
        remove_pidfile(written, PID_FILE)  # on every way out: a return, sys.exit, an exception


def supervise(events, argv):
    """Everything after the signals and the pidfile: the one-time checks, HOLD, the pin, then the children."""
    command = argv[1:] or DEFAULT_COMMAND
    try:  # THE ONE-TIME CHECKS: never run again
        env = child_env(os.environ, named_list())
        env.update(GATEWAY_CONSTANTS)
        ids, user = drop_to(os.environ.get("AV_BOX_USER", "hermes"))
        grace, approvald_grace, ready_bound = stop_settings(os.environ)
        write_community(os.environ, COMMUNITY_FILE)
        write_policy(os.environ, POLICY_FILE)
        if user is not None:  # after the community: a refusal of the pair changes nothing on disk
            home_state = ensure_home(user.pw_dir, user.pw_uid, user.pw_gid)
            if home_state != "kept":
                log(f"home {user.pw_dir}: {home_state}")
            share_home(user)
    except (OSError, ValueError) as err:
        log(f"refused to start: {err}")
        return EX_CONFIG
    home = user.pw_dir if user is not None else None
    if user is not None:  # the user's passwd home, always: never the host env's (HOME is not on the list), never root's
        env["HOME"] = user.pw_dir
        hermes_home = f"{user.pw_dir}/{HERMES_DIR}"  # under the home, so on the volume: never the host env's
        if os.environ.get("HERMES_HOME") not in (None, hermes_home):
            log("HERMES_HOME: the host env's value is not the home's .hermes and is not used")
        env["HERMES_HOME"] = hermes_home

    # THE FLY PROXY, once, as root with a real user, after the home and before HOLD. It never raises: a box whose
    # setup failed starts all the same (it cannot suspend itself; the control plane's backstop sleeps it).
    fly = setup_fly_proxy(events, os.environ, user.pw_gid) if user is not None and as_root() else None
    try:
        return ready_then_run(events, command, env, ids, home, grace, approvald_grace, ready_bound)
    finally:
        if fly is not None:  # every way out after a setup that started; approvald has stopped by now
            stop_fly_proxy(events, fly)


def ready_then_run(events, command, env, ids, home, grace, approvald_grace, ready_bound):
    """HOLD until the box is ready, the store's pin, then the children (run_children)."""
    # READY TO RUN, or HOLD until a SIGUSR1 finds it ready. Only the ready check runs again.
    shown = None
    while True:
        if events.stop is not None:
            log(f"{signal.Signals(events.stop).name} in HOLD: nothing to stop")
            return 128 + events.stop
        events.recheck = False
        try:
            word, store = _ready(home)
        except (OSError, ValueError) as err:
            log(f"refused to start: {err}")
            return EX_CONFIG
        if word is None:
            break
        if word != shown:
            say(f"av-box: hold reason={word}")
            shown = word
        while not events.recheck and events.stop is None:
            events.wait()
        if events.stop is None:
            log("SIGUSR1: checking again")
    # From here on SIGUSR1 is ignored for the rest of the process's life: at most one pair of children.

    # THE PIN, once: the store judged on `store` is bound onto STORE_PIN, and approvald only ever sees the pin.
    try:
        pin_store(store)
    except StorePinError as err:
        say("av-box: refuse reason=store-pin" + (f" errno={errno.errorcode.get(err.errno, err.errno)}"
                                                 if err.errno else ""))
        log(f"refused to start: {err}")
        return EX_CONFIG
    finally:
        os.close(store)
    try:
        return run_children(events, command, env, ids, home, grace, approvald_grace, ready_bound)
    finally:
        release_pin()  # on every way out once pinned


def run_children(events, command, env, ids, home, grace, approvald_grace, ready_bound):
    """approvald, its readiness, then the gateway, until one of the exit rules ends it (README: exit codes)."""
    try:
        approvald_ids, entry = drop_to(APPROVALD_USER, "approvald")
        make_endpoint_dir(entry.pw_gid)
    except (OSError, ValueError) as err:
        log(f"refused to start: {err}")
        return EX_CONFIG
    if events.stop is not None:
        return 128 + events.stop
    try:
        approvald = events.track(start_approvald(approvald_ids))
    except OSError as err:
        log(f"could not start approvald: {err}")
        return EX_NOT_STARTED
    log(f"started approvald as pid {approvald.pid}")

    deadline = CLOCK() + ready_bound
    while True:
        if events.stop is not None:
            stop_approvald(events, approvald.pid, approvald_grace)
            return 128 + events.stop
        if approvald.pid in events.exited or CLOCK() >= deadline:
            stop_approvald(events, approvald.pid, approvald_grace)
            say("av-box: approvald not ready")
            return EX_UNAVAILABLE
        if approvald_is_ready():
            break
        events.wait(min(READY_POLL_S, deadline - CLOCK()))

    def start_gateway():
        """The gateway, if approvald is still alive this moment (a reap just before): else None, and the caller
        exits 69. The same named env, HOME, cwd and user at every start."""
        events.reap()
        if approvald.pid in events.exited:
            return None
        return events.track(start_gateway_process(
            command, env, home if home is not None and os.path.isdir(home) else "/", ids))

    def approvald_gone():
        say("av-box: approvald exited")
        stop_approvald(events, approvald.pid, approvald_grace)  # what is left of its group
        return EX_UNAVAILABLE

    restarts = RestartWindow()
    watch = task_watch(ids)
    gateway = None
    while True:  # the gateway's (re)starts; `gateway` is None before each start
        if gateway is None:
            if events.stop is not None:
                stop_approvald(events, approvald.pid, approvald_grace)
                return 128 + events.stop
            try:
                gateway = start_gateway()
            except OSError as err:
                log(f"could not start {command[0]}: {err}")
                stop_approvald(events, approvald.pid, approvald_grace)
                return EX_NOT_STARTED
            if gateway is None:
                return approvald_gone()
            log(f"started {command[0]} as pid {gateway.pid} with {len(env)} named variables")

        events.wait(None if watch is None else watch.check(CLOCK()))  # a wake for the count only: nothing below fires
        events.recheck = False  # SIGUSR1 outside HOLD: ignored
        if events.stop is not None:
            stop_gateway(events, gateway.pid, events.stop, grace)
            stop_approvald(events, approvald.pid, approvald_grace)
            return 128 + events.stop
        if approvald.pid in events.exited:  # beats a gateway exit found in the same pass; never restarted
            say("av-box: approvald exited")
            stop_gateway(events, gateway.pid, signal.SIGTERM, grace)
            stop_approvald(events, approvald.pid, approvald_grace)
            return EX_UNAVAILABLE
        if gateway.pid in events.exited:
            status = events.exited[gateway.pid]
            gateway.returncode = exit_code(status)  # reaped here: subprocess must not wait for it again
            _killpg(gateway.pid, signal.SIGKILL)  # nothing the gateway started outlives it
            code = exit_code(status)
            log(f"{command[0]} ended with {code}")
            if os.WIFEXITED(status) and code == RESTART_STATUS:
                if not restarts.allow(CLOCK()):
                    say("av-box: gateway restart limit")
                    stop_approvald(events, approvald.pid, approvald_grace)
                    return EX_UNAVAILABLE
                events.forget(gateway.pid)  # handled: its pid may come back for a later child
                gateway = None  # started again at the top, unless a stop or approvald's exit comes first
                continue
            stop_approvald(events, approvald.pid, approvald_grace)
            return code


if __name__ == "__main__":
    sys.exit(main(sys.argv))
