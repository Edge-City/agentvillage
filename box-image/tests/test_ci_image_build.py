"""The CI job that builds the box image and checks it (.github/workflows/box-image.yml, box-image/image_check.sh).

No Docker here. The workflow is read as YAML and as text; the check script is read as text, syntax-checked by bash,
and run end to end against a fake `docker` on PATH that answers as the built image would (and wrong where a test
says), so its control flow, its exit codes and its clean-up by recorded id run here before they ever run in CI.
What only a real build and run can show is listed in box-image/README.md, "CI".
"""
import importlib.util
import json
import os
import re
import signal
import stat
import subprocess
import sys
import time
from pathlib import Path

import pytest
import yaml

BOX = Path(__file__).resolve().parents[1]
REPO = BOX.parent
WORKFLOW = REPO / ".github" / "workflows" / "box-image.yml"
CHECK = BOX / "image_check.sh"
DOCKERFILE = BOX / "Dockerfile"
PINS = BOX / "pins.env"


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


check_pins = _load("box_check_pins_ci", BOX / "check_pins.py")
supervisor = _load("box_supervisor_ci", BOX / "supervisor.py")
telegram = _load("box_telegram_patch_ci", BOX / "patch_telegram_conflict.py")
shell_hooks = _load("box_shell_hooks_patch_ci", BOX / "vendor" / "hermes-shell-hooks-fail-closed.py")
image_build = _load("box_image_build_ci", Path(__file__).with_name("test_image_build.py"))

PATHS = ["box-image/**", "!box-image/README.md", "!box-image/tests/**", ".dockerignore", "package.json", "bun.lock",
         ".github/workflows/box-image.yml"]


def workflow():
    return yaml.safe_load(WORKFLOW.read_text())


def triggers():
    data = workflow()
    return data.get("on", data.get(True))  # YAML 1.1 reads a bare `on` as true


def steps():
    (job,) = workflow()["jobs"].values()
    return job["steps"]


def step_running(fragment):
    found = [s for s in steps() if fragment in s.get("run", "")]
    assert len(found) == 1, fragment
    return found[0]


# ---- the workflow ---------------------------------------------------------------------------------------------------

def test_it_runs_by_hand_and_only_on_the_files_the_image_is_built_from():
    on = triggers()
    # No push trigger: the pull request's own run is the check, and it is not repeated when it lands on main.
    assert set(on) == {"workflow_dispatch", "pull_request"}
    assert on["workflow_dispatch"] in (None, {})
    assert on["pull_request"] == {"types": ["opened", "synchronize", "reopened", "ready_for_review"], "paths": PATHS}
    # A draft's pushes are skipped, and leaving draft is one of the types above; a run by hand is never skipped.
    (job,) = workflow()["jobs"].values()
    assert job["if"] == "${{ github.event_name != 'pull_request' || !github.event.pull_request.draft }}"
    # Not install/, skills/, plugins/ or workspace/: they change daily, and minutes are scarce.
    for path in PATHS:
        assert not path.lstrip("!").startswith(("install", "skills", "plugins", "workspace")), path


def test_it_reads_the_repo_and_nothing_more_and_a_newer_run_cancels_the_older():
    data = workflow()
    assert data["permissions"] == {"contents": "read"}
    assert data["concurrency"] == {"group": "box-image-${{ github.ref }}", "cancel-in-progress": True}
    (name, job), = data["jobs"].items()
    assert job["runs-on"] == "ubuntu-latest"
    assert job["timeout-minutes"] == 15  # the first run took 3 minutes
    assert "permissions" not in job and "services" not in job and "container" not in job and "strategy" not in job


def test_it_pushes_nothing_logs_in_nowhere_and_reads_no_secret():
    text = WORKFLOW.read_text()
    for never in ("docker push", "docker login", "secrets.", "--privileged", "pull_request_target", "--push",
                  "cache-to", "cache-from", "buildx", "type=gha", "GITHUB_TOKEN", "id-token", "packages:"):
        assert never not in text, never


def shell_code(text):
    """The shell's own code in `text`: comments dropped and the literal text inside quotes blanked, while a `$(...)`
    inside double quotes is kept (it runs). So a word found in what is left is a word the shell runs, not a message
    that names one. A reader for the two files below, in their own style, not a parser for every shell."""
    out, n = [], len(text)

    def scan(i, closer):
        depth = 0
        while i < n:
            c = text[i]
            if closer and c == ")" and depth == 0:
                out.append(")")
                return i + 1
            depth += {"(": 1, ")": -1}.get(c, 0)
            if c == "\\":  # an escaped character, or a line continued (one command, not two)
                out.append("  " if text[i + 1:i + 2] == "\n" else text[i:i + 2])
                i += 2
            elif c == "#" and (i == 0 or text[i - 1] in " \t\n;"):
                end = text.find("\n", i)
                i = n if end < 0 else end
            elif c == "'":
                end = text.index("'", i + 1)
                out.append("'" + re.sub(r"[^\n]", " ", text[i + 1:end]) + "'")
                i = end + 1
            elif c == '"':
                out.append('"')
                i += 1
                while text[i] != '"':
                    if text[i] == "\\":
                        out.append("  ")
                        i += 2
                    elif text.startswith("$(", i) and not text.startswith("$((", i):
                        out.append("$(")
                        i = scan(i + 2, True)
                    else:
                        out.append("\n" if text[i] == "\n" else " ")
                        i += 1
                out.append('"')
                i += 1
            elif text.startswith("$(", i) and not text.startswith("$((", i):
                out.append("$(")
                i = scan(i + 2, True)
            else:
                out.append(c)
                i += 1
        return i

    scan(0, False)
    return "".join(out)


#: Where a new command can start: a substitution, a list or pipe operator, a group, a new line, a backquote, `!`,
#: or a keyword.
COMMAND_START = re.compile(r"\$\(|&&|\|\||(?<![>&])&(?![&>\d])|[;|(){}\n`]|(?<!\S)!(?=\s)"
                           r"|\b(?:then|else|elif|do|if|while|until|fi|done|esac)\b")


def command_words(text):
    """The first word of every command in `text`, in order (an assignment as `NAME=`)."""
    words = []
    for segment in COMMAND_START.split(shell_code(text)):
        tokens = [t for t in segment.split() if t.strip("\"']")]
        if not tokens or re.match(r"\d*[<>]", tokens[0]):
            continue
        assignment = re.match(r"(\w+)=", tokens[0])
        words.append(assignment[1] + "=" if assignment else tokens[0])
    return words


#: docker's management commands: `docker image inspect` is the subcommand `image inspect`.
DOCKER_GROUPS = {"image", "container", "volume", "network", "system", "buildx", "builder", "compose", "manifest",
                 "trust", "context", "plugin", "swarm", "node", "service", "stack", "secret", "config"}


def docker_subcommands(text):
    found = set()
    for match in re.finditer(r"\bdocker\s+([a-z-]+)(?:\s+([a-z-]+))?", shell_code(text)):
        found.add(f"{match[1]} {match[2]}" if match[1] in DOCKER_GROUPS and match[2] else match[1])
    return found


#: The job, step by step: its name (or the action it uses) and the first word of every command its run line runs.
#: A new step, a new command in a step (a new line, or one chained onto a line), or another action fails here.
JOB = [
    ("actions/checkout@11d5960a326750d5838078e36cf38b85af677262", []),
    ("The commit", ["set", "commit=", "git", "[", "echo", "exit", "[", "git", "echo", "exit", "echo"]),
    ("Read the pins", ["set", "python3", "repo=", "sed", "digest=", "sed", "python3", "echo", "echo"]),
    ("Build (BuildKit, plain progress; tagged locally, never pushed)", ["set", "docker", "df", "docker"]),
    ("The image's id and size (job summary)", ["set", "id=", "docker", "size=", "docker", "labels=", "docker"]
     + ["echo"] * 7 + ["df"]),
    ("Check the image", ["set", "bash", "status=", "cat"] + ["echo"] * 4 + ["cat", "echo", "exit"]),
]


