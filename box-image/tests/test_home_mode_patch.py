"""The image build keeps the Hermes home's folder mode across a credential save (box-image/patch_home_mode.py).

HERMES_HOME_MODE=0701 lets approvald look up a path in .hermes and list nothing; Hermes's secure_parent_dir, which every
save of auth.json goes through, set 0700 whatever it says. The source below is that function at v2026.9.24, verbatim,
between stand-ins for what it reads; the real file is patched and run in the image (agent_home_check.py).
"""
import importlib.util
import os
import stat
import subprocess
import sys
from pathlib import Path

import pytest

BOX = Path(__file__).resolve().parents[1]
SCRIPT = BOX / "patch_home_mode.py"
IN_IMAGE = "/opt/av-box/build/patch_home_mode.py"

for _name, _file in (("box_entrypoint_tests_hm", Path(__file__).with_name("test_entrypoint.py")),
                     ("patch_home_mode", SCRIPT), ("av_supervisor_hm", BOX / "supervisor.py")):
    _spec = importlib.util.spec_from_file_location(_name, _file)
    _module = importlib.util.module_from_spec(_spec)
    _spec.loader.exec_module(_module)
    globals()[_name] = _module
entry, patch, supervisor = globals()["box_entrypoint_tests_hm"], globals()["patch_home_mode"], globals()["av_supervisor_hm"]

SOURCE = '''import contextlib
import os
from pathlib import Path

_INSTALL_ROOT = Path("/opt/hermes")


def get_hermes_home() -> Path:
    return Path(os.environ["HERMES_HOME"])


def secure_parent_dir(path: Path) -> None:
    """Chmod ``0o700`` on *path*'s parent, refusing ``/`` and top-level dirs (misresolved HERMES_HOME)."""
    parent = path.parent.resolve()
    if parent == Path("/") or len(parent.parts) < 3:
        return
    # Refuse the install tree: chmod 0700 breaks hermes-user traversal in Docker (UID 10000).
    # A credential file here means HERMES_HOME misresolved; surface it (caused production lockouts).
    # See #25821, #93050.
    if parent == _INSTALL_ROOT or _INSTALL_ROOT in parent.parents:
        import logging

        logging.getLogger(__name__).warning(
            "Not restricting permissions on %s: it is inside the "
            "hermes-agent install directory (%s). Credential files are "
            "normally stored under the hermes home directory instead.", parent, _INSTALL_ROOT,
        )
        return
    with contextlib.suppress(OSError):
        os.chmod(parent, 0o700)


def _norm_home_path(path: str | None) -> str:
    return path or ""
'''


def run_script(path):
    done = subprocess.run([sys.executable, "-I", str(SCRIPT), str(path)], capture_output=True, text=True, timeout=60)
    return done.returncode, done.stdout.strip()


def mode_after_save(source, tmp_path, monkeypatch, setting, folder=None, start=0o755):
    """The folder's mode after secure_parent_dir ran for a file in it."""
    home = tmp_path / "home" / ".hermes"
    where = home if folder is None else home / folder
    where.mkdir(parents=True, exist_ok=True)
    os.chmod(where, start)
    monkeypatch.setenv("HERMES_HOME", str(home))
    monkeypatch.delenv("HERMES_HOME_MODE", raising=False)
    if setting is not None:
        monkeypatch.setenv("HERMES_HOME_MODE", setting)
    module = {"__name__": "hermes_constants"}
    exec(compile(source, "hermes_constants.py", "exec"), module)
    module["secure_parent_dir"](where / "auth.json")
    return stat.S_IMODE(os.lstat(where).st_mode)


def test_upstream_closes_the_home_whatever_the_setting_says(tmp_path, monkeypatch):
    """The fault the patch is for: gone from a later Hermes, the patch can go too."""
    assert mode_after_save(SOURCE, tmp_path, monkeypatch, "0701") == 0o700


