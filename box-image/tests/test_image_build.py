"""The B2 Dockerfile, read as text: its steps in order, its pins, its vendored files and the supervisor's paths.

No Docker here: each test reads box-image/Dockerfile with test_entrypoint.py's instruction parser, or the pins file,
the vendored files and the supervisor's constants. What only a built image can show is listed in README.md,
"What needs a built image to check".
"""
import hashlib
import importlib.util
import os
import re
import subprocess
import sys
from fnmatch import fnmatch
from pathlib import Path

import pytest

BOX = Path(__file__).resolve().parents[1]
REPO = BOX.parent
DOCKERFILE = BOX / "Dockerfile"
PINS = BOX / "pins.env"
DOCKERIGNORE = REPO / ".dockerignore"


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


_entry = _load("box_entrypoint_tests_b2", Path(__file__).with_name("test_entrypoint.py"))
check_pins = _load("box_check_pins", BOX / "check_pins.py")
hygiene = _load("box_image_hygiene", BOX / "image_hygiene.py")
supervisor = _load("box_supervisor_constants", BOX / "supervisor.py")


def steps():
    return _entry.instructions(DOCKERFILE.read_text())


def runs():
    """Each RUN's index and text, its continuation lines' runs of spaces collapsed to one."""
    return [(i, re.sub(r"\s+", " ", args)) for i, (keyword, args) in enumerate(steps()) if keyword == "RUN"]


def pins():
    word, detail, values = check_pins.check_text(PINS.read_text())
    assert word == "ok", detail
    return values


def the_run(marker):
    """The index and text of the one RUN holding `marker`."""
    found = [(i, args) for i, args in runs() if marker in args]
    assert len(found) == 1, (marker, [i for i, _ in found])
    return found[0]


# ---- the order of the steps -------------------------------------------------------------------------------------

#: Each step's RUN, by a marker only it holds, in the order the build must run them.
ORDER = [
    ("baseline", "image_hygiene.py baseline"),
    ("user and home", "usermod -d /home/hermes hermes"),
    ("runuser and bash", "for prog in /usr/sbin/runuser /bin/bash /bin/sh"),
    ("Telegram patch", "/opt/av-box/patch_telegram_conflict.py"),
    ("shell_hooks patch", "/opt/av-box/build/hermes-shell-hooks-fail-closed.py"),
    ("bytecode", "-m compileall"),
    ("build packages", "apt-get install"),
    ("bun", "bun-linux-x64.zip"),
    ("node", "https://nodejs.org/dist/"),
    ("approval-md", "npm pack"),
    ("approvald user", "useradd --system"),
    ("launcher", "/opt/av-box/build/approvald-launcher.sh"),
    ("capabilities", "check_approval_help.py"),
    ("overlay and OVERLAY_REF", "/opt/av-box/OVERLAY_REF"),
    ("hygiene", "image_hygiene.py check"),
]


def test_the_steps_run_in_the_plans_order():
    where = [the_run(marker)[0] for _, marker in ORDER]
    assert where == sorted(where), list(zip([name for name, _ in ORDER], where))


def test_hygiene_is_the_last_run_and_the_entrypoint_is_unchanged():
    found = steps()
    assert runs()[-1][0] == the_run("image_hygiene.py check")[0]
    tail = [keyword for keyword, _ in found[runs()[-1][0] + 1:]]
    assert tail == ["STOPSIGNAL", "ENTRYPOINT"], tail
    assert found[-2] == ("STOPSIGNAL", "SIGINT")
    assert _entry.entrypoint() == ["/usr/bin/python3", "-I", "/opt/av-box/supervisor.py"]


def test_nothing_drops_to_hermes_and_nothing_listens():
    found = steps()
    assert [args for keyword, args in found if keyword == "USER"] == ["root"]
    assert not [args for keyword, args in found if keyword == "EXPOSE"]


def test_every_step_fails_closed():
    """Each RUN starts `set -eu`; nothing swallows a failure but the lenient bytecode pass, which only notes one."""
    for i, args in runs():
        assert args.startswith("set -eu;"), (i, args[:60])
        for swallow in ("|| true", "||true", "|| :", "||:", "set +e", "|| exit 0", "; true", "&& true"):
            assert swallow not in args, (i, swallow)
        lenient = [m.start() for m in re.finditer(r"\|\| echo ", args)]
        if lenient:
            assert len(lenient) == 1 and "-m compileall -q -j 0 -x '/node_modules/'" in args, i


