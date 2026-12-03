"""The image's ENTRYPOINT names its interpreter by absolute path and runs it isolated (-I).

Push security review on main d8c57c4b, item 2: a bare `python3` is looked up on the image's PATH, which lists a
folder the agent can write (/opt/data/.local/bin on the pinned base). There it resolves to a root-owned interpreter
ahead of that folder today; an absolute path keeps it so whatever the PATH becomes, and -I keeps the supervisor from
importing anything from its own folder, PYTHONPATH or the user's site-packages, or reading any PYTHON* variable.
"""
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

BOX = Path(__file__).resolve().parents[1]
DOCKERFILE = BOX / "Dockerfile"


def instructions(text):
    """The Dockerfile's instructions as (KEYWORD, arguments), continuation lines joined and comments dropped."""
    out, current = [], ""
    for line in text.splitlines():
        if not current and (not line.strip() or line.lstrip().startswith("#")):
            continue
        current += line.rstrip()
        if current.endswith("\\"):
            current = current[:-1] + " "
            continue
        keyword, _, args = current.strip().partition(" ")
        out.append((keyword.upper(), args.strip()))
        current = ""
    return out


def entrypoint():
    """The ENTRYPOINT Docker uses (the last one), in exec form."""
    found = [args for keyword, args in instructions(DOCKERFILE.read_text()) if keyword == "ENTRYPOINT"]
    assert found, "no ENTRYPOINT"
    argv = json.loads(found[-1])  # the shell form is not JSON: it fails here, and it would run under /bin/sh's PATH lookup
    assert isinstance(argv, list) and all(isinstance(word, str) for word in argv)
    return argv


def test_the_entrypoint_names_an_absolute_interpreter_run_isolated():
    argv = entrypoint()
    interpreter, *rest = argv
    assert os.path.isabs(interpreter) and os.path.normpath(interpreter) == interpreter, argv
    assert Path(interpreter).name.startswith("python"), argv
    script = rest.index("/opt/av-box/supervisor.py")
    options = rest[:script]
    assert "-I" in options, argv
    assert all(option.startswith("-") for option in options), argv


def test_the_build_checks_the_interpreter_it_names():
    """The build fails unless the ENTRYPOINT's interpreter is on the base, root's, and runs with -I."""
    interpreter = entrypoint()[0]
    runs = [args for keyword, args in instructions(DOCKERFILE.read_text()) if keyword == "RUN"]
    assert any(interpreter in args and "-I" in args for args in runs), interpreter


def test_the_supervisor_runs_isolated_and_imports_nothing_from_its_folder_or_pythonpath(tmp_path):
    """Under -I a module planted beside the supervisor or on PYTHONPATH is never imported; without it, it is."""
    box = tmp_path / "box"
    box.mkdir()
    shutil.copy(BOX / "supervisor.py", box / "supervisor.py")
    shutil.copy(BOX / "hermes-env.names", box / "hermes-env.names")
    extra = tmp_path / "extra"
    extra.mkdir()
    marker = tmp_path / "imported"
    plant = f"import pathlib\npathlib.Path({str(marker)!r}).write_text(__name__)\nraise ImportError('planted')\n"
    (box / "json.py").write_text(plant)  # beside the script: sys.path[0] without -I
    (extra / "subprocess.py").write_text(plant)  # on PYTHONPATH
    # Neither community name set: the supervisor refuses (78) before it writes anything or starts a command.
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "PYTHONPATH": str(extra), "AV_BOX_USER": ""}

    def run(*flags):
        marker.unlink(missing_ok=True)
        proc = subprocess.run([sys.executable, *flags, str(box / "supervisor.py")], env=env, cwd=tmp_path,
                              capture_output=True, text=True, timeout=30)
        return proc.returncode, marker.exists(), proc.stderr

    code, imported, err = run()
    assert imported and code != 78, err  # the control: the planted modules are reachable without -I
    code, imported, err = run("-I")
    assert not imported and code == 78, err
    assert "AV_COMMUNITY" in err