@pytest.mark.parametrize("setting, folder, want", [
    (supervisor.GATEWAY_CONSTANTS["HERMES_HOME_MODE"], None, 0o701),
    (" 0701 ", None, 0o701),
    (None, None, 0o700),  # no setting: as upstream
    ("", None, 0o700),
    ("rwx", None, 0o700),  # not a number: as upstream
    ("0701", "mcp-tokens", 0o700),  # any folder but the home: as upstream
    ("0701", "profiles/x", 0o700),
])
def test_the_patched_save_keeps_the_homes_mode_and_only_the_homes(tmp_path, monkeypatch, setting, folder, want):
    source, word = patch.patch_source(SOURCE)
    assert word == "applied"
    assert mode_after_save(source, tmp_path, monkeypatch, setting, folder) == want


def test_a_profiles_own_home_named_as_the_home_keeps_the_setting_too(tmp_path, monkeypatch):
    """A link to the home is the home: both sides are resolved."""
    source, _word = patch.patch_source(SOURCE)
    real = tmp_path / "real"
    real.mkdir()
    (tmp_path / "home").mkdir()
    (tmp_path / "home" / ".hermes").symlink_to(real)
    monkeypatch.setenv("HERMES_HOME", str(tmp_path / "home" / ".hermes"))
    monkeypatch.setenv("HERMES_HOME_MODE", "0701")
    module = {"__name__": "hermes_constants"}
    exec(compile(source, "hermes_constants.py", "exec"), module)
    module["secure_parent_dir"](tmp_path / "home" / ".hermes" / "auth.json")
    assert stat.S_IMODE(os.lstat(real).st_mode) == 0o701


def test_the_script_patches_a_file_once_and_keeps_its_mode(tmp_path):
    target = tmp_path / "hermes_constants.py"
    target.write_text(SOURCE)
    os.chmod(target, 0o644)
    assert run_script(target) == (0, "home_mode_patch=applied")
    assert target.read_text() == patch.patch_source(SOURCE)[0]
    assert target.read_text().count(patch.PATCH_MARKER) == 1
    assert stat.S_IMODE(os.lstat(target).st_mode) == 0o644
    assert os.listdir(tmp_path) == ["hermes_constants.py"]
    assert run_script(target) == (1, "home_mode_patch=already-applied")


@pytest.mark.parametrize("source, word", [
    (SOURCE.replace("os.chmod(parent, 0o700)", "os.chmod(parent, 0o750)"), "anchor-missing"),
    (SOURCE.replace("def secure_parent_dir(", "def secure_parent("), "anchor-missing"),
    (SOURCE + SOURCE, "anchor-twice"),
    ("", "anchor-missing"),
    (SOURCE + "\nthis does not compile\n", "compile-failed"),
])
def test_a_hermes_whose_code_moved_fails_the_build_and_is_not_written(tmp_path, source, word):
    target = tmp_path / "hermes_constants.py"
    target.write_text(source)
    assert run_script(target) == (1, f"home_mode_patch={word}")
    assert target.read_text() == source and os.listdir(tmp_path) == ["hermes_constants.py"]


def test_a_missing_file_fails_the_build(tmp_path):
    assert run_script(tmp_path / "none.py") == (1, "home_mode_patch=not-found")


def test_the_build_runs_the_patch_as_root_after_the_setting_and_before_the_bytecode():
    steps = entry.instructions((BOX / "Dockerfile").read_text())
    runs = [i for i, (keyword, args) in enumerate(steps) if keyword == "RUN" and IN_IMAGE in args]
    copies = [i for i, (keyword, args) in enumerate(steps) if keyword == "COPY" and args.split()[-1] == IN_IMAGE]
    assert len(runs) == len(copies) == 1 and copies[0] < runs[0]
    assert "--chown=root:root" in steps[copies[0]][1] and "--chmod=0644" in steps[copies[0]][1]
    args = steps[runs[0]][1]
    assert args.startswith("set -eu;") and args.rstrip().endswith(f'/usr/bin/python3 -I {IN_IMAGE} "$root/hermes_constants.py"')
    assert "||" not in args and "set +e" not in args
    compiled = [i for i, (keyword, a) in enumerate(steps) if keyword == "RUN" and "compileall" in a]
    assert len(compiled) == 1 and runs[0] < compiled[0] and '"$root/hermes_constants.py"' in steps[compiled[0]][1]
    assert {args.strip() for keyword, args in steps[:runs[0]] if keyword == "USER"} == {"root"}