def test_the_shell_hooks_patch_is_judged_by_its_own_success_line():
    """The vendored script prints `shell_hooks_patch applied <root>/agent/shell_hooks.py sha256=...` and exits 1
    otherwise; the build captures that line and passes only on it, for the root it gave."""
    source = (BOX / "vendor" / "hermes-shell-hooks-fail-closed.py").read_text()
    assert 'target = os.path.join(root, "agent", "shell_hooks.py")' in source
    assert 'print(f"shell_hooks_patch applied {target} sha256={digest}' in source
    _, args = the_run("/opt/av-box/build/hermes-shell-hooks-fail-closed.py")
    assert 'out="$(/opt/hermes/.venv/bin/python -I "$patch" "$root")"' in args
    assert 'case "$out" in "shell_hooks_patch applied $root/agent/shell_hooks.py sha256="*) ;;' in args
    assert args.rstrip().endswith("echo shell_hooks_patch=applied")


def test_the_bytecode_step_is_strict_on_hermes_own_packages_and_both_patched_files():
    _, args = the_run("-m compileall")
    strict = '$py -I -m compileall -q -j 0 "$root/agent" "$root/gateway" "$root/hermes_cli" "$root/agent/shell_hooks.py" "$adapter"'
    assert strict + " || { echo hermes_bytecode=compile-failed; exit 1; }" in args


def test_bun_and_node_are_x86_64_only_and_checked_before_use():
    for marker, word in (("bun-linux-x64.zip", "bun_install"), ("https://nodejs.org/dist/", "node_install")):
        _, args = the_run(marker)
        assert f'[ "$(uname -m)" = x86_64 ] || {{ echo "{word}=arch-unsupported' in args
        assert args.index("uname -m") < args.index("curl ")
        assert args.index("sha256sum") < args.index("install -o root" if word == "bun_install" else "tar -xJf")
    _, args = the_run("bun-linux-x64.zip")
    assert "zipfile" in args and "unzip " not in args
    assert "install -o root -g root -m 0755 \"$d/bun\" /opt/av-box/bin/bun" in args


def test_approval_md_is_checked_against_the_written_integrity_before_install():
    _, args = the_run("npm pack")
    assert args.index('= "$APPROVAL_MD_INTEGRITY" ]') < args.index("/opt/node/bin/npm install -g --prefix /opt/node")
    assert "npm_config_build_from_source=true" in args and "npm_config_userconfig=/dev/null" in args
    assert args.index("npm install -g") < args.index('[ "$v" = "$APPROVAL_MD_VERSION" ]')


# ---- the image's Node never replaces the base's; approval runs on it by absolute path ---------------------------

def test_the_node_step_links_only_a_name_the_base_does_not_have():
    _, args = the_run("https://nodejs.org/dist/")
    guard = ('for b in node npm npx; do if [ -e "/usr/local/bin/$b" ] || [ -L "/usr/local/bin/$b" ]; then '
             'echo "node_install: the base\'s /usr/local/bin/$b is kept" >&2; ')
    link = 'else ln -s "/opt/node/bin/$b" "/usr/local/bin/$b"; fi; done;'
    assert guard in args and link in args
    kept = args[args.index(guard) + len(guard):args.index(link)]
    # A kept name is judged before it is kept: the entry and its resolved target root's, the target a regular file
    # with no group or other write and no setid bit, every folder on the way root's and not writable; else a word.
    for check in ('real="$(readlink -f "/usr/local/bin/$b")" && [ -f "$real" ]',
                  '[ "$(stat -c %u "/usr/local/bin/$b")" = 0 ] && [ "$(stat -c %u "$real")" = 0 ]',
                  '[ -z "$(find "$real" -maxdepth 0 -perm /6022)" ]',
                  'path="$(dirname "$real")"; while :; do [ "$(stat -c %u "$path")" = 0 ] && '
                  '[ -z "$(find "$path" -maxdepth 0 -perm /022)" ]',
                  '[ "$path" = / ] && break; path="$(dirname "$path")"; done;'):
        assert check in kept, check
    assert kept.count('|| { echo "node_install=base-node-unsafe $b"; exit 1; }') == 2
    assert args.count("ln -s") == 1 and args.endswith("echo node_install=installed")
    assert '[ ! -e /opt/node ] && [ ! -L /opt/node ] || { echo node_install=opt-node-exists; exit 1; }' in args
    assert 'got="$(/opt/node/bin/node --version)"' in args
    text = DOCKERFILE.read_text()
    for never in ("ln -sf", "ln -fs", "rm -rf /opt/node;", "is replaced\" >&2", "/usr/local/bin/node --version"):
        assert never not in text, never


