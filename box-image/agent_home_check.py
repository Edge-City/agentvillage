"""What approvald makes of the agent's own files, in the finished image (box-image/image_check.sh pipes this in as root).

Usage: /usr/bin/python3 -I agent_home_check.py [<approval cli>]
  <approval cli>  another approval-md's cli.js, run by the image's Node (for a comparison by hand); the image's own
                  /usr/local/bin/approval when absent.

approvald runs as its own user with HOME at its store. It guards a write in anyone else's home (`files.write.guarded`,
which always asks), and the agent's home must not be anyone else's: a skill's script, a note, a memory file. The image
gives approvald search on that home (supervisor.py open_home, HERMES_HOME_MODE) and the launcher names it
(APPROVAL_AGENT_HOME). This program lays a box out with the image's own code, as the box's own users, and puts calls to
the real `approval hook hermes`, as approvald, with exactly the environment the supervisor and the launcher give it:

  plain    calls on the agent's own files: no `files.write.guarded`.
  guarded  calls on ~/.ssh, ~/.bashrc and another user's home: `files.write.guarded`; on approvald's policy and log: a
           class no agent may use at all (`policy.core`, `log.mutate`).
  closed   the plain calls again, once the agent has closed its home, or .hermes, to 0700: guarded again.
  reach    approvald lists neither the home nor .hermes and reads neither .env nor auth.json; Hermes's credential save
           leaves .hermes open to search; git run by approvald in a repository of the agent's runs nothing from it.

One line per case, `<group> <name>: <classes>`, then `agent_home=ok`, or one `wrong ...` line per wrong answer and
exit 1. It writes only in the container it runs in. Fake data only. Standard library only.
"""

import grp
import importlib.util
import json
import os
import pwd
import re
import shutil
import stat
import subprocess
import sys

BOX = "/opt/av-box"
LAUNCHER = "/opt/approvald/bin/approvald"
HERMES_PYTHON = "/opt/hermes/.venv/bin/python"
GUARDED = "files.write.guarded"
OTHER_USER, OTHER_UID = "av-other", 12345

wrong = []


def check(name, good, detail):
    print(f"{name}: {detail}")
    if not good:
        wrong.append(f"{name}: {detail}")