def test_the_job_runs_exactly_its_steps_and_commands_and_docker_only_builds_and_reads():
    """An allowlist, not a list of what must not appear: `docker image push`, `docker save | curl -T`, a new step
    or any other new command fails here, whatever it is called."""
    assert [(s.get("name", s.get("uses")), command_words(s.get("run", ""))) for s in steps()] == JOB
    assert [s["uses"] for s in steps() if "uses" in s] == [JOB[0][0]]
    runs = "\n".join(s.get("run", "") for s in steps())
    assert docker_subcommands(runs) == {"version", "build", "image inspect"}
    assert "`" not in shell_code(runs).replace("\\`", "")  # no backquoted command hides in a message


def test_the_check_script_asks_docker_only_to_run_read_and_remove_its_own_containers():
    """The script's docker subcommands, exactly: no push, save, login, pull, cp, commit, tag, volume or prune."""
    text = CHECK.read_text()
    assert docker_subcommands(text) == {"image inspect", "run", "exec", "inspect", "logs", "stop", "rm"}
    words = set(command_words(text))
    for never in ("curl", "wget", "nc", "ncat", "socat", "ssh", "scp", "sftp", "rsync", "ftp", "telnet", "git", "gh",
                  "eval", "source", "."):
        assert never not in words, never


def test_the_command_reader_sees_through_quotes_and_chains():
    code = 'echo "docker push is a word here"; x=$(docker image push a) && docker save a | curl -T - u # docker login'
    assert docker_subcommands(code) == {"image push", "save"}
    assert command_words(code) == ["echo", "x=", "docker", "docker", "curl"]
    assert command_words('if [ -n "$(git status)" ]; then echo "it\'s $((1 + 2))"; fi') == ["[", "git", "echo"]
    assert command_words("a=1\n{\n  echo x\n} >> out\nb 2>&1 &\nc") == ["a=", "echo", "b", "c"]
    assert command_words("docker run \\\n  -e X=1 image\nnext") == ["docker", "next"]


def test_every_action_is_pinned_as_the_repo_pins_them():
    """By full commit with its version in a comment, and the very pin another workflow here already uses."""
    others = "\n".join(p.read_text() for p in WORKFLOW.parent.glob("*.yml") if p != WORKFLOW)
    uses = re.findall(r"^\s*- uses: (\S+)( # v[0-9.]+)?$", WORKFLOW.read_text(), re.M)
    assert uses
    for ref, comment in uses:
        assert re.fullmatch(r"[a-z-]+/[a-z-]+@[0-9a-f]{40}", ref) and comment, ref
        assert f"uses: {ref}{comment}" in others, ref
    assert len(uses) == len(re.findall(r"uses:", WORKFLOW.read_text()))


def test_it_checks_out_the_exact_commit_and_keeps_no_credential():
    checkout = steps()[0]
    assert checkout["uses"].startswith("actions/checkout@")
    assert checkout["with"] == {"ref": "${{ github.event.pull_request.head.sha || github.sha }}",
                                "persist-credentials": False}
    commit = next(s for s in steps() if s.get("id") == "commit")
    assert commit["env"] == {"WANT": "${{ github.event.pull_request.head.sha || github.sha }}"}
    assert "commit=$(git rev-parse HEAD)" in commit["run"]
    assert 'if [ "$commit" != "$WANT" ]' in commit["run"] and 'git status --porcelain' in commit["run"]


def test_the_build_takes_the_base_from_the_two_pins_and_overlay_ref_from_the_commit():
    pins = next(s for s in steps() if s.get("id") == "pins")
    assert "python3 -I box-image/check_pins.py box-image/pins.env\n" in pins["run"]
    assert "repo=$(sed -n 's/^HERMES_IMAGE_REPO=//p' box-image/pins.env)" in pins["run"]
    assert "digest=$(sed -n 's/^HERMES_IMAGE_DIGEST=//p' box-image/pins.env)" in pins["run"]
    assert 'check_pins.py box-image/pins.env --image "$repo@$digest" --overlay-ref "$COMMIT"' in pins["run"]
    build = step_running("docker build ")
    builds = [line.strip() for line in build["run"].splitlines() if "docker build" in line]
    assert builds == ['docker build -f box-image/Dockerfile --progress=plain '
                      '--build-arg HERMES_IMAGE="$HERMES_IMAGE_REPO@$HERMES_IMAGE_DIGEST" '
                      '--build-arg OVERLAY_REF="$COMMIT" -t av-box:ci .']
    assert build["env"] == {"DOCKER_BUILDKIT": "1", "HERMES_IMAGE_REPO": "${{ steps.pins.outputs.repo }}",
                            "HERMES_IMAGE_DIGEST": "${{ steps.pins.outputs.digest }}",
                            "COMMIT": "${{ steps.commit.outputs.commit }}"}
    # The base's two values are pins the checker knows; the Dockerfile's first step refuses any other.
    assert {"HERMES_IMAGE_REPO", "HERMES_IMAGE_DIGEST"} <= set(check_pins.SHAPES)


def test_it_checks_the_image_it_built_and_reports_id_and_size():
    names = [s.get("name", s.get("uses", "")) for s in steps()]
    check = step_running("bash box-image/image_check.sh av-box:ci")
    assert 'bash box-image/image_check.sh av-box:ci "$COMMIT"' in check["run"]
    assert check["env"] == {"COMMIT": "${{ steps.commit.outputs.commit }}"}
    assert "exit $status" in check["run"] and "GITHUB_STEP_SUMMARY" in check["run"]
    summary = step_running("docker image inspect -f '{{.Id}}' av-box:ci")
    assert "docker image inspect -f '{{.Size}}' av-box:ci" in summary["run"]
    assert '>> "$GITHUB_STEP_SUMMARY"' in summary["run"]
    order = [steps().index(s) for s in (step_running("docker build "), summary, check)]
    assert order == sorted(order), names


def test_it_does_not_repeat_the_suites_test_yml_runs():
    for s in steps():
        assert "pytest" not in s.get("run", "") and "bun test" not in s.get("run", "")


def test_no_event_value_is_written_into_a_shell_line():
    for s in steps():
        assert "${{" not in s.get("run", ""), s.get("name")


# ---- the check script, read as text -----------------------------------------------------------------------------------

CHECKS = ["pins", "overlay_ref", "overlay_installer", "overlay_read_only", "user_hermes", "user_approvald",
          "users_differ", "bun_version", "node_version", "approval_version", "launcher", "shell_hooks_patch",
          "telegram_patch", "hermes_cannot_write", "bun_as_hermes", "bun_on_agent_path", "installer_import_as_hermes",
          "hermes_not_managed", "hygiene",
          "start_hold", "start_running", "start_community_file", "start_policy_file", "start_pidfile", "start_home",
          "start_agent_env_on_volume", "start_no_listener", "start_stop", "start_without_community"]
CHECKS.insert(CHECKS.index("start_hold"), "agent_home")


#: THE START's checks: all but the second start's, in the order they print.
START_CHECKS = [name for name in CHECKS if name.startswith("start_") and name != "start_without_community"]


def code_lines():
    return [line for line in CHECK.read_text().splitlines() if not line.lstrip().startswith("#")]


def script_value(name):
    """A NAME='value' assignment's value from the script (single-quoted, one line)."""
    found = re.findall(rf"^{name}='([^']*)'$", CHECK.read_text(), re.M)
    assert len(found) == 1, name
    return found[0]


def test_the_script_is_bash_clean_and_runnable():
    assert CHECK.read_text().startswith("#!/usr/bin/env bash\n")
    proc = subprocess.run(["bash", "-n", str(CHECK)], capture_output=True, text=True, timeout=30)
    assert proc.returncode == 0, proc.stderr
    assert CHECK.stat().st_mode & stat.S_IXUSR
    assert "set -euo pipefail" in code_lines()


def test_the_script_names_every_check():
    """Each check by name in the script (the runs below show each one printing its line)."""
    code = "\n".join(code_lines())
    for name in CHECKS:
        assert re.search(rf"(?<![\w-]){name}(?![\w-])", code), name


def test_every_container_runs_with_no_network_and_a_recorded_id():
    runs = [line for line in code_lines() if re.search(r"\bdocker run -", line)]
    assert len(runs) == 3  # in_image, THE START, the start without the pair
    for line in runs:
        assert "--network none" in line and "--cidfile" in line, line
    in_image = CHECK.read_text().split("in_image() {\n", 1)[1].split("}\n", 1)[0]
    assert 'docker run --rm --network none --cidfile "$(cid_file)" "$@"' in in_image
    # Every other run in the script goes through in_image, as_root or as_user.
    calls = re.findall(r"\b(in_image|as_root|as_user) ", "\n".join(code_lines()))
    assert len(calls) >= 18