def test_approval_md_is_installed_under_the_images_node_with_its_npm():
    _, args = the_run("npm pack")
    assert '--prefix /opt/node "$f"' in args and "--prefix /usr/local" not in args
    path = args.index('export PATH="/opt/node/bin:$PATH";')
    assert path < args.index("npm pack") and path < args.index("npm install")
    for prefix, _ in re.findall(r"(\S*)npm (pack|install)", args):
        assert prefix == "/opt/node/bin/", prefix
    assert "/opt/node/bin/node -e " in args
    assert "/usr/local/lib" not in DOCKERFILE.read_text()


def test_approval_runs_through_the_wrapper_on_the_images_node():
    _, args = the_run("npm pack")
    write = ("/usr/bin/python3 -I /opt/av-box/build/write_approval_wrapper.py /opt/node/lib/node_modules/approval-md "
             "/opt/node/bin/node /usr/local/bin/approval >&2;")
    assert args.index("npm install -g") < args.index(write) < args.index('v="$(/usr/local/bin/approval --version)"')
    assert "-type f -user root -group root -perm 0755" in args
    assert "find -L /opt/node /usr/local/bin/approval " in args
    capability, _ = the_run("check_approval_help.py")
    assert the_run("npm pack")[0] < capability
    text = DOCKERFILE.read_text()
    assert "env node" not in text and "/usr/bin/env" not in text
    # The approvald loop's PATH reaches the wrapper, and the wrapper names its Node by absolute path.
    assert "/usr/local/bin" in supervisor.APPROVALD_PATH.split(":")
    source = (BOX / "write_approval_wrapper.py").read_text()
    assert "f'#!/bin/sh\\nexec {node} {script} \"$@\"\\n'" in source


def test_the_approvald_user_is_uid_10001_not_hermes():
    _, args = the_run("useradd --system")
    assert f"-u {supervisor.APPROVALD_UID} {supervisor.APPROVALD_USER}" in args
    assert "--user-group" in args and "--no-create-home" in args and "--shell /usr/sbin/nologin" in args
    assert f'[ "$(id -u {supervisor.APPROVALD_USER})" = {supervisor.APPROVALD_UID} ]' in args
    assert f'[ "$(id -u hermes)" != {supervisor.APPROVALD_UID} ]' in args
    assert f"getent passwd {supervisor.APPROVALD_UID}" in args


def test_the_capability_check_runs_as_approvald_with_the_supervisors_path():
    _, args = the_run("check_approval_help.py")
    for sub in ("up", "serve"):
        assert (f"/usr/sbin/runuser -u {supervisor.APPROVALD_USER} -- env -i PATH={supervisor.APPROVALD_PATH} "
                f"LANG=C.UTF-8 HOME=/nonexistent /usr/local/bin/approval {sub} --help") in args


# ---- the supervisor's paths are the image's -----------------------------------------------------------------------

def test_the_supervisors_paths_are_the_ones_the_dockerfile_makes():
    _, launcher = the_run("/opt/av-box/build/approvald-launcher.sh")
    assert f'install -m 0755 -o root -g root "$src" {supervisor.APPROVALD_BIN}' in launcher
    assert supervisor.APPROVALD_BIN == "/opt/approvald/bin/approvald"
    _, overlay = the_run("/opt/av-box/OVERLAY_REF")
    assert f"printf '%s\\n' \"$OVERLAY_REF\" > {supervisor.OVERLAY_REF_FILE};" in overlay
    assert f"chmod 0644 {supervisor.OVERLAY_REF_FILE};" in overlay
    _, programs = the_run("for prog in /usr/sbin/runuser /bin/bash /bin/sh")
    assert supervisor.APPROVALD_SHELL in programs.split("for prog in ")[1].split(";")[0].split()
    copies = [args.split()[-1] for keyword, args in steps() if keyword == "COPY"]
    assert "/opt/av-box/supervisor.py" in copies and "/opt/av-box/hermes-env.names" in copies
    assert supervisor.COMMUNITY_FILE.parent == Path("/opt/av-box")