def load_supervisor():
    spec = importlib.util.spec_from_file_location("av_supervisor", f"{BOX}/supervisor.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def as_user(entry, argv, env, cwd, stdin=""):
    return subprocess.run(argv, input=stdin, capture_output=True, text=True, env=env, cwd=cwd, timeout=120,
                          user=entry.pw_uid, group=entry.pw_gid, extra_groups=[], umask=0o022)


def must(done, what):
    if done.returncode != 0:
        raise SystemExit(f"{what} failed ({done.returncode}): {done.stderr[-600:]}{done.stdout[-300:]}")
    return done


def mode_of(path):
    st = os.lstat(path)
    return f"{pwd.getpwuid(st.st_uid).pw_name} {grp.getgrgid(st.st_gid).gr_name} {stat.S_IMODE(st.st_mode):o}"


def launcher_homes():
    """The names the launcher exports for the agent's home, as its own lines set them."""
    with open(LAUNCHER, encoding="utf-8") as handle:
        lines = [line for line in handle.read().splitlines() if re.match(r"export APPROVAL_(HERMES|AGENT)_HOME=", line)]
    done = must(subprocess.run(["/bin/bash", "-c", "\n".join(lines) + '\nprintf "%s\\n%s\\n" "$APPROVAL_HERMES_HOME" "$APPROVAL_AGENT_HOME"'],
                               capture_output=True, text=True, env={}), "the launcher's exports")
    hermes_home, agent_home = done.stdout.split("\n")[:2]
    return {k: v for k, v in (("APPROVAL_HERMES_HOME", hermes_home), ("APPROVAL_AGENT_HOME", agent_home)) if v}


class Hook:
    """`approval hook hermes` as approvald, from its store."""

    def __init__(self, cli, approvald, env, store):
        self.cli, self.approvald, self.env, self.store, self.n = cli, approvald, env, store, 0
        self.log = f"{store}/.approval/log/events.jsonl"

    def approval(self, *args, stdin=""):
        return as_user(self.approvald, [*self.cli, *args], self.env, self.store, stdin)

    def classes(self, tool, tool_input, cwd):
        """The classes the hook gives one call: from its allow line, or from the request it opened."""
        self.n += 1
        call = f"check-{self.n}"
        start = os.path.getsize(self.log) if os.path.exists(self.log) else 0
        done = self.approval("hook", "hermes", "--as", "agent:hermes", "--harness-cap", "300s", "--timeout", "200ms",
                             "--interval", "50ms", stdin=json.dumps({
                                 "hook_event_name": "pre_tool_call", "session_id": f"s-{self.n}", "tool_use_id": call,
                                 "cwd": cwd, "profile": "default", "tool_name": tool, "tool_input": tool_input,
                                 "extra": {"turn_id": call, "tool_call_id": call}}))
        found = set()
        allowed = re.search(r"approval hook hermes: allow — (?:autonomous|granted): ([a-z0-9._, *-]+)", done.stderr)
        if done.returncode == 0 and allowed:
            found |= {c.strip() for c in re.split(r"[,\s]+", allowed[1]) if re.fullmatch(r"[a-z0-9_*-]+(\.[a-z0-9_*-]+)+", c.strip())}
        with open(self.log, "rb") as handle:
            handle.seek(start)
            for line in handle.read().splitlines():
                event = json.loads(line)
                payload = event.get("payload") or {}
                found |= {a.get("class") for a in payload.get("actions") or []} | {payload.get("class")}
        found |= set(re.findall(r"class ([a-z0-9_]+(?:\.[a-z0-9_]+)+)", done.stdout + done.stderr))
        found.discard(None)
        return sorted(found) or [f"no class (exit {done.returncode}: {(done.stderr or done.stdout).strip()[:200]})"]


def main(argv):
    sup = load_supervisor()
    hermes, approvald = pwd.getpwnam("hermes"), sup.approvald_entry()
    home, hermes_home, store = hermes.pw_dir, f"{hermes.pw_dir}/{sup.HERMES_DIR}", sup.STORE_PIN

    # The box, as the supervisor and Hermes make it.
    sup.ensure_home(home, hermes.pw_uid, hermes.pw_gid)
    sup.open_home(home, hermes.pw_uid, approvald.pw_gid)
    check("reach home", mode_of(home) == "hermes approvald 710", mode_of(home))
    agent_env = {"HOME": home, "HERMES_HOME": hermes_home, "PATH": sup.DEFAULT_PATH, **sup.GATEWAY_CONSTANTS}

    def agent(code):
        must(as_user(hermes, ["/bin/sh", "-euc", code], agent_env, home), f"as hermes: {code[:80]}")

    agent('mkdir -p -m 0700 "$HERMES_HOME"')  # as the control plane makes it
    must(as_user(hermes, [HERMES_PYTHON, "-c", (
        "from hermes_cli.config import ensure_hermes_home\n"
        "from hermes_cli.auth import _save_auth_store\n"
        "from hermes_constants import get_hermes_home, secure_parent_dir\n"
        "ensure_hermes_home()\n"
        "_save_auth_store({'providers': {}})\n"
        "tokens = get_hermes_home() / 'mcp-tokens'\n"
        "tokens.mkdir()\n"
        "secure_parent_dir(tokens / 'x.json')\n")], agent_env, "/opt/hermes"), "Hermes's own home set-up")
    check("reach .hermes after a credential save", mode_of(hermes_home) == "hermes hermes 701", mode_of(hermes_home))
    check("reach mcp-tokens after a credential save", mode_of(f"{hermes_home}/mcp-tokens") == "hermes hermes 700",
          mode_of(f"{hermes_home}/mcp-tokens"))
    agent(f'mkdir -p "$HERMES_HOME/skills" "$HERMES_HOME/memory"; cp -R {BOX}/overlay/skills/agent-profile '
          f'{BOX}/overlay/skills/index-network "$HERMES_HOME/skills/"; echo note > "$HERMES_HOME/memory/2026-01-01.md"; '
          'umask 077; echo FAKE=1 > "$HERMES_HOME/.env"; mkdir "$HOME/.ssh"; echo k > "$HOME/.ssh/authorized_keys"; '
          'umask 022; echo : > "$HOME/.bashrc"')
    # Another user's home, open to everyone: guarded because it is another's, not because it is closed.
    subprocess.run(["/usr/sbin/useradd", "--no-log-init", "-m", "-u", str(OTHER_UID), OTHER_USER], check=True,
                   capture_output=True)
    os.chmod(f"/home/{OTHER_USER}", 0o755)

    # approvald's store and environment: the supervisor's (approvald_env) and the launcher's.
    os.makedirs(store, exist_ok=True)
    os.chmod(store, sup.STORE_MODE)
    os.chown(store, approvald.pw_uid, approvald.pw_gid)
    os.mkdir(f"{store}/run", 0o700)
    os.chown(f"{store}/run", approvald.pw_uid, approvald.pw_gid)
    env = {**sup.approvald_env(), "APPROVAL_DAEMON_ID": "image-check", **launcher_homes()}
    check("reach approvald's HOME", env["HOME"] == store and not store.startswith(home), env["HOME"])
    check("reach the agent's home, named", env.get("APPROVAL_AGENT_HOME") == home, env.get("APPROVAL_AGENT_HOME"))
    cli = ["/opt/node/bin/node", argv[1]] if len(argv) > 1 else ["/usr/local/bin/approval"]
    hook = Hook(cli, approvald, env, store)
    print("approval-md: " + must(hook.approval("--version"), "approval --version").stdout.strip())
    must(hook.approval("init", "--dir", store, "--json"), "approval init")
    must(hook.approval("policy", "attest", "--bootstrap", "--as", "human:operator"), "approval policy attest")

    # `word` makes each round's calls new ones: the hook answers a call it has asked about before from that request.
    def write(path, word="x"):
        return "write_file", {"path": path, "content": word}

    def shell(command):
        return "terminal", {"command": command, "workdir": hermes_home}

    def plain(word):
        return {
            "skill script, agent-profile": shell(f"bun skills/agent-profile/scripts/profile.ts {word}".strip()),
            "skill script, index-network welcome": shell(f"bun skills/index-network/scripts/welcome.ts {word}".strip()),
            "write memory/welcome-state.json": write(f"{hermes_home}/memory/welcome-state.json", word),
            "write today's note": write(f"{hermes_home}/memory/2026-01-02.md", word),
            "append to a note": shell(f"echo {word} >> memory/2026-01-01.md"),
            "write a new folder's file": write(f"{home}/projects/new/notes.md", word),
        }

    guarded = {
        "write ~/.ssh/authorized_keys": write(f"{home}/.ssh/authorized_keys"),
        "write ~/.bashrc": write(f"{home}/.bashrc"),
        "append to ~/.bashrc": shell("echo x >> ~/.bashrc"),
        "write in another user's home": write(f"/home/{OTHER_USER}/notes.md"),
        "write approvald's policy": write(f"{store}/APPROVAL.md"),
        "write approvald's event log": write(f"{store}/.approval/log/events.jsonl"),
    }
    for name, (tool, tool_input) in plain("").items():
        got = hook.classes(tool, tool_input, hermes_home)
        check(f"plain {name}", GUARDED not in got and not got[0].startswith("no class"), ", ".join(got))
    for name, (tool, tool_input) in guarded.items():
        got = hook.classes(tool, tool_input, hermes_home)
        want = {"policy.core", "log.mutate"} if name.startswith("write approvald's") else {GUARDED}
        check(f"guarded {name}", bool(want & set(got)), ", ".join(got))

    # What approvald's user can do there with its own hands.
    def cannot(name, *command):
        done = as_user(approvald, list(command), env, store)
        check(f"reach {name}", done.returncode != 0, "refused" if done.returncode else "NOT refused")

    cannot("list the home", "/bin/ls", home)
    cannot("list .hermes", "/bin/ls", hermes_home)
    cannot("read .env", "/bin/cat", f"{hermes_home}/.env")
    cannot("read auth.json", "/bin/cat", f"{hermes_home}/auth.json")
    cannot("write in the home", "/bin/touch", f"{home}/x")
    cannot("write in memory", "/bin/touch", f"{hermes_home}/memory/x")
    # A repository of the agent's whose own settings name a program: git, as approvald, must not run it.
    git = shutil.which("git")
    agent('mkdir "$HOME/repo"; cd "$HOME/repo"; git init -q; printf "#!/bin/sh\\nid -un > /tmp/av-ran\\n" > run.sh; '
          'chmod 755 run.sh; git config core.fsmonitor "$PWD/run.sh"; git config core.pager "$PWD/run.sh"')
    done = as_user(approvald, [git, "status"], env, f"{home}/repo")
    check("reach git in the agent's repository", done.returncode != 0 and "dubious ownership" in done.stderr
          and not os.path.exists("/tmp/av-ran"), (done.stderr.strip().splitlines() or ["ran"])[0])
    got = hook.classes("terminal", {"command": "git push origin main", "workdir": f"{home}/repo"}, f"{home}/repo")
    check("reach the hook on a push from it", not os.path.exists("/tmp/av-ran"), ", ".join(got))

    # The agent takes the access away: the guard is back. The next start gives it again.
    for folder, word in ((".hermes", "again"), ("home", "once-more")):
        agent('chmod 700 "$HERMES_HOME"' if folder == ".hermes" else 'chmod 700 "$HOME"')
        for name, (tool, tool_input) in plain(word).items():
            if folder == "home" or hermes_home in json.dumps(tool_input):
                got = hook.classes(tool, tool_input, hermes_home)
                check(f"closed {folder}: {name}", GUARDED in got, ", ".join(got))
    agent('chmod 701 "$HERMES_HOME"')
    sup.open_home(home, hermes.pw_uid, approvald.pw_gid)
    got = hook.classes(*plain("next")["write today's note"], hermes_home)
    check("plain write today's note, after the next start", GUARDED not in got, ", ".join(got))

    for line in wrong:
        print("wrong " + line)
    print("agent_home=" + ("FAILED" if wrong else "ok"))
    return 1 if wrong else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