def test_containers_are_removed_by_their_recorded_ids_in_a_trap_and_nothing_else_is_removed():
    text = CHECK.read_text()
    cleanup = text.split("cleanup() {\n", 1)[1].split("\n}\n", 1)[0]
    assert 'for file in "$work"/c.*/cid; do' in cleanup and 'id=$(cat "$file")' in cleanup
    assert 'docker rm -f -v "$id"' in cleanup
    assert "trap cleanup EXIT" in text and "trap 'exit 130' INT" in text and "trap 'exit 143' TERM" in text
    code = "\n".join(code_lines())
    assert code.count("docker rm ") == 1
    for never in ("prune", "--privileged", "--cap-add", "--security-opt", "docker push", "docker login", "docker rmi",
                  "docker volume", "docker system", "docker image rm", "docker kill", "--network host", "--pid",
                  "-v /var/run/docker.sock", "--device"):
        assert never not in text, never


def test_the_hygiene_line_is_the_dockerfiles_last_step():
    _, last = image_build.the_run("image_hygiene.py check")
    line = last.split("set -eu; ", 1)[1]
    assert line == ("/usr/bin/python3 -I /opt/av-box/build/image_hygiene.py check /opt/av-box/build/baseline.json "
                    "--hermes-patched")
    assert f"as_root {line} 2>" in CHECK.read_text()


def test_the_patch_markers_are_the_patch_scripts_own():
    assert script_value("SHELL_HOOKS_MARKER") == shell_hooks.MARKER
    assert shell_hooks.INSERT.count(shell_hooks.MARKER) == 1
    assert script_value("TELEGRAM_MARKER") == telegram.PATCH_MARKER
    assert telegram.PATCHED_RESTART.count(telegram.PATCH_MARKER) == 1
    assert script_value("TELEGRAM_UPSTREAM_FIXED") == telegram.UPSTREAM_FIXED_RESTART.strip()


def test_the_start_values_and_the_bytes_expected_are_the_supervisors(tmp_path):
    env = {"AV_COMMUNITY_AUDIENCE_ID": script_value("START_AUDIENCE"),
           "AV_COMMUNITY_SHARE_LABEL": script_value("START_LABEL"),
           "AV_SLEEP_MODE": "1", "AV_COMMUNITY_JOBS": script_value("START_JOBS")}
    assert supervisor.write_community(env, tmp_path / "community.json") == script_value("COMMUNITY_JSON") + "\n"
    assert (tmp_path / "community.json").read_text() == script_value("COMMUNITY_JSON") + "\n"
    # This branch has the job policy writer, so the start must write the policy file too.
    assert callable(supervisor.write_policy) and supervisor.POLICY_FILE == Path("/opt/av-box/post-village-policy.json")
    assert supervisor.write_policy(env, tmp_path / "policy.json") == script_value("POLICY_JSON") + "\n"
    assert supervisor.COMMUNITY_FILE == Path("/opt/av-box/community.json")
    text = CHECK.read_text()
    assert '-e AV_SLEEP_MODE=1 -e "AV_COMMUNITY_JOBS=$START_JOBS"' in text
    assert "start_community_file /opt/av-box/community.json COMMUNITY_JSON" in text
    assert "start_policy_file /opt/av-box/post-village-policy.json POLICY_JSON" in text


def test_the_hold_the_stop_and_the_refusal_are_the_supervisors():
    assert script_value("HOLD_LINE") == "av-box: hold reason=store-missing"
    assert 'return "store-missing", None' in (BOX / "supervisor.py").read_text()
    assert 'say(f"av-box: hold reason={word}")' in (BOX / "supervisor.py").read_text()
    # docker stop sends the image's STOPSIGNAL; the supervisor exits 128 + that signal in HOLD.
    assert ("STOPSIGNAL", "SIGINT") in image_build.steps()
    assert re.search(r"^STOP_EXIT=(\d+)$", CHECK.read_text(), re.M)[1] == str(128 + signal.SIGINT)
    assert re.search(r"^REFUSE_EXIT=(\d+)$", CHECK.read_text(), re.M)[1] == str(supervisor.EX_CONFIG)
    assert script_value("APPROVALD_PATH") == supervisor.APPROVALD_PATH


def test_the_first_start_adds_no_capability_and_the_second_has_no_community():
    text = CHECK.read_text()
    first = text.split('if docker run -d --network none --cidfile "$start"', 1)[1].split("; then", 1)[0]
    # The home: an empty anonymous volume (no source: the trap's `docker rm -v` removes it), not filled from the image.
    assert first.split()[:2] == ["--mount", "type=volume,dst=/home/hermes,volume-nocopy=true"]
    assert "-v " not in first and "--volume" not in first and "src=" not in first and "source=" not in first
    assert "--cap-add" not in first and "--user" not in first
    second = text.split('if docker run -d --network none --cidfile "$second"', 1)[1].split("; then", 1)[0]
    assert "AV_COMMUNITY" not in second and second.strip().startswith('"$image"')


def test_the_pins_the_script_reads_are_pins():
    for name in re.findall(r"\$\(pin ([A-Z_]+)\)", CHECK.read_text()):
        assert name in check_pins.SHAPES, name


ROOT_FILE_PY = re.search(r"^ROOT_FILE_PY='(.*?)'$", CHECK.read_text(), re.M | re.S)[1]
LISTEN_PY = re.search(r"^LISTEN_PY='(.*?)'$", CHECK.read_text(), re.M | re.S)[1]


def test_the_root_file_judge_runs(tmp_path):
    """The script's in-image judge of a root-owned 0644 file, run here (this user is not root)."""
    def judge(path, want):
        proc = subprocess.run([sys.executable, "-I", "-c", ROOT_FILE_PY, str(path), want], capture_output=True,
                              text=True, timeout=30)
        assert proc.returncode == 0, proc.stderr
        return proc.stdout.strip()

    assert judge(tmp_path / "none", "x") == "missing"
    assert judge(tmp_path, "x") == "not a regular file"
    (tmp_path / "f").write_text("x\n")
    if os.getuid() != 0:
        assert judge(tmp_path / "f", "x").startswith("owner ")


NOT_MANAGED_PY = re.search(r"^NOT_MANAGED_PY='(.*?)'$", CHECK.read_text(), re.M | re.S)[1]


def test_the_managed_scope_judge_runs(tmp_path):
    """The script's in-image judge of Hermes's managed scope, run here on a folder of its own for /etc/hermes and a
    stand-in hermes_cli (Hermes's interpreter is not here): ok only with the folder absent and get_managed_dir() None."""
    def judge(scope, answer):
        root = tmp_path / ("root-%s" % answer)
        (root / "hermes_cli").mkdir(parents=True, exist_ok=True)
        (root / "hermes_cli" / "__init__.py").write_text("")
        (root / "hermes_cli" / "managed_scope.py").write_text("def get_managed_dir():\n    return %r\n" % answer)
        code = "import sys; sys.path.insert(0, %r)\n" % str(root) + NOT_MANAGED_PY
        proc = subprocess.run([sys.executable, "-I", "-c", code, str(scope)], capture_output=True, text=True, timeout=30)
        assert proc.returncode == 0, proc.stderr
        return proc.stdout.strip()

    scope = tmp_path / "etc-hermes"
    assert judge(scope, None) == "ok"
    assert judge(scope, "/etc/elsewhere") == "Hermes answers managed scope /etc/elsewhere"
    scope.mkdir()
    (scope / "image-provenance.json").write_text("{}\n")
    assert judge(scope, None) == "%s exists: Hermes reads it as a managed scope" % scope
    (scope / "image-provenance.json").unlink()
    scope.rmdir()
    scope.symlink_to(tmp_path / "nowhere")  # a dangling link is still there
    assert judge(scope, None).endswith("exists: Hermes reads it as a managed scope")