def test_bun_is_where_the_control_plane_runs_it():
    """Plan section 8: the control plane's install runs /opt/av-box/bin/bun from /opt/av-box/overlay."""
    _, bun = the_run("bun-linux-x64.zip")
    assert bun.count("/opt/av-box/bin/bun") >= 2
    _, overlay = the_run("/opt/av-box/OVERLAY_REF")
    assert '(cd "$o" && BUN_INSTALL_CACHE_DIR="$d" /opt/av-box/bin/bun install --frozen-lockfile' in overlay
    assert "o=/opt/av-box/overlay;" in overlay
    readme = (BOX / "README.md").read_text()
    assert "/opt/av-box/bin/bun" in readme and "/opt/av-box/overlay" in readme


def test_the_overlay_ref_is_required_and_written_from_the_argument():
    found = steps()
    arg = found.index(("ARG", "OVERLAY_REF"))
    copy = found.index(("COPY", "--chown=root:root . /opt/av-box/overlay"))
    index, args = the_run("/opt/av-box/OVERLAY_REF")
    assert arg < copy < index
    assert '--overlay-ref "$OVERLAY_REF"' in args
    assert args.index("check_pins.py") < args.index("printf '%s\\n' \"$OVERLAY_REF\"")


def test_the_hermes_image_is_required_by_digest():
    found = steps()
    assert found[0] == ("ARG", "HERMES_IMAGE") and found[1] == ("FROM", "${HERMES_IMAGE}")
    assert ("ARG", "HERMES_IMAGE") in found[2:5]
    _, args = the_run("image_hygiene.py baseline")
    assert '/opt/av-box/build/check_pins.py /opt/av-box/pins.env --image "$HERMES_IMAGE"' in args


# ---- the pins -----------------------------------------------------------------------------------------------------

def test_the_pins_file_passes_the_check_the_build_runs():
    assert check_pins.check_text(PINS.read_text())[0] == "ok"
    proc = subprocess.run([sys.executable, "-I", str(BOX / "check_pins.py"), str(PINS)],
                          capture_output=True, text=True, timeout=30)
    assert (proc.returncode, proc.stdout.strip()) == (0, "pins=ok"), proc.stderr
    assert set(pins()) == set(check_pins.SHAPES)


def test_every_pin_has_a_comment_above_it():
    lines = PINS.read_text().split("\n")
    for number, line in enumerate(lines):
        if check_pins.LINE.fullmatch(line):
            above = lines[number - 1]
            assert above.startswith("#") or check_pins.LINE.fullmatch(above), line


def test_the_build_checks_the_pins_before_every_step_that_sources_them():
    copy = steps().index(("COPY", "--chown=root:root --chmod=0644 box-image/pins.env /opt/av-box/pins.env"))
    assert copy < runs()[0][0]
    names = set(check_pins.SHAPES)
    using = 0
    for i, args in runs():
        used = {n for n in names if re.search(r"\$\{?" + n + r"\b", args)}
        if not used:
            continue
        using += 1
        assert ". /opt/av-box/pins.env;" in args, (i, used)
        check = args.index("/usr/bin/python3 -I /opt/av-box/build/check_pins.py /opt/av-box/pins.env")
        assert check < args.index(". /opt/av-box/pins.env;"), i
    assert using >= 5


def test_no_pin_value_is_written_in_the_dockerfile():
    text = DOCKERFILE.read_text()
    for name, value in pins().items():
        assert value not in text, name


@pytest.mark.parametrize("name, file", [
    ("APPROVALD_LAUNCHER_SHA256", "approvald-launcher.sh"),
    ("SHELL_HOOKS_PATCH_SHA256", "hermes-shell-hooks-fail-closed.py"),
])
def test_each_vendored_file_is_the_pinned_bytes_and_the_build_checks_it_first(name, file):
    data = (BOX / "vendor" / file).read_bytes()
    assert hashlib.sha256(data).hexdigest() == pins()[name]
    found = steps()
    copy = [i for i, (keyword, args) in enumerate(found)
            if keyword == "COPY" and args.split()[-2:] == [f"box-image/vendor/{file}", f"/opt/av-box/build/{file}"]]
    assert len(copy) == 1, copy
    index, args = the_run(f"/opt/av-box/build/{file}")
    assert copy[0] < index
    check = args.index(f'| cut -d\' \' -f1)" = "${name}" ]')
    use = args.index("install -m 0755") if "launcher" in file else args.index('-I "$patch" "$root"')
    assert check < use


