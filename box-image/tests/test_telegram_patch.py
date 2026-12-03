"""The image build applies the Telegram conflict patch to the base's Hermes, as root, and fails closed.

docs/sleep-mode.md, "The Telegram conflict patch": /opt/hermes is root's and read-only for hermes in the base, so the
overlay install (run as hermes) cannot write the adapter; the Dockerfile does, before anything drops to hermes, with
patch_telegram_conflict.py (the Python port of install/hermes_runtime_patches.ts; install/tests/
telegram_conflict_patch.test.ts holds the two byte-equal). The patch is upstream's fix carried early (NousResearch/
hermes-agent PR #150983, first in v0.23.1). The build passes on `applied`, or `upstream-fixed` (a base Hermes that has
the fix), and fails on every other word. The Dockerfile reading uses test_entrypoint.py's instruction parser.
"""
import importlib.util
import os
import shutil
import stat
import subprocess
import sys
from pathlib import Path

import pytest

BOX = Path(__file__).resolve().parents[1]
DOCKERFILE = BOX / "Dockerfile"
SCRIPT = BOX / "patch_telegram_conflict.py"
FIXTURES = BOX.parent / "install" / "tests" / "fixtures"
FIXTURE = FIXTURES / "hermes_telegram_adapter.v2026.9.24.py.fixture"
FIXED_FIXTURE = FIXTURES / "hermes_telegram_adapter.v0.23.1.py.fixture"
OV650_FIXTURE = FIXTURES / "hermes_telegram_adapter.v2026.9.24.ov650-patched.py.fixture"
IN_IMAGE = "/opt/av-box/patch_telegram_conflict.py"
CALL = f"/usr/bin/python3 -I {IN_IMAGE}"

_spec = importlib.util.spec_from_file_location("box_entrypoint_tests", Path(__file__).with_name("test_entrypoint.py"))
_entry = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_entry)


def steps():
    return _entry.instructions(DOCKERFILE.read_text())


def patch_run_index(found):
    runs = [i for i, (keyword, args) in enumerate(found) if keyword == "RUN" and IN_IMAGE in args]
    assert len(runs) == 1, runs
    return runs[0]


def test_the_build_copies_the_patch_script_root_owned_before_running_it():
    found = steps()
    run = patch_run_index(found)
    copies = [i for i, (keyword, args) in enumerate(found)
              if keyword == "COPY" and args.split()[-1] == IN_IMAGE
              and "box-image/patch_telegram_conflict.py" in args.split()]  # the build context is the repo root
    assert len(copies) == 1 and copies[0] < run, copies
    assert "--chown=root:root" in found[copies[0]][1]


def test_the_patch_runs_as_root_before_anything_drops_to_hermes():
    found = steps()
    run = patch_run_index(found)
    users = [(i, args.strip()) for i, (keyword, args) in enumerate(found) if keyword == "USER"]
    before = [user for i, user in users if i < run]
    assert before and before[-1] in ("root", "0", "root:root"), users
    assert all(user in ("root", "0", "root:root") for i, user in users if i < run), users
    entry = [i for i, (keyword, _) in enumerate(found) if keyword == "ENTRYPOINT"]
    assert entry and run < entry[-1]


def test_the_patch_step_fails_closed():
    """`set -eu`, the patch call is the RUN's last command (its exit status is the step's), nothing swallows it."""
    args = steps()[patch_run_index(steps())][1]
    assert args.startswith("set -eu;"), args
    assert args.rstrip().endswith(f'{CALL} "$adapter"'), args
    for swallow in ("|| true", "||true", "|| :", "||:", "set +e", "|| exit 0", "; true", "&& true"):
        assert swallow not in args, swallow
    # The adapter path comes from the base's own Python, in a command substitution `set -e` stops on.
    assert 'adapter="$(/opt/hermes/.venv/bin/python -I -c ' in args


def run_script(path):
    proc = subprocess.run([sys.executable, "-I", str(SCRIPT), str(path)], capture_output=True, text=True, timeout=60)
    return proc.returncode, proc.stdout.strip()


def adapter_copy(tmp_path, text=None):
    path = tmp_path / "telegram" / "adapter.py"
    path.parent.mkdir()
    if text is None:
        shutil.copyfile(FIXTURE, path)
    else:
        path.write_text(text, newline="")
    path.chmod(0o644)
    return path


def test_the_script_applies_once_keeps_the_mode_and_then_refuses_a_patched_file(tmp_path):
    path = adapter_copy(tmp_path)
    assert run_script(path) == (0, "telegram_conflict_patch=applied")
    patched = path.read_bytes()
    assert b'drop_pending_updates=str(os.environ.get("AV_SLEEP_MODE") or "")' in patched
    assert b"_av_conflict_drop_pending" not in patched
    assert stat.S_IMODE(path.stat().st_mode) == 0o644
    assert sorted(os.listdir(path.parent)) == ["adapter.py"]
    # A second build step on the same file (a pre-patched base) fails, and changes nothing.
    assert run_script(path) == (1, "telegram_conflict_patch=already-applied")
    assert path.read_bytes() == patched


@pytest.mark.parametrize("edit, word", [
    (lambda t: t.replace("drop_pending_updates=True, error_callback", "drop_pending_updates=drop, error_callback"),
     "anchor-missing"),
    (lambda t: t.replace("    async def _handle_polling_conflict(", "    async def _recover_polling_conflict("),
     "anchor-missing"),
    (lambda t: t.replace("drop_pending_updates=True, error_callback=self._polling_error_callback_ref)\n",
                         "drop_pending_updates=True, error_callback=self._polling_error_callback_ref)\n"
                         "                await self._start_polling_once(app, drop_pending_updates=True, "
                         "error_callback=self._polling_error_callback_ref)\n"),
     "anchor-twice"),
])
def test_the_script_fails_and_writes_nothing_when_the_anchors_moved(tmp_path, edit, word):
    text = edit(FIXTURE.read_text())
    path = adapter_copy(tmp_path, text)
    assert run_script(path) == (1, f"telegram_conflict_patch={word}")
    assert path.read_text() == text


def test_a_base_with_upstreams_fix_passes_the_build_unwritten(tmp_path):
    path = adapter_copy(tmp_path, FIXED_FIXTURE.read_text())
    assert run_script(path) == (0, "telegram_conflict_patch=upstream-fixed")
    assert path.read_bytes() == FIXED_FIXTURE.read_bytes()


def test_a_base_with_the_650_form_fails_the_build(tmp_path):
    """Rewritten to the current form on the file, but a fresh image is never pre-patched: exit 1."""
    path = adapter_copy(tmp_path, OV650_FIXTURE.read_text())
    assert run_script(path) == (1, "telegram_conflict_patch=rewritten")
    assert b"_av_conflict_drop_pending" not in path.read_bytes()


def test_the_script_fails_on_a_missing_adapter(tmp_path):
    assert run_script(tmp_path / "nowhere" / "adapter.py") == (1, "telegram_conflict_patch=adapter-not-found")
    assert run_script("") == (1, "telegram_conflict_patch=adapter-not-found")


@pytest.mark.skipif(os.geteuid() == 0, reason="root writes a 0555 folder")
def test_the_script_fails_when_it_cannot_write(tmp_path):
    path = adapter_copy(tmp_path)
    path.parent.chmod(0o555)
    try:
        assert run_script(path) == (1, "telegram_conflict_patch=write-failed")
        assert path.read_bytes() == FIXTURE.read_bytes()
        assert sorted(os.listdir(path.parent)) == ["adapter.py"]
    finally:
        path.parent.chmod(0o755)