def test_the_managed_scope_check_runs_as_hermes_on_hermes_interpreter_against_etc_hermes():
    text = CHECK.read_text()
    assert 'as_user hermes /opt/hermes/.venv/bin/python -I -c "$NOT_MANAGED_PY" /etc/hermes' in text
    assert "from hermes_cli import managed_scope" in NOT_MANAGED_PY and "get_managed_dir()" in NOT_MANAGED_PY
    # The directory the Dockerfile removes is the one the check looks for, and the one Hermes defaults to.
    _, args = image_build.the_run("/etc/hermes/image-provenance.json")
    assert "d=/etc/hermes;" in args


SUPERVISOR_PID_PY = re.search(r"^SUPERVISOR_PID_PY='(.*?)'$", CHECK.read_text(), re.M | re.S)[1]


def test_the_pidfile_path_and_the_entry_point_are_the_supervisors_and_the_dockerfiles():
    assert script_value("PID_FILE") == supervisor.PID_FILE == "/run/av-supervisor.pid"
    (entrypoint,) = [json.loads(args) for keyword, args in image_build.steps() if keyword == "ENTRYPOINT"]
    assert script_value("ENTRY_POINT").split() == entrypoint == ["/usr/bin/python3", "-I", "/opt/av-box/supervisor.py"]
    text = CHECK.read_text()
    assert "/usr/bin/stat -c '%U %a' \"$PID_FILE\"" in text and '[ "$got" != "root 644" ]' in text
    assert '-c "$SUPERVISOR_PID_PY" /proc "$PID_FILE" $ENTRY_POINT' in text


def test_the_pidfile_judge_finds_the_entry_point_by_its_command_line(tmp_path):
    """The script's in-container judge, run here on stand-in /proc trees: the pid is found by the entry point's exact
    command line, never assumed to be 1."""
    entry = ["/usr/bin/python3", "-I", "/opt/av-box/supervisor.py"]

    def judge(procs, held):
        root = tmp_path / f"case{len(list(tmp_path.iterdir()))}"
        (root / "proc").mkdir(parents=True)
        for name, argv in procs.items():
            (root / "proc" / name).mkdir()
            if argv is not None:
                (root / "proc" / name / "cmdline").write_bytes(b"".join(a.encode() + b"\0" for a in argv))
        if held is not None:
            (root / "pid").write_bytes(held)
        proc = subprocess.run([sys.executable, "-I", "-c", SUPERVISOR_PID_PY, str(root / "proc"), str(root / "pid"),
                               *entry], capture_output=True, text=True, timeout=30)
        assert proc.returncode == 0, proc.stderr
        return proc.stdout.strip()

    noise = {"self": None, "net": None, "2": [], "77": ["/usr/bin/python3", "-I", "-c", "x", *entry]}
    # Plain docker: the entry point is pid 1.
    assert judge({"1": entry, **noise}, b"1\n") == "ok"
    # A host with its own init: pid 1 is the init, the entry point another pid, and only that pid passes.
    host = {"1": ["/sbin/init"], "412": entry, **noise}
    assert judge(host, b"412\n") == "ok"
    assert judge(host, b"1\n").startswith("it holds b'1\\n', not the entry point pid 412")
    for held in (b"412", b"412\n\n", b" 412\n", b"0412\n", b""):
        assert judge(host, held).startswith("it holds "), held
    assert judge(host, None) == "missing"
    # The entry point's words with one more, one fewer, or another interpreter are not the entry point.
    near = {"1": ["/sbin/init"], "5": entry + ["x"], "6": entry[:2], "7": ["python3", *entry[1:]]}
    assert judge(near, b"5\n") == "0 processes run the entry point, not 1: []"
    assert judge({"1": entry, "51": entry}, b"1\n") == "2 processes run the entry point, not 1: [1, 51]"


# ---- .dockerignore, CODEOWNERS --------------------------------------------------------------------------------------

def test_the_script_and_the_workflow_stay_out_of_the_image():
    for path in ("box-image/image_check.sh", ".github/workflows/box-image.yml", "box-image/tests/test_ci_image_build.py"):
        assert image_build.ignored(path), path
    copied = " ".join(args for keyword, args in image_build.steps() if keyword == "COPY")
    assert "image_check.sh" not in copied and "box-image.yml" not in copied


def test_the_readme_says_when_it_runs_what_it_proves_what_it_does_not_and_that_it_pushes_nothing():
    readme = (BOX / "README.md").read_text()
    ci = readme.split("\n## CI\n", 1)[1].split("\n## ", 1)[0]
    for words in ("**It pushes nothing**", "**When it runs.**", "**A\nrelease image is built by dispatch**",
                  "**What a green run proves**", "**What it does not prove** (these need Fly)", "store's pin",
                  "`CAP_SYS_ADMIN`", "approvald's bind", "the uid drop under a real\ngateway start",
                  "a stop inside the host's limit with both children's flushes", "**The same check locally**",
                  'box-image/image_check.sh av-box:local "$(git rev-parse HEAD)"', "15-minute limit"):
        assert words in ci, words
    for name in CHECKS:
        assert f"`{name}`" in ci, name
    for words in ("(no check is ever skipped)", "`--mount type=volume,dst=/home/hermes,volume-nocopy=true`",
                  "`/proc/net/tcp`, `tcp6` and\n  `unix`", "home /home/hermes: handed over", "allowlist",
                  "`version`, `build` and `image inspect`", "its scope step has an arm for `box-image.yml`"):
        assert words in ci, words
    assert "=skipped" not in ci and "skipped when" not in ci


def test_the_readme_says_what_ci_shows_and_what_still_needs_a_real_host():
    readme = (BOX / "README.md").read_text()
    built = readme.split("\n## What needs a built image to check\n", 1)[1].split("\n## ", 1)[0]
    opening = built.split("\nEach item below", 1)[0]
    assert "Nothing below has been seen yet" not in built and "No image has been built" not in built
    for name in CHECKS:
        assert f"`{name}`" in opening, name
    for words in ("**the store's pin**", "**approvald's bind**", "**the uid\ndrop under a real gateway start**",
                  "**a stop inside the host's limit with\nboth children's flushes**"):
        assert words in opening, words


# ---- the check script, run against a fake docker --------------------------------------------------------------------

