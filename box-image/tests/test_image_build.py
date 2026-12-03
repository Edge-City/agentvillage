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
    # Anything else the script printed, with exit 0, fails the build: the other arm of the case.
    assert '*) echo shell_hooks_patch=not-applied; exit 1;; esac' in args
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


def test_the_native_module_builds_against_the_checked_nodes_own_headers():
    """node-gyp takes Node's headers from /opt/node, the tarball whose sha256 the build checked, and downloads
    none: nodedir is set before npm runs, the headers must be there, and no devdir (a download folder) is named."""
    _, args = the_run("npm install -g --prefix /opt/node")
    assert "npm_config_nodedir=/opt/node" in args and "npm_config_devdir" not in args
    assert "[ -f /opt/node/include/node/node.h ] || { echo approval_md_install=no-headers; exit 1; }" in args
    assert args.index("npm_config_nodedir=/opt/node") < args.index("/opt/node/bin/npm pack")
    assert args.index("npm_config_nodedir=/opt/node") < args.index("/opt/node/bin/npm install -g")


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


#: THE BUILD CONTEXT'S ALLOWLIST. The top-level names .dockerignore lets back in after its first line, `*`. A new
#: top-level name gets into the image by one reviewed line in .dockerignore and one here.
CONTEXT_TOP_LEVEL = {"install", "skills", "plugins", "workspace", "package.json", "bun.lock", "LICENSE", "box-image"}
#: Every other top-level name in the repo, and names that must never be let in: nothing in the image reads them.
EXCLUDED_TOP_LEVEL = {".git", ".github", ".gitignore", ".dockerignore", ".env", ".local", ".pytest_cache", "private",
                      "controlplane", "landing", "node_modules", "docs", "mini-apps", "release", "scripts", "tests",
                      "README.md", "pytest.ini"}


def ignore_lines():
    return [line.strip() for line in DOCKERIGNORE.read_text().splitlines()
            if line.strip() and not line.strip().startswith("#")]


def _regex(pattern):
    """A .dockerignore pattern as Docker reads it: `**/` any folders (none included), `**` anything, `*` and `?` within
    one name, `[...]` a class; matched against the whole path."""
    out, i = "", 0
    while i < len(pattern):
        if pattern.startswith("**/", i):
            out, i = out + "(?:.*/)?", i + 3
        elif pattern.startswith("**", i):
            out, i = out + ".*", i + 2
        elif pattern[i] == "*":
            out, i = out + "[^/]*", i + 1
        elif pattern[i] == "?":
            out, i = out + "[^/]", i + 1
        elif pattern[i] == "[":
            end = pattern.index("]", i)
            out, i = out + pattern[i:end + 1], end + 1
        else:
            out, i = out + re.escape(pattern[i]), i + 1
    return re.compile(out)


def ignored(relative):
    """Docker's rule (moby patternmatcher, MatchesUsingParentResults): a line matches a path when it matches the path or
    any folder above it; the last line that matches decides, `!` letting the path back in."""
    parts = relative.strip("/").split("/")
    prefixes = ["/".join(parts[:i + 1]) for i in range(len(parts))]
    result = False
    for line in ignore_lines():
        negate = line.startswith("!")
        regex = _regex(line[1:] if negate else line)
        if any(regex.fullmatch(p) for p in prefixes):
            result = not negate
    return result


def test_the_context_is_an_allowlist():
    lines = ignore_lines()
    assert lines[0] == "*"
    let_in = [line[1:] for line in lines[1:] if line.startswith("!")]
    for line in lines[1:]:
        if line.startswith("!"):
            continue
        # An exclusion after the re-includes, inside them: at any depth, or under a folder let back in.
        assert line.startswith("**/") or line.split("/")[0] in {p.split("/")[0] for p in let_in}, line
    assert lines.index(next(l for l in lines if not l.startswith("!") and l != "*")) > max(
        i for i, l in enumerate(lines) if l.startswith("!"))
    assert {p.split("/")[0] for p in let_in} == CONTEXT_TOP_LEVEL
    assert not CONTEXT_TOP_LEVEL & EXCLUDED_TOP_LEVEL


