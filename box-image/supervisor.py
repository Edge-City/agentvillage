#!/usr/bin/env python3
"""The box image's root supervisor (v3 hosting spec 3.1 and 4.1; box agent design 2.1).

It is the image's first process, as root, on Fly and Maritime. Railway boxes have no image and never run it.

  - It starts one command (by default `hermes gateway run`) as the non-root user AV_BOX_USER (default
    `hermes`), with a fresh environment that holds only the names in `hermes-env.names` that the host env
    sets. This is `env -i` plus the named list, done with exec's own env so no value appears in an argv.
    Anything else in the host env (host tokens, machine ids) never reaches Hermes.
  - On SIGINT or SIGTERM it passes the same signal to the command so it can flush, and exits when the command
    does. A command still running the grace period later (AV_BOX_STOP_GRACE_S from the host env, default
    4 s) is killed with its whole process group, so with the default the supervisor is gone inside the 5 s
    the host allows between its signals. A host that raises its kill_timeout raises this with it.
  - Before the start it writes the community record (AV_COMMUNITY_AUDIENCE_ID and AV_COMMUNITY_SHARE_LABEL from the
    host env, never passed on) to a root-owned file the plugins read and the agent cannot write (write_community).
    Without both it refuses to start (exit 78): an image box always names its community.
  - When the command exits by itself the supervisor exits with its code; the host's restart policy decides
    what happens next. It reaps orphans meanwhile, as a first process must.
  - It opens no port and reads no input.

Standard library only: it runs before anything is installed for it.
"""
import json
import os
import pwd
import re
import signal
import subprocess
import sys
from pathlib import Path

NAMES_FILE = Path(__file__).resolve().parent / "hermes-env.names"
DEFAULT_COMMAND = ["hermes", "gateway", "run"]
DEFAULT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
#: The host waits 5 s between SIGINT and SIGTERM (spec 4.1); leave a second for the kill and our own exit.
GRACE_SECONDS = 4.0
#: The host env's override of the grace, in seconds: set it beside a raised kill_timeout (it is not passed on).
GRACE_VAR = "AV_BOX_STOP_GRACE_S"
MAX_GRACE_SECONDS = 300.0
EX_CONFIG = 78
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


def log(message):
    print(f"[supervisor] {message}", file=sys.stderr, flush=True)


def named_list(path=NAMES_FILE):
    lines = path.read_text().splitlines()
    return [line.strip() for line in lines if line.strip() and not line.lstrip().startswith("#")]


def child_env(host_env, names):
    """Only the named variables the host sets; PATH always, so the command can be found."""
    env = {name: host_env[name] for name in names if name in host_env}
    env.setdefault("PATH", DEFAULT_PATH)
    return env


def grace_seconds(host_env):
    """AV_BOX_STOP_GRACE_S when it is a number in (0, MAX_GRACE_SECONDS]; else GRACE_SECONDS, logged."""
    raw = host_env.get(GRACE_VAR, "").strip()
    if not raw:
        return GRACE_SECONDS
    try:
        value = float(raw)
    except ValueError:
        value = -1.0
    if 0 < value <= MAX_GRACE_SECONDS:
        return value
    log(f"{GRACE_VAR} is not a number of seconds in (0, {MAX_GRACE_SECONDS:g}]: using {GRACE_SECONDS:g}")
    return GRACE_SECONDS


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
    return body


def drop_to(user):
    """Popen's uid arguments for `user`, and its home directory (None for no user). An empty name means "stay as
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
        raise ValueError(f"{user} is root: Hermes never runs as root")
    if os.geteuid() == entry.pw_uid:
        return {}, entry.pw_dir
    if os.geteuid() != 0:
        raise ValueError(f"not root, cannot become {user}")
    return {"user": entry.pw_uid, "group": entry.pw_gid, "extra_groups": os.getgrouplist(user, entry.pw_gid)}, entry.pw_dir


def exit_code(status):
    return 128 + os.WTERMSIG(status) if os.WIFSIGNALED(status) else os.WEXITSTATUS(status)


def main(argv):
    command = argv[1:] or DEFAULT_COMMAND
    try:
        env = child_env(os.environ, named_list())
        ids, user_home = drop_to(os.environ.get("AV_BOX_USER", "hermes"))
        write_community(os.environ, COMMUNITY_FILE)
    except (OSError, ValueError) as err:
        log(f"refused to start: {err}")
        return EX_CONFIG

    grace = grace_seconds(os.environ)
    if user_home:  # a host that sets no HOME: the user's own, never root's
        env.setdefault("HOME", user_home)
    state = {"pid": None, "stopping": False, "signum": signal.SIGTERM}

    def on_stop(signum, _frame):
        if state["stopping"]:
            return
        state["stopping"] = True
        state["signum"] = signum
        if state["pid"] is None:
            return
        log(f"{signal.Signals(signum).name}: passing it on, {grace:g} s to exit")
        signal.setitimer(signal.ITIMER_REAL, grace)
        try:
            os.kill(state["pid"], signum)
        except ProcessLookupError:
            pass

    def on_deadline(_signum, _frame):
        log("still running at the deadline: killing its process group")
        try:
            os.killpg(state["pid"], signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass

    signal.signal(signal.SIGALRM, on_deadline)
    signal.signal(signal.SIGINT, on_stop)
    signal.signal(signal.SIGTERM, on_stop)

    home = env.get("HOME", "")
    try:
        child = subprocess.Popen(
            command, env=env, cwd=home if os.path.isdir(home) else "/",
            stdin=subprocess.DEVNULL, start_new_session=True, **ids,
        )
    except OSError as err:
        log(f"could not start {command[0]}: {err}")
        return 127
    state["pid"] = child.pid
    log(f"started {command[0]} as pid {child.pid} with {len(env)} named variables")
    if state["stopping"]:  # a signal landed between the handlers and the start
        state["stopping"] = False
        on_stop(state["signum"], None)  # the signal that landed, passed on as it came

    while True:  # waits without polling; a handler runs and the wait resumes
        pid, status = os.waitpid(-1, 0)
        if pid == child.pid:
            break
    signal.setitimer(signal.ITIMER_REAL, 0)
    if state["stopping"]:
        try:  # nothing the command started outlives it on a stop
            os.killpg(child.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
    code = exit_code(status)
    log(f"{command[0]} ended with {code}")
    return code


if __name__ == "__main__":
    sys.exit(main(sys.argv))