FAKE_DOCKER = r'''
import json, os, subprocess, sys, time

state = os.environ["FAKE_DOCKER_STATE"]
faults = set(filter(None, os.environ.get("FAKE_DOCKER_FAULTS", "").split(",")))
pins_text = open(os.environ["FAKE_PINS"]).read()
pins = dict(l.split("=", 1) for l in pins_text.splitlines() if l and not l.startswith("#"))
commit = os.environ["FAKE_COMMIT"]
args = sys.argv[1:]
with open(os.path.join(state, "calls.jsonl"), "a") as log:
    log.write(json.dumps(args) + "\n")

SHELL_HOOKS = "/opt/hermes/agent/shell_hooks.py"
ADAPTER = "/opt/hermes/plugins/platforms/telegram/adapter.py"
VALUE_OPTS = {"--cidfile", "--user", "--workdir", "--entrypoint", "--network", "--mount", "-e"}
#: THE START's home: an empty anonymous volume Docker does not fill from the image. Mounted so, its top is root's
#: 0755 and the supervisor hands it over (and logs it); with no volume, or one Docker fills from the image's own
#: hermes:hermes 0700 directory, the supervisor finds the home already the user's and keeps it, saying nothing.
EMPTY_HOME = "type=volume,dst=/home/hermes,volume-nocopy=true"
HOME_LINE = "[supervisor] home /home/hermes: handed over\n"


def box_file(cid):
    return os.path.join(state, "box-" + cid + ".json")


def load(cid):
    try:
        with open(box_file(cid)) as handle:
            return json.load(handle)
    except OSError:
        return None


def save(cid, box):
    with open(box_file(cid), "w") as handle:
        json.dump(box, handle)


def out(text="", code=0):
    sys.stdout.write(text)
    sys.exit(code)


def fail(code, text):
    sys.stderr.write(text + "\n")
    sys.exit(code)


def inside(user, workdir, rest):
    entry, rest = rest[0], rest[1:]
    if entry == "/bin/cat" and rest == ["/opt/av-box/pins.env"]:
        out(pins_text + ("EXTRA=1\n" if "pins" in faults else ""))
    if entry == "/usr/bin/python3" and rest[:2] == ["-I", "-c"] and rest[3] == "/opt/av-box/OVERLAY_REF":
        good = rest[4] == commit and user == "0:0" and "overlay_ref" not in faults
        out("ok\n" if good else "its bytes are not the expected ones: b'0'\n")
    if entry == "/usr/bin/test" and rest == ["-f", "/opt/av-box/overlay/install/install.ts"]:
        sys.exit(1 if "no_installer" in faults else 0)
    if entry == "/usr/bin/find" and rest[0] == "/opt/av-box/overlay" and user == "0:0":
        out("/opt/av-box/overlay/install\n" if "overlay_rw" in faults else "")
    if entry == "/usr/bin/getent" and rest == ["passwd", "hermes", "approvald"]:
        h_uid = "0" if "hermes_root" in faults else "10000"
        h_gid = "999" if "shared_group" in faults else "10000"
        h_home = "/opt/data" if "hermes_passwd_home" in faults else "/home/hermes"
        out("hermes:x:%s:%s::%s:/bin/sh\napprovald:x:10001:999::/nonexistent:/usr/sbin/nologin\n" % (h_uid, h_gid, h_home))
    if entry == "/usr/bin/getent" and rest == ["group", "approvald"]:
        out("approvald:x:999:%s\n" % ("hermes" if "group_member" in faults else ""))
    if entry == "/opt/av-box/bin/bun" and rest == ["--version"]:
        if user == "hermes" and "bun_as_hermes" in faults:
            fail(126, "permission denied")
        out(("1.0.0" if user == "0:0" and "bun" in faults else pins["BUN_VERSION"]) + "\n")
    if entry == "/usr/bin/env" and rest == ["-i", "HOME=/home/hermes", "/bin/bash", "-lc", "bun --version"]:
        if user != "hermes" or "bun_not_on_path" in faults:
            fail(127, "/bin/bash: line 1: bun: command not found")
        out(pins["BUN_VERSION"] + "\n")
    if entry == "/opt/av-box/bin/bun" and rest == ["--no-env-file", "install/config.ts"]:
        if user == "hermes" and workdir == "/opt/av-box/overlay" and "installer" not in faults:
            sys.exit(0)
        fail(1, "error: Cannot find package 'yaml'")
    if entry == "/opt/node/bin/node" and rest == ["--version"]:
        out("v" + ("20.0.0" if "node" in faults else pins["NODE_VERSION"]) + "\n")
    if (entry == "/usr/bin/env" and user == "approvald"
            and rest == ["-i", "PATH=/usr/local/bin:/usr/bin:/bin", "/usr/local/bin/approval", "--version"]):
        out(("0.0.1" if "approval" in faults else pins["APPROVAL_MD_VERSION"]) + "\n")
    if entry == "/usr/bin/stat" and rest == ["-c", "%U:%G %a %F", "/opt/approvald/bin/approvald"]:
        out("root:root %s regular file\n" % ("775" if "launcher_mode" in faults else "755"))
    if entry == "/usr/bin/sha256sum" and rest == ["/opt/approvald/bin/approvald"]:
        sha = "0" * 64 if "launcher_sha" in faults else pins["APPROVALD_LAUNCHER_SHA256"]
        out(sha + "  /opt/approvald/bin/approvald\n")
    if entry == "/bin/bash" and rest == ["-n", "/opt/approvald/bin/approvald"]:
        if "launcher_syntax" in faults:
            fail(2, "/opt/approvald/bin/approvald: line 3: syntax error")
        sys.exit(0)
    if entry == "/usr/bin/python3" and rest == ["-I", "/opt/av-box/build/image_hygiene.py", "hermes-patched"]:
        if "patched_files" in faults:
            fail(1, "ModuleNotFoundError: No module named 'hermes_cli'")
        out(SHELL_HOOKS + "\n" + ADAPTER + "\n")
    if entry == "/bin/grep" and rest[:3] == ["-c", "-F", "--"]:
        marker, path = rest[3], rest[4]
        want = {SHELL_HOOKS: os.environ["FAKE_SHELL_HOOKS_MARKER"], ADAPTER: os.environ["FAKE_TELEGRAM_MARKER"]}
        if path == SHELL_HOOKS and want[path] == marker and "shell_hooks_twice" in faults:
            out("2\n")
        if want.get(path) == marker and not (path == ADAPTER and "telegram" in faults) and not (
                path == SHELL_HOOKS and "shell_hooks" in faults):
            out("1\n")
        out("0\n", 1)
    if entry == "/bin/sh" and rest[0] == "-c" and user == "hermes":
        need = {"/opt/av-box", "/opt/approvald", "/opt/node", "/opt/hermes", "/opt/hermes/agent",
                "/opt/hermes/plugins/platforms/telegram"}
        if not need <= set(rest[3:]):
            out("missing folders\ncontrol hermes\n")
        out(("writable /opt/node\n" if "writable" in faults else "") + "control hermes\n")
    if entry == "/opt/hermes/.venv/bin/python" and rest[:2] == ["-I", "-c"] and rest[3:] == ["/etc/hermes"]:
        # The script's own judge, run here as Hermes's interpreter would run it, as hermes: on a folder of the fake's
        # own for /etc/hermes (present under `etc_hermes`), with a stand-in hermes_cli whose get_managed_dir answers
        # None, or a scope under `managed_dir` (as HERMES_MANAGED_DIR would make it).
        if user != "hermes":
            fail(1, "fake docker: the managed-scope judge runs as hermes")
        pkg = os.path.join(state, "hermes-root", "hermes_cli")
        os.makedirs(pkg, exist_ok=True)
        open(os.path.join(pkg, "__init__.py"), "w").close()
        with open(os.path.join(pkg, "managed_scope.py"), "w") as handle:
            handle.write("def get_managed_dir():\n    return %r\n" % ("/etc/elsewhere" if "managed_dir" in faults else None))
        etc = os.path.join(state, "etc-hermes")
        if "etc_hermes" in faults:
            os.makedirs(etc, exist_ok=True)
        code = "import sys; sys.path.insert(0, %r)\n" % os.path.dirname(pkg) + rest[2]
        judged = subprocess.run([sys.executable, "-I", "-c", code, etc], capture_output=True, text=True, timeout=30)
        sys.stdout.write(judged.stdout)
        sys.stderr.write(judged.stderr)
        sys.exit(judged.returncode)
    if (entry == "/usr/bin/python3" and user == "0:0" and rest == ["-I", "/opt/av-box/build/image_hygiene.py",
            "check", "/opt/av-box/build/baseline.json", "--hermes-patched"]):
        out("image_hygiene=dirty\n" if "hygiene" in faults else "image_hygiene=clean\n", 1 if "hygiene" in faults else 0)
    if entry == "/usr/bin/python3" and user == "0:0" and rest == ["-I", "-"]:
        if sys.stdin.read() != open(os.environ["FAKE_AGENT_HOME_PY"]).read():
            fail(1, "fake docker: another program than agent_home_check.py")
        if "agent_home_stops" in faults:
            fail(1, "approval init failed (1)")
        bad = "agent_home" in faults
        out("plain a note: files.write\n" + ("wrong plain a note: files.write.guarded\nagent_home=FAILED\n" if bad
                                              else "agent_home=ok\n"), 1 if bad else 0)
    fail(127, "fake docker: no such command in the image: %r" % ([entry] + rest))


def run(argv):
    opts, env, flags, i = {}, {}, set(), 0
    while argv[i].startswith("-"):
        option = argv[i]
        if option in ("--rm", "-d", "-i"):
            flags.add(option)
            i += 1
            continue
        if option not in VALUE_OPTS:
            fail(125, "fake docker: an option this check never uses: " + option)
        value = argv[i + 1]
        i += 2
        if option == "-e":
            key, _, val = value.partition("=")
            env[key] = val
        elif option == "--mount":
            opts.setdefault("--mount", []).append(value)
        else:
            opts[option] = value
    image, rest = argv[i], argv[i + 1:]
    if opts.get("--network") != "none":
        fail(125, "fake docker: a container with a network")
    cidfile = opts.get("--cidfile")
    if not cidfile or os.path.exists(cidfile):
        fail(125, "fake docker: no cidfile, or one that exists")
    cid = "%064x" % (len([f for f in os.listdir(state) if f.startswith("box-")]) + 1)
    box = {"rm": "--rm" in flags, "env": env, "mounts": opts.get("--mount", []), "running": False, "exit": 0,
           "stderr": "", "image": image}
    box["handed_over"] = box["mounts"] == [EMPTY_HOME]
    if "-d" in flags and "start_run" in faults and "AV_COMMUNITY_AUDIENCE_ID" in env:
        fail(125, "docker: Error response from daemon: no space left on device")  # no container, no cidfile
    with open(cidfile, "w") as handle:
        handle.write(cid)
    if "-d" in flags:
        said = HOME_LINE if box["handed_over"] and "home_kept" not in faults else ""
        if "AV_COMMUNITY_AUDIENCE_ID" not in env:
            refused = "" if "refuse_line" in faults else "[supervisor] refused to start: neither pair is set\n"
            box.update(exit=1 if "refuse_exit" in faults else 78, stderr=refused)
        elif "hold" in faults:
            box.update(exit=1, stderr="Traceback (most recent call last): boom\n")
        elif "hold_then_exit" in faults:  # says HOLD, then is gone: every docker exec after it fails with it
            box.update(exit=0, stderr=said + "av-box: hold reason=store-missing\n")
        elif "hold_word" in faults:  # stays up but never says HOLD: the wait runs out (START_WAIT_S)
            box.update(running=True, stderr=said + "av-box: hold reason=store-swapped\n")
        else:
            box.update(running=True, stderr=said + "av-box: hold reason=store-missing\n")
        save(cid, box)
        out(cid + "\n")
    box["removed"] = True  # --rm: gone once it ends
    save(cid, box)
    if "--entrypoint" not in opts:
        fail(125, "fake docker: a short run without an entrypoint")
    inside(opts.get("--user"), opts.get("--workdir"), [opts["--entrypoint"]] + rest)


def main():
    if args[:2] == ["image", "inspect"]:
        sys.exit(0)
    if args[0] == "run":
        run(args[1:])
    if args[0] == "logs":
        box = load(args[1])
        if box is None:
            fail(1, "Error: No such container")
        if "slow" in faults:
            time.sleep(2)
        sys.stderr.write(box["stderr"])
        sys.exit(0)
    if args[:2] == ["inspect", "-f"]:
        box = load(args[3])
        if box is None or box.get("removed"):
            fail(1, "Error: No such object")
        assert args[2] == "{{.State.Running}} {{.State.ExitCode}}", args
        out("%s %d\n" % ("true" if box["running"] else "false", box["exit"]))
    if args[0] == "exec":
        assert args[1:3] == ["-u", "0"], args
        box = load(args[3])
        if box is None or not box["running"]:
            fail(1, "Error: container is not running")
        rest = args[4:]
        if rest[:3] == ["/usr/bin/python3", "-I", "-c"] and rest[4:] == ["/proc/net"]:
            assert rest[3] == os.environ["FAKE_LISTEN_PY"], rest
            if "proc_fail" in faults:
                fail(1, "FileNotFoundError: /proc/net/unix")
            out("tcp6 00000000000000000000000000000000:1F90\nunix /run/x.sock\n" if "proc_listener" in faults else "")
        if rest[:3] == ["/usr/bin/python3", "-I", "-c"] and rest[4:6] == ["/proc", "/run/av-supervisor.pid"]:
            # The pidfile's judge, run as given on a stand-in /proc: the supervisor at pid 1 (plain docker), this
            # exec's own python, entries that are not pids; a second supervisor and a wrong pid where a fault says.
            proc, pidfile = os.path.join(state, "proc"), os.path.join(state, "av-supervisor.pid")
            entry = ["/usr/bin/python3", "-I", "/opt/av-box/supervisor.py"]
            pids = {"1": entry, "38": rest, "self": None, "net": None}
            if "pidfile_two" in faults:
                pids["51"] = entry
            for name, argv in pids.items():
                os.makedirs(os.path.join(proc, name), exist_ok=True)
                if argv is not None:
                    with open(os.path.join(proc, name, "cmdline"), "wb") as handle:
                        handle.write(b"".join(a.encode() + b"\0" for a in argv))
            with open(pidfile, "w") as handle:
                handle.write("38\n" if "pidfile_pid" in faults else "1\n")
            judged = subprocess.run([sys.executable, "-I", "-c", rest[3], proc, pidfile, *rest[6:]],
                                    capture_output=True, text=True)
            sys.stderr.write(judged.stderr)
            out(judged.stdout, judged.returncode)
        if rest == ["/usr/bin/stat", "-c", "%U %a", "/run/av-supervisor.pid"]:
            if "pidfile_absent" in faults:
                fail(1, "/usr/bin/stat: cannot statx '/run/av-supervisor.pid': No such file or directory")
            out("%s %s\n" % ("hermes" if "pidfile_owner" in faults else "root", "600" if "pidfile_mode" in faults else "644"))
        if rest[:3] == ["/usr/bin/python3", "-I", "-c"]:
            want = {"/opt/av-box/community.json": os.environ["FAKE_COMMUNITY_JSON"],
                    "/opt/av-box/post-village-policy.json": os.environ["FAKE_POLICY_JSON"]}
            broken = {"/opt/av-box/community.json": "community", "/opt/av-box/post-village-policy.json": "policy"}
            if want.get(rest[4]) == rest[5] and broken.get(rest[4]) not in faults:
                out("ok\n")
            out("mode 664, not 644\n")
        if rest == ["/usr/bin/stat", "-c", "%U %G %a", "/home/hermes"]:
            out("%s %s %s\n" % ("root" if "home_owner" in faults else "hermes",
                                "hermes" if "home_group" in faults else "approvald",
                                "755" if "home_mode" in faults else "700" if "home_group" in faults else "710"))
        if rest[:8] == ["runuser", "-u", "hermes", "--", "bash", "--noprofile", "--norc", "-c"] and len(rest) == 9:
            assert rest[8] == 'printf "%s\\n%s\\n%s\\n" "$HOME" "$HERMES_HOME" "$(stat -c %m "$HOME")"', rest
            home = "/opt/data" if "passwd_home" in faults else "/home/hermes"
            data = "/opt/data" if "hermes_home" in faults else "/home/hermes/.hermes"
            out("%s\n%s\n%s\n" % (home, data, "/" if "no_volume" in faults or "passwd_home" in faults else "/home/hermes"))
        if rest[:2] == ["/bin/sh", "-c"]:  # the pinned base has no ss; these faults stand for it
            out("" if faults & {"no_ss", "proc_listener", "proc_fail"} else "/usr/bin/ss\n")
        if rest == ["/usr/bin/ss", "-H", "-ltnx"]:
            out("tcp LISTEN 0 4096 0.0.0.0:8080\n" if "listener" in faults else "")
        fail(127, "fake docker exec: %r" % rest)
    if args[:3] == ["stop", "-t", "20"]:
        box = load(args[3])
        if box["running"]:  # a container that has already exited keeps its code
            box.update(running=False, exit=137 if "stop" in faults else 130)
            save(args[3], box)
        sys.exit(0)
    if args[:3] == ["rm", "-f", "-v"]:
        box = load(args[3])
        with open(os.path.join(state, "removed.txt"), "a") as handle:
            handle.write(args[3] + "\n")
        if box is None or box.get("removed"):
            fail(1, "Error: No such container: " + args[3])
        box.update(removed=True, running=False)
        save(args[3], box)
        sys.exit(0)
    fail(125, "fake docker: a command this check never uses: %r" % args)


main()
'''