def top_level_names():
    """The repo's tracked top-level names (a copy without .git: what is on disk)."""
    if (REPO / ".git").exists():
        out = subprocess.run(["git", "ls-files"], cwd=REPO, capture_output=True, text=True, timeout=60, check=True)
        return {line.split("/")[0] for line in out.stdout.splitlines() if line}
    return set(os.listdir(REPO))


def test_every_top_level_name_is_classified_and_only_the_allowlist_gets_in():
    names = top_level_names()
    unclassified = names - CONTEXT_TOP_LEVEL - EXCLUDED_TOP_LEVEL
    assert not unclassified, f"classify each new top-level name: let in (.dockerignore and CONTEXT_TOP_LEVEL) or not"
    # A new untracked file or folder at the root (simulated, never made in the repo) is kept out with the rest.
    listing = names | {"secrets.txt", "notes", "credentials.json", ".env.local", "id_ed25519"}
    let_in = [line[1:] for line in ignore_lines() if line.startswith("!")]
    # A name gets in whole (`!skills`) or by files named under it (`!box-image/pins.env`).
    admitted = {name for name in listing
                if not ignored(name) or any(p.startswith(name + "/") and not ignored(p) for p in let_in)}
    assert admitted == CONTEXT_TOP_LEVEL & names
    for name in EXCLUDED_TOP_LEVEL | {"secrets.txt", "notes", "credentials.json", ".env.local", "id_ed25519"}:
        assert ignored(name) and ignored(f"{name}/inner/file"), name


def test_what_the_build_reads_by_name_is_let_in():
    sources = [word for keyword, args in steps() if keyword == "COPY"
               for word in args.split()[:-1] if not word.startswith("--") and word != "."]
    assert len(sources) >= 10
    _, overlay = the_run("/opt/av-box/OVERLAY_REF")
    needs = overlay.split("for need in ")[1].split(";")[0].split()
    assert needs == ["package.json", "bun.lock", "install/install.ts", "workspace", "skills", "plugins"]
    for path in sources + needs + ["install/paths.ts", "install/nap-state-paths.json", "workspace/SOUL.md",
                                   "skills/approval/scripts/hermes-hook-shim.sh", "plugins/av-events/quiesce.py",
                                   "skills/index-network/scripts/memory_signal_gate.py", "LICENSE"]:
        assert not ignored(path), path


def test_what_must_never_go_in_stays_out_inside_the_folders_let_in():
    for path in ("skills/x/node_modules/y/index.js", "node_modules/yaml/index.js", "plugins/a/__pycache__/b.pyc",
                 "plugins/a/b.pyc", "install/.pytest_cache/v", "skills/edgeos/.env.example", "plugins/a/.env",
                 "workspace/.env.local", "skills/a/x.session", "skills/a/x.session-journal",
                 "box-image/tests/test_image_build.py", "box-image/README.md", "box-image/Dockerfile",
                 "box-image/vendor/other.sh", "docs/sleep-mode.md", "mini-apps/catalog.json", "release/RC-MANIFEST.md",
                 "scripts/tag-release.ts", "tests/vectors/ask-odin-contract.json", ".github/workflows/test.yml"):
        assert ignored(path), path


def context_files():
    """The files the allowlist admits, walked from the top-level names it lets in."""
    for top in sorted(CONTEXT_TOP_LEVEL):
        start = REPO / top
        if start.is_file():
            if not ignored(top):
                yield top
            continue
        for current, dirs, files in os.walk(start):
            rel = os.path.relpath(current, REPO) + "/"
            dirs[:] = [d for d in dirs if not (ignored(rel + d) and d in {"node_modules", "__pycache__", ".pytest_cache"})]
            for name in files:
                if not ignored(rel + name):
                    yield rel + name


def test_nothing_in_the_build_context_is_token_shaped():
    """The overlay tree lands under /opt/av-box, which the hygiene step sweeps: a fixture with a token-shaped
    string anywhere in what the allowlist admits would fail the build there. This finds it here first."""
    found, seen = [], 0
    for rel in context_files():
        seen += 1
        if hygiene.token_name(os.path.basename(rel)) or os.path.basename(rel) in hygiene.STORE_NAMES_FILE:
            found.append(rel)
            continue
        with open(REPO / rel, "rb") as handle:
            data = handle.read(hygiene.SCAN_BYTES)
        if any(p.search(data) for p in hygiene.TOKEN_CONTENT):
            found.append(rel)
        if any(part in hygiene.STORE_NAMES_DIR for part in rel.split("/")[:-1]):
            found.append(rel)
    assert seen > 100 and not found, found