def test_the_vendored_patch_refuses_a_hermes_without_its_anchor(tmp_path):
    """Its argv contract (one Hermes root) and its refusal, run here on a tree whose shell_hooks.py moved on."""
    (tmp_path / "agent").mkdir()
    target = tmp_path / "agent" / "shell_hooks.py"
    target.write_text("def run_once(spec, payload):\n    return {}\n")
    proc = subprocess.run([sys.executable, "-I", str(BOX / "vendor" / "hermes-shell-hooks-fail-closed.py"), str(tmp_path)],
                          capture_output=True, text=True, timeout=60)
    assert proc.returncode == 1 and "shell_hooks_patch applied" not in proc.stdout
    assert "anchor occurs 0 times" in proc.stderr
    assert target.read_text() == "def run_once(spec, payload):\n    return {}\n"


# ---- the build context ----------------------------------------------------------------------------------------------

def test_every_copy_source_is_in_the_repo_root_context():
    for keyword, args in steps():
        if keyword != "COPY":
            continue
        sources = [word for word in args.split()[:-1] if not word.startswith("--")]
        for source in sources:
            assert (REPO / source).exists(), source


def ignore_patterns():
    return [line.strip() for line in DOCKERIGNORE.read_text().splitlines()
            if line.strip() and not line.startswith("#")]


def ignored(relative):
    """Docker's rule, as far as this file uses it: a pattern matches the path or one of the folders above it;
    `**/` matches at any depth."""
    parts = relative.split("/")
    prefixes = ["/".join(parts[:i + 1]) for i in range(len(parts))]
    for pattern in ignore_patterns():
        if pattern.startswith("**/"):
            tail = pattern[3:]
            if any(fnmatch(part, tail) for part in parts) or any(fnmatch(p, tail) for p in prefixes):
                return True
        elif any(fnmatch(p, pattern) for p in prefixes):
            return True
    return False


def test_the_dockerignore_keeps_out_git_and_packages_and_keeps_what_the_install_reads():
    for out in (".git", ".github", "node_modules", "skills/x/node_modules/y", "box-image/tests/__pycache__/a.pyc",
                ".pytest_cache", "private", "plugins/a/.env"):
        assert ignored(out), out
    for kept in ("package.json", "bun.lock", "install/install.ts", "install/paths.ts", "workspace/SOUL.md",
                 "skills/approval/scripts/hermes-hook-shim.sh", "plugins/av-events/quiesce.py", "mini-apps/catalog.json",
                 "box-image/supervisor.py", "box-image/pins.env", "LICENSE"):
        assert not ignored(kept), kept


def context_files():
    for current, dirs, files in os.walk(REPO):
        rel = os.path.relpath(current, REPO)
        rel = "" if rel == "." else rel + "/"
        dirs[:] = [d for d in dirs if not ignored(rel + d)]
        for name in files:
            if not ignored(rel + name):
                yield rel + name


def test_nothing_in_the_build_context_is_token_shaped():
    """The overlay tree lands under /opt/av-box, which the hygiene step sweeps: a fixture with a token-shaped
    string anywhere in the context would fail the build there. This finds it here first."""
    found = []
    for rel in context_files():
        if hygiene.token_name(os.path.basename(rel)) or os.path.basename(rel) in hygiene.STORE_NAMES_FILE:
            found.append(rel)
            continue
        with open(REPO / rel, "rb") as handle:
            data = handle.read(hygiene.SCAN_BYTES)
        if any(p.search(data) for p in hygiene.TOKEN_CONTENT):
            found.append(rel)
        if any(part in hygiene.STORE_NAMES_DIR for part in rel.split("/")[:-1]):
            found.append(rel)
    assert not found, found


def test_the_readme_gives_the_repo_root_build_line():
    readme = (BOX / "README.md").read_text()
    assert "docker build -f box-image/Dockerfile" in readme
    assert "--build-arg OVERLAY_REF=" in readme
    header = DOCKERFILE.read_text().split("ARG HERMES_IMAGE")[0]
    assert "docker build -f box-image/Dockerfile" in header and "--build-arg OVERLAY_REF=" in header
    assert re.search(r"OVERLAY_REF=<[^>]*> \.\n", header)


def test_the_last_step_reads_the_baseline_the_first_step_wrote():
    _, first = the_run("image_hygiene.py baseline")
    _, last = the_run("image_hygiene.py check")
    assert first.rstrip().endswith("image_hygiene.py baseline /opt/av-box/build/baseline.json")
    assert 'image_hygiene.py check /opt/av-box/build/baseline.json "$root/agent/shell_hooks.py" "$adapter"' in last