COMMIT = "4c490e588437d496b72e62fe6a8318b021df2f91"
EMPTY_HOME = re.search(r'^EMPTY_HOME = "(.*)"$', FAKE_DOCKER, re.M)[1]  # the fake's, which the script must use


@pytest.fixture
def fake(tmp_path):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    (bin_dir / "fake_docker.py").write_text(FAKE_DOCKER)
    docker = bin_dir / "docker"
    docker.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{bin_dir / "fake_docker.py"}" "$@"\n')
    docker.chmod(0o755)
    state = tmp_path / "state"
    state.mkdir()
    temp = tmp_path / "temp"
    temp.mkdir()
    env = {
        "PATH": f"{bin_dir}:{os.environ.get('PATH', '/usr/bin:/bin')}",
        "TMPDIR": str(temp),
        "FAKE_DOCKER_STATE": str(state),
        "FAKE_PINS": str(PINS),
        "FAKE_COMMIT": COMMIT,
        "FAKE_SHELL_HOOKS_MARKER": shell_hooks.MARKER,
        "FAKE_TELEGRAM_MARKER": telegram.PATCH_MARKER,
        "FAKE_LISTEN_PY": LISTEN_PY,
        "FAKE_AGENT_HOME_PY": str(BOX / "agent_home_check.py"),
        "FAKE_COMMUNITY_JSON": supervisor.write_community(
            {"AV_COMMUNITY_AUDIENCE_ID": "agentvillage/imagecheck", "AV_COMMUNITY_SHARE_LABEL": "Image check"},
            tmp_path / "community.json").rstrip("\n"),
        "FAKE_POLICY_JSON": supervisor.write_policy({"AV_SLEEP_MODE": "1", "AV_COMMUNITY_JOBS": "daily_digest"},
                                                    tmp_path / "policy.json").rstrip("\n"),
    }

    class Fake:
        def __init__(self):
            self.env, self.state, self.temp = env, state, temp

        def run(self, *faults, args=("av-box:ci", COMMIT)):
            run_env = dict(self.env, FAKE_DOCKER_FAULTS=",".join(faults))
            proc = subprocess.run(["bash", str(CHECK), *args], env=run_env, capture_output=True, text=True,
                                  timeout=120)
            return proc.returncode, proc.stdout, proc.stderr

        def calls(self):
            path = self.state / "calls.jsonl"
            return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

        def created(self):
            return {p.name[4:-5] for p in self.state.glob("box-*.json")}

        def removed(self):
            path = self.state / "removed.txt"
            return set(path.read_text().split()) if path.exists() else set()

        def lines(self, stdout):
            return dict(re.findall(r"^image_check (\w+)=(\S+)", stdout, re.M))

    return Fake()