def test_the_readme_gives_the_repo_root_build_line():
    readme = (BOX / "README.md").read_text()
    assert "docker build -f box-image/Dockerfile" in readme
    assert "--build-arg OVERLAY_REF=" in readme
    header = DOCKERFILE.read_text().split("ARG HERMES_IMAGE")[0]
    assert "docker build -f box-image/Dockerfile" in header and "--build-arg OVERLAY_REF=" in header
    assert re.search(r"OVERLAY_REF=<[^>]*> \.\n", header)


def test_the_readme_build_line_reads_the_base_and_the_commit_from_the_checkout():
    """The command a person runs takes HERMES_IMAGE from the two pins and OVERLAY_REF from the checkout's commit,
    after the pins check and on a clean tree: nothing typed by hand."""
    readme = (BOX / "README.md").read_text()
    block = readme.split("python3 -I box-image/check_pins.py box-image/pins.env &&\n", 1)[1].split("```", 1)[0]
    assert 'test -z "$(git status --porcelain)" &&' in block
    assert ("--build-arg HERMES_IMAGE=\"$(sed -n 's/^HERMES_IMAGE_REPO=//p' box-image/pins.env)@"
            "$(sed -n 's/^HERMES_IMAGE_DIGEST=//p' box-image/pins.env)\"") in block
    assert '--build-arg OVERLAY_REF="$(git rev-parse HEAD)"' in block
    assert block.rstrip().endswith("-t av-box:local .")


def test_the_last_step_reads_the_baseline_the_first_step_wrote():
    _, first = the_run("image_hygiene.py baseline")
    _, last = the_run("image_hygiene.py check")
    assert first.rstrip().endswith("image_hygiene.py baseline /opt/av-box/build/baseline.json")
    assert last == ("set -eu; /usr/bin/python3 -I /opt/av-box/build/image_hygiene.py check "
                    "/opt/av-box/build/baseline.json --hermes-patched")


def _snippets():
    """Every `python -I -c '<code>'` the Dockerfile runs on hermes_cli to find the checkout or the adapter."""
    text = DOCKERFILE.read_text()
    found = set(re.findall(r"-I -c '(import os, hermes_cli;[^']*)'", text))
    roots = {s for s in found if "adapter.py" not in s}
    adapters = {s for s in found if "adapter.py" in s}
    assert roots and adapters, found
    return roots, adapters


@pytest.mark.parametrize("bundled", [None, "/elsewhere/bundled-plugins"])
def test_the_hygiene_finds_the_files_the_patch_steps_patched(tmp_path, bundled):
    """image_hygiene.PATCHED_FILES_CODE (the build's last step and the image check) gives the same two files as
    every snippet the Dockerfile's patch and bytecode steps run, with and without HERMES_BUNDLED_PLUGINS: run here
    on a fake hermes_cli in a fake checkout, reached through a link as an installed package may be."""
    checkout = tmp_path / "hermes"
    (checkout / "hermes_cli").mkdir(parents=True)
    (checkout / "hermes_cli" / "__init__.py").write_text("")
    (tmp_path / "site").mkdir()
    os.symlink(checkout / "hermes_cli", tmp_path / "site" / "hermes_cli")
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "PYTHONPATH": str(tmp_path / "site")}
    if bundled:
        env["HERMES_BUNDLED_PLUGINS"] = bundled

    def run(code):
        proc = subprocess.run([sys.executable, "-c", code], env=env, capture_output=True, text=True, timeout=60)
        assert proc.returncode == 0, proc.stderr
        return proc.stdout.splitlines()

    roots, adapters = _snippets()
    shell_hooks, adapter = run(hygiene.PATCHED_FILES_CODE)
    for code in roots:
        assert [os.path.join(run(code)[0], "agent", "shell_hooks.py")] == [shell_hooks]
    for code in adapters:
        assert run(code) == [adapter]
    plugins = bundled or str(checkout.resolve() / "plugins")
    assert adapter == os.path.join(plugins, "platforms", "telegram", "adapter.py")
    assert shell_hooks == str(checkout.resolve() / "agent" / "shell_hooks.py")