def assert_all_removed_and_nothing_else_touched(fake):
    created = fake.created()
    assert created and fake.removed() == created  # every recorded id, --rm runs included
    for box in fake.state.glob("box-*.json"):
        assert json.loads(box.read_text())["removed"] is True, box.name
    for call in fake.calls():
        assert call[0] in ("image", "run", "logs", "inspect", "exec", "stop", "rm"), call
    assert not list(fake.temp.iterdir())  # its own work folder is gone too


def test_a_good_image_passes_every_check(fake):
    code, out, err = fake.run()
    assert code == 0, out + err
    lines = fake.lines(out)
    assert {name: lines.get(name) for name in CHECKS} == {name: "ok" for name in CHECKS}
    assert out.rstrip().endswith(f"image_check result=ok ({len(CHECKS)} checks)")
    assert_all_removed_and_nothing_else_touched(fake)
    starts = [c for c in fake.calls() if c[:2] == ["run", "-d"]]
    assert len(starts) == 2
    assert all("--cap-add" not in " ".join(c) for c in fake.calls())


#: Each fault the fake can break, and the checks it must fail: every other check must pass. Every check has a fault
#: that fails it alone, except where the script itself makes one failure take others with it (below).
FAULTS = [
    ("pins", {"pins"}),
    ("overlay_ref", {"overlay_ref"}),
    ("no_installer", {"overlay_installer"}),
    ("overlay_rw", {"overlay_read_only"}),
    ("hermes_root", {"user_hermes"}),
    ("hermes_passwd_home", {"user_hermes"}),
    ("group_member", {"user_approvald"}),
    ("shared_group", {"users_differ"}),
    ("bun", {"bun_version"}),
    ("node", {"node_version"}),
    ("approval", {"approval_version"}),
    ("launcher_mode", {"launcher"}),
    ("launcher_sha", {"launcher"}),
    ("launcher_syntax", {"launcher"}),
    ("shell_hooks", {"shell_hooks_patch"}),  # its marker missing
    ("shell_hooks_twice", {"shell_hooks_patch"}),  # its marker twice
    ("telegram", {"telegram_patch"}),
    # Hermes's interpreter names no patched file: both patch checks, and the write check misses their folders.
    ("patched_files", {"shell_hooks_patch", "telegram_patch", "hermes_cannot_write"}),
    ("writable", {"hermes_cannot_write"}),
    ("bun_as_hermes", {"bun_as_hermes"}),
    ("bun_not_on_path", {"bun_on_agent_path"}),  # Bun is in the image, but the agent's shell does not find it by name
    ("installer", {"installer_import_as_hermes"}),
    ("etc_hermes", {"hermes_not_managed"}),  # the base's /etc/hermes left in the image
    ("managed_dir", {"hermes_not_managed"}),  # no /etc/hermes, but Hermes still answers a managed scope
    ("hygiene", {"hygiene"}),
    ("agent_home", {"agent_home"}),  # approvald still guards one of the agent's own files
    ("agent_home_stops", {"agent_home"}),  # the program ends before it answers
    ("hold_word", {"start_hold"}),  # up, but never the HOLD line: the wait runs out (30 s)
    # Says HOLD, then is gone: not running, and every docker exec into it and its stop's exit code go with it.
    ("hold_then_exit", set(START_CHECKS) - {"start_hold"}),
    ("community", {"start_community_file"}),
    ("policy", {"start_policy_file"}),
    ("pidfile_absent", {"start_pidfile"}),  # never written, or removed while it runs
    ("pidfile_owner", {"start_pidfile"}),  # not root's
    ("pidfile_mode", {"start_pidfile"}),  # 0600: the umask, not an fchmod
    ("pidfile_pid", {"start_pidfile"}),  # a pid, but not the entry point's
    ("pidfile_two", {"start_pidfile"}),  # two processes run the entry point: which one is meant cannot be told
    ("home_owner", {"start_home"}),  # the hand-over did not happen: root's
    ("home_mode", {"start_home"}),  # handed over with its mode kept: 0755
    ("home_group", {"start_home"}),  # handed over and closed, but approvald cannot pass through
    ("home_kept", {"start_home"}),  # right owner and mode, but no hand-over said: not the path this check names
    ("hermes_home", {"start_agent_env_on_volume"}),  # the pinned base's own ENV, were it left
    ("passwd_home", {"start_agent_env_on_volume"}),
    ("no_volume", {"start_agent_env_on_volume"}),
    ("listener", {"start_no_listener"}),  # ss reports one
    ("proc_listener", {"start_no_listener"}),  # no ss; the /proc/net read reports one
    ("proc_fail", {"start_no_listener"}),  # no ss, and the /proc/net read fails
    ("stop", {"start_stop"}),
    ("refuse_exit", {"start_without_community"}),  # its refusal line, but not 78
    ("refuse_line", {"start_without_community"}),  # 78, but no refusal line
    ("hold", {"start_hold", "start_running", "start_community_file", "start_policy_file", "start_pidfile",
              "start_home", "start_agent_env_on_volume", "start_no_listener", "start_stop"}),
    ("start_run", set(START_CHECKS)),  # THE START's docker run itself fails: no container, every start check FAILED
]
#: The checks the script cannot fail alone, and why: a supervisor that is not running takes every check after it
#: that execs into the container with it.
ONLY_WITH_OTHERS = {"start_running"}


def test_every_check_has_a_fault_that_fails_it_and_only_it():
    """A new check without a fault (or a fault that no longer breaks what it names) fails here."""
    assert len({fault for fault, _ in FAULTS}) == len(FAULTS)
    for _, failing in FAULTS:
        assert failing and failing <= set(CHECKS), failing
    alone = {next(iter(failing)) for _, failing in FAULTS if len(failing) == 1}
    assert alone == set(CHECKS) - ONLY_WITH_OTHERS
    assert all(any(name in failing for _, failing in FAULTS) for name in ONLY_WITH_OTHERS)


@pytest.mark.parametrize("fault, failing", FAULTS)
def test_a_fault_fails_its_check_and_only_it_and_every_container_is_still_removed(fake, fault, failing):
    code, out, err = fake.run(fault)
    assert code == 1, out + err
    lines = fake.lines(out)
    assert {name for name, word in lines.items() if word == "FAILED"} - {"result"} == failing, out
    assert {name for name, word in lines.items() if word == "ok"} == set(CHECKS) - failing - {"result"}
    assert f"image_check result=FAILED {len(failing)} failed" in out
    assert_all_removed_and_nothing_else_touched(fake)


def test_the_start_mounts_an_empty_home_volume_and_the_trap_removes_it_with_the_container(fake):
    code, out, err = fake.run()
    assert code == 0, out + err
    starts = [c for c in fake.calls() if c[:2] == ["run", "-d"] and any("AV_COMMUNITY" in a for a in c)]
    assert len(starts) == 1 and starts[0].count("--mount") == 1
    assert starts[0][starts[0].index("--mount") + 1] == EMPTY_HOME
    boxes = [json.loads(p.read_text()) for p in fake.state.glob("box-*.json")]
    mounted = [b for b in boxes if b["mounts"]]
    assert len(mounted) == 1 and mounted[0]["mounts"] == [EMPTY_HOME] and mounted[0]["removed"] is True
    # Removed only by `docker rm -f -v <id>` (the fake answers no other remove), so its anonymous volume goes with it.
    removes = [c for c in fake.calls() if c[0] == "rm"]
    assert removes and all(c[:3] == ["rm", "-f", "-v"] and len(c) == 4 for c in removes)


def test_the_home_line_is_the_supervisors():
    assert script_value("HOME_LINE") == "[supervisor] home /home/hermes: handed over"
    text = (BOX / "supervisor.py").read_text()
    assert 'print(f"[supervisor] {message}", file=sys.stderr, flush=True)' in text
    assert 'log(f"home {user.pw_dir}: {home_state}")' in text and 'return "made" if made else "handed over"' in text
    assert oct(supervisor.HOME_MODE | supervisor.HOME_SEARCH)[2:] == "710"
    assert "want 'hermes approvald 710'" in CHECK.read_text()


def test_every_check_prints_exactly_one_line_even_when_the_start_cannot_run(fake):
    """The header's promise: each check prints one line. When THE START's docker run fails, each of its checks
    prints its own FAILED line, start_agent_env_on_volume included."""
    assert script_value("START_CHECKS").split() == START_CHECKS
    for faults in ((), ("start_run",), ("hold",)):
        code, out, err = fake.run(*faults)
        named = re.findall(r"^image_check (\w+)=", out, re.M)
        assert sorted(named) == sorted(CHECKS + ["result"]), (faults, out)


def test_an_image_without_ss_reads_its_listeners_from_proc_and_no_check_is_ever_skipped(fake):
    code, out, err = fake.run("no_ss")
    assert code == 0, out + err
    assert "image_check start_no_listener=ok" in out and "skipped" not in out
    reads = [c for c in fake.calls() if c[0] == "exec" and "/proc/net" in c]
    assert len(reads) == 1 and reads[0][4:7] == ["/usr/bin/python3", "-I", "-c"] and reads[0][-1] == "/proc/net"
    assert not [c for c in fake.calls() if c[0] == "exec" and c[4] == "/usr/bin/ss"]
    assert_all_removed_and_nothing_else_touched(fake)
    assert "skipped" not in "\n".join(code_lines())  # no check has a skipped arm


def proc_net(tmp_path, tcp=(), tcp6=None, unix=()):
    """A stand-in /proc/net: each file its kernel header, then the given rows."""
    net = tmp_path / "net"
    net.mkdir(parents=True)
    head = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"
    (net / "tcp").write_text(head + "".join(r + "\n" for r in tcp))
    if tcp6 is not None:
        (net / "tcp6").write_text(head + "".join(r + "\n" for r in tcp6))
    (net / "unix").write_text("Num       RefCount Protocol Flags    Type St Inode Path\n" + "".join(r + "\n" for r in unix))
    return net


def listeners(net):
    proc = subprocess.run([sys.executable, "-I", "-c", LISTEN_PY, str(net)], capture_output=True, text=True, timeout=30)
    return proc.returncode, proc.stdout.splitlines()


TCP_LISTEN = "   0: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 1234 1 0 100 0 0 10 0"
TCP_ESTABLISHED = "   1: 0100007F:1F90 0100007F:D2A4 01 00000000:00000000 00:00000000 00000000     0        0 1235 1 0 20 4 30 10 -1"
TCP6_LISTEN = ("   0: 00000000000000000000000000000000:0050 00000000000000000000000000000000:0000 0A 00000000:00000000 "
               "00:00000000 00000000     0        0 1236 1 0 100 0 0 10 0")
UNIX_LISTEN = "0000000000000000: 00000002 00000000 00010000 0001 01 23456 /run/av-approvald/serve.sock"
UNIX_ABSTRACT_LISTEN = "0000000000000000: 00000002 00000000 00010000 0001 01 23458 @hidden"
UNIX_CONNECTED = "0000000000000000: 00000003 00000000 00000000 0001 03 23457 /run/x.sock"
UNIX_UNNAMED = "0000000000000000: 00000003 00000000 00000000 0001 03 23459"


def test_the_proc_listener_read_runs(tmp_path):
    """The script's /proc/net read, run here on stand-in files with the kernel's own row shapes."""
    assert listeners(proc_net(tmp_path / "a", tcp6=[])) == (0, [])
    assert listeners(proc_net(tmp_path / "b", tcp=[TCP_ESTABLISHED], unix=[UNIX_CONNECTED, UNIX_UNNAMED])) == (0, [])
    assert listeners(proc_net(tmp_path / "c", tcp=[TCP_LISTEN, TCP_ESTABLISHED])) == (0, ["tcp 00000000:1F90"])
    assert listeners(proc_net(tmp_path / "d", tcp6=[TCP6_LISTEN])) == (
        0, ["tcp6 00000000000000000000000000000000:0050"])
    assert listeners(proc_net(tmp_path / "e", unix=[UNIX_CONNECTED, UNIX_LISTEN, UNIX_ABSTRACT_LISTEN])) == (
        0, ["unix /run/av-approvald/serve.sock", "unix @hidden"])
    # No tcp6 (a kernel without IPv6) is no listener; a missing tcp or unix fails the read, never passes it.
    assert listeners(proc_net(tmp_path / "f"))[0] == 0
    gone = proc_net(tmp_path / "g")
    (gone / "unix").unlink()
    assert listeners(gone)[0] != 0
    gone = proc_net(tmp_path / "h")
    (gone / "tcp").unlink()
    assert listeners(gone)[0] != 0


@pytest.mark.parametrize("args", [(), ("av-box:ci",), ("av-box:ci", "main"), ("av-box:ci", COMMIT[:39]),
                                  ("av-box:ci", COMMIT.upper()), ("av-box:ci", COMMIT, "x"),
                                  # an image name docker would read as an option, or none
                                  ("--help", COMMIT), ("-q", COMMIT), ("--format={{.Id}}", COMMIT), ("", COMMIT)])
def test_a_bad_call_exits_2_and_starts_nothing(fake, args):
    code, _, err = fake.run(args=args)
    assert code == 2 and "usage:" in err
    assert not fake.created()
    assert fake.calls() == []  # refused before docker is asked anything


def test_a_stop_signal_mid_run_still_removes_every_container(fake):
    """SIGTERM while the supervisor's log is being read (the fake makes each read take 2 s): the script exits 143
    once that read returns, and its trap removes every container it started by id, the running one included."""
    run_env = dict(fake.env, FAKE_DOCKER_FAULTS="slow")
    proc = subprocess.Popen(["bash", str(CHECK), "av-box:ci", COMMIT], env=run_env, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, text=True)
    deadline = time.monotonic() + 60
    while not any(c[0] == "logs" for c in fake.calls()):
        assert time.monotonic() < deadline and proc.poll() is None
        time.sleep(0.05)
    proc.send_signal(signal.SIGTERM)
    out, _ = proc.communicate(timeout=60)
    assert proc.returncode == 143, out
    running = [json.loads(p.read_text()) for p in fake.state.glob("box-*.json")]
    assert any(box["env"].get("AV_COMMUNITY_AUDIENCE_ID") for box in running)
    assert_all_removed_and_nothing_else_touched(fake)
