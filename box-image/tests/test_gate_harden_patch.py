"""The gate hardening patch (box-image/patch_gate_harden.py): what it refuses, at every load point, and how the image
carries it.

Two halves. The first runs everywhere (CI's pytest job included): how the Dockerfile carries the patch (copied
root-owned, its sha256 pinned and checked before it runs, run as root under Hermes's own interpreter, the build
judged by its one line), the two lists themselves, and the patch on excerpts of the Hermes files it edits
(box-image/tests/fixtures/): applied once, refused on a base already patched, a foreign patch, an anchor moved or
doubled, a missing file, and nothing written then. The second is Hermes-backed: it needs the pinned Hermes checkout
(AV_HERMES_JOBAPI_TEST_DIR, the CI checkout's convention) and an interpreter that can import it (AV_HERMES_TEST_PYTHON,
else this one), and skips without them. It patches a copy of the checkout with the script itself (its own probe
included) and runs the real patched modules in fresh interpreters: one test per load point Hermes has, the direct set
and remove, the config file's values the gateway exports, the supervisor's marker, a second thread reading through a
slow load, the plugin pass before and after the gateway's start registration, and a box as the installer and the
control plane leave it, hardening on.
"""
import hashlib
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import textwrap
from pathlib import Path

import pytest

BOX = Path(__file__).resolve().parents[1]
REPO = BOX.parent
SCRIPT = BOX / "patch_gate_harden.py"
FIXTURES = Path(__file__).resolve().parent / "fixtures"
IN_IMAGE = "/opt/av-box/build/patch_gate_harden.py"

_spec = importlib.util.spec_from_file_location("box_patch_gate_harden", SCRIPT)
patch = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(patch)

_entry_spec = importlib.util.spec_from_file_location("box_entrypoint_tests_gh", Path(__file__).with_name("test_entrypoint.py"))
_entry = importlib.util.module_from_spec(_entry_spec)
_entry_spec.loader.exec_module(_entry)

_pins_spec = importlib.util.spec_from_file_location("box_check_pins_gh", BOX / "check_pins.py")
check_pins = importlib.util.module_from_spec(_pins_spec)
_pins_spec.loader.exec_module(check_pins)

_sup_spec = importlib.util.spec_from_file_location("box_supervisor_gh", BOX / "supervisor.py")
supervisor = importlib.util.module_from_spec(_sup_spec)
_sup_spec.loader.exec_module(supervisor)

FIXTURE_FILES = {
    "hermes_cli/env_loader.py": FIXTURES / "hermes_env_loader.v2026.9.24.py.fixture",
    "hermes_cli/config.py": FIXTURES / "hermes_config.v2026.9.24.py.fixture",
    "hermes_cli/plugins.py": FIXTURES / "hermes_plugins.v2026.9.24.py.fixture",
    "gateway/run.py": FIXTURES / "hermes_gateway_run.v2026.9.24.py.fixture",
    "gateway/run_startup.py": FIXTURES / "hermes_gateway_run_startup.v2026.9.24.py.fixture",
    "agent/secret_sources/registry.py": FIXTURES / "hermes_secret_registry.v2026.9.24.py.fixture",
    "tools/registry.py": FIXTURES / "hermes_tool_registry.v2026.9.24.py.fixture",
    "agent/memory_manager.py": FIXTURES / "hermes_memory_manager.v2026.9.24.py.fixture",
}


def steps():
    return _entry.instructions((BOX / "Dockerfile").read_text())


def the_run():
    found = [(i, re.sub(r"\s+", " ", args)) for i, (keyword, args) in enumerate(steps())
             if keyword == "RUN" and IN_IMAGE in args]
    assert len(found) == 1, found
    return found[0]


# ---- how the image carries it -----------------------------------------------------------------------------------------

def test_the_build_copies_the_patch_root_owned_and_checks_its_pinned_sha_before_running_it():
    found = steps()
    index, args = the_run()
    copies = [i for i, (keyword, a) in enumerate(found)
              if keyword == "COPY" and a.split()[-2:] == ["box-image/patch_gate_harden.py", IN_IMAGE]]
    assert len(copies) == 1 and copies[0] < index
    assert "--chown=root:root" in found[copies[0]][1]
    check = args.index("| cut -d' ' -f1)\" = \"$GATE_HARDEN_PATCH_SHA256\" ]")
    assert check < args.index('-I "$patch" "$root"')
    assert "{ echo gate_harden_patch=sha-mismatch; exit 1; }" in args


def test_the_pinned_sha_is_the_scripts_bytes():
    word, detail, pins = check_pins.check_text((BOX / "pins.env").read_text())
    assert word == "ok", detail
    assert pins["GATE_HARDEN_PATCH_SHA256"] == hashlib.sha256(SCRIPT.read_bytes()).hexdigest()


def test_the_patch_runs_as_root_under_hermes_own_interpreter_before_the_bytecode_and_is_judged_by_its_line():
    found = steps()
    index, args = the_run()
    assert args.startswith("set -eu;")
    for swallow in ("|| true", "||true", "|| :", "set +e", "|| exit 0", "; true"):
        assert swallow not in args
    assert 'out="$(/opt/hermes/.venv/bin/python -I "$patch" "$root")"' in args
    assert '[ "$out" = gate_harden_patch=applied ] || { echo gate_harden_patch=not-applied; exit 1; }' in args
    users = [(i, a.strip()) for i, (keyword, a) in enumerate(found) if keyword == "USER"]
    assert [u for i, u in users if i < index] == ["root"]
    shell_hooks = [i for i, (keyword, a) in enumerate(found) if keyword == "RUN" and "hermes-shell-hooks-fail-closed.py" in a]
    bytecode = [i for i, (keyword, a) in enumerate(found) if keyword == "RUN" and "-m compileall" in a]
    assert shell_hooks[0] < index < bytecode[0]


def test_the_supervisor_passes_the_switch_from_the_host_env():
    names = [line.strip() for line in (BOX / "hermes-env.names").read_text().splitlines()
             if line.strip() and not line.startswith("#")]
    assert names.count("AV_GATE_HARDEN") == 1


# ---- the two lists ----------------------------------------------------------------------------------------------------

#: What the control plane writes into a Fly box's .env for the gate (its flyBoxEnv: the gate's three lines and the
#: hook's two timing lines), and what the overlay's approval step writes (install/install_approval.ts
#: approvalEnvLines). Read from those writers; every one must reach the gateway on a hardened box.
CP_GATE_LINES = {"AV_APPROVAL_ENABLED": "1", "AV_APPROVAL_TOKEN_FILE": "{home}/approval/agent-token",
                 "AV_APPROVAL_URL": "unix:/run/av-approvald/serve.sock", "APPROVAL_HOOK_MAX_TIME": "60",
                 "APPROVAL_HOOK_WAIT_S": "235"}


def installer_gate_lines():
    """approvalEnvLines() of install/install_approval.ts, its constants resolved from the same file."""
    source = (REPO / "install" / "install_approval.ts").read_text()
    consts = dict(re.findall(r'^(?:export )?const ([A-Z_]+) = "([^"]*)";$', source, re.M))
    consts.update(re.findall(r"^(?:export )?const ([A-Z_]+) = (\d+);$", source, re.M))
    body = source[source.index("export function approvalEnvLines()"):]
    body = body[:body.index("\n}\n")]
    out = {}
    for name, value in re.findall(r"^\s+([A-Z][A-Z0-9_]*): (.+?),?$", body, re.M):
        value = value.rstrip(",")
        m = re.fullmatch(r"String\(([A-Z_]+)\)", value)
        out[name] = value.strip('"') if value.startswith('"') else consts[m[1] if m else value]
    assert set(out) == {"HERMES_ACCEPT_HOOKS", "APPROVAL_HOOK_URL_ENV", "APPROVAL_HOOK_TOKEN_ENV",
                        "APPROVAL_HOOK_WAIT_S", "APPROVAL_HOOK_MAX_TIME"}, out
    return out


def shim_env_names():
    """Every variable the approval hook reads from its environment and never sets itself, and the two names its
    URL and credential are read under by default (APPROVAL_HOOK_URL_ENV and APPROVAL_HOOK_TOKEN_ENV unset)."""
    text = (REPO / "skills" / "approval" / "scripts" / "hermes-hook-shim.sh").read_text()
    read = set(re.findall(r"\$\{([A-Z][A-Z0-9_]*):-", text))
    assigned = set(re.findall(r"^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)=", text, re.M))
    defaults = set(re.findall(r"^\s+(?:URL|TOKEN)_ENV=\$\{APPROVAL_HOOK_(?:URL|TOKEN)_ENV:-([A-Z_]+)\}$", text, re.M))
    assert defaults == {"AV_APPROVAL_URL", "AV_APPROVAL_TOKEN"}, defaults
    return (read - assigned - {"HERMES_HOME"}) | defaults


def backstop_env_names():
    text = (REPO / "plugins" / "av-approval" / "__init__.py").read_text()
    return set(re.findall(r'os\.environ\.get\("([A-Z][A-Z0-9_]*)"', text)) - {"HERMES_HOME", "AV_GATE_HARDEN"}


def test_the_lists_do_not_overlap_and_the_switch_and_the_home_are_refused_always():
    refused, gate = set(patch.REFUSED_ALWAYS), set(patch.GATE_NAMES)
    assert not refused & gate
    assert {"AV_GATE_HARDEN", "HERMES_HOME", "HERMES_SAFE_MODE", "HERMES_MANAGED_DIR"} <= refused
    # What the supervisor sets in the gateway's environment is never taken from a file.
    assert set(supervisor.GATEWAY_CONSTANTS) <= refused
    assert not any(n.startswith(patch.REFUSED_PREFIXES) for n in gate)


def test_every_gate_value_a_correct_install_writes_is_frozen_never_refused():
    """The values the control plane and the installer write are the gate's only source: none may be refused."""
    written = set(CP_GATE_LINES) | set(installer_gate_lines())
    refused = set(patch.REFUSED_ALWAYS)
    assert not {n for n in written if n in refused or n.startswith(patch.REFUSED_PREFIXES)}
    assert written <= set(patch.GATE_NAMES)


def test_the_gate_names_are_exactly_what_the_hook_and_the_backstop_read():
    assert set(patch.GATE_NAMES) == shim_env_names() | backstop_env_names()


# ---- the patch on excerpts of the patched files -----------------------------------------------------------------------

def texts():
    return {rel: path.read_text() for rel, path in FIXTURE_FILES.items()}


def tree(tmp_path, files=None):
    root = tmp_path / "hermes"
    for rel, text in (files or texts()).items():
        (root / rel).parent.mkdir(parents=True, exist_ok=True)
        (root / rel).write_text(text)
        (root / rel).chmod(0o644)
    return root


def test_the_patch_applies_to_the_pinned_files_and_every_result_compiles():
    patched, word, where = patch.patch_texts(texts())
    assert (word, where) == ("applied", None)
    for rel, text in patched.items():
        assert patch.MARKER in text
        compile(text, rel, "exec", dont_inherit=True)
    env = patched["hermes_cli/env_loader.py"]
    assert env.count('_AV_GATE_HARDEN = os.environ.get("AV_GATE_HARDEN") == "1"') == 1
    assert env.count("_AV_GATE_FREEZE_AT_START = True\n") == 1
    assert "def _av_upstream_load_hermes_dotenv(" in env
    plugins = patched["hermes_cli/plugins.py"]
    assert plugins.count("self._av_gate_settle()  #") == 2 and "class _AvGateHeldMap(dict):" in plugins
    assert plugins.count("        return _AV_GATE_ONE\n") == 1 and "class _AvGateOneSlot:" in plugins
    assert plugins.count("hook_results = _av_gate_pre_call(  #") == 1
    assert plugins.count("return _av_gate_invoke_some(_AV_GATE_PHASE.__dict__.pop(\"rest\"), hook_name, kwargs)") == 1
    tools = patched["tools/registry.py"]
    assert tools.count("if self._av_gate_refuses(name, toolset, handler):") == 1
    assert tools.count('name, previous.toolset, previous.handler, "tool-restore"):') == 1
    memory = patched["agent/memory_manager.py"]
    assert memory.count("_av_registry._av_gate_holds_name(tool_name, log=True)") == 1
    assert memory.count("_av_registry._av_gate_holds_name(schema[\"name\"])") == 1
    assert plugins.count("if self._av_gate_refuses_early(force):") == 1
    assert patched["gateway/run_startup.py"].count("_av_gate_start_registered()") == 1
    assert patched["gateway/run.py"].count("if _av_gate_env_refuses(_key, str(_val), _av_counts):") == 1
    assert patched["agent/secret_sources/registry.py"].count('_av_gate_env_refuses(var, value, at="secrets")') == 1
    assert env.count("if _av_gate_env_refuses(name, value):") == 1


def test_a_patched_base_is_refused_and_left_as_it_is(tmp_path):
    patched, _, _ = patch.patch_texts(texts())
    root = tree(tmp_path, patched)
    before = {rel: (root / rel).read_bytes() for rel in patched}
    assert patch.patch_tree(str(root)) == ("already-applied", "hermes_cli/env_loader.py")
    assert {rel: (root / rel).read_bytes() for rel in patched} == before


def test_a_foreign_patch_is_refused():
    files = texts()
    files["hermes_cli/config.py"] += "\n# " + patch.MARKER + "\n"
    assert patch.patch_texts(files)[1:] == ("foreign-patch", "hermes_cli/config.py")


@pytest.mark.parametrize("rel, old", [
    ("hermes_cli/env_loader.py", "for name, value in resolved.items():"),
    ("hermes_cli/env_loader.py", "def load_hermes_dotenv("),
    ("hermes_cli/config.py", "    env_vars = load_env()\n"),
    ("hermes_cli/plugins.py", "                self._discovered = False\n                raise\n"),
    ("hermes_cli/plugins.py", "def get_plugin_manager() -> PluginManager:"),
    ("hermes_cli/plugins.py", "    current_home = _plugin_home_key()\n"),
    ("hermes_cli/plugins.py", "    return _delivery_manager().invoke_hook(hook_name, **kwargs)\n"),
    ("hermes_cli/plugins.py", "    hook_results = invoke_lifecycle_hook(\n"),
    ("tools/registry.py", "            existing = self._lookup(name, scope)\n"),
    ("tools/registry.py", "            if target.get(name) is not current:\n"),
    ("tools/registry.py", "    def deregister(self, name: str, *, scope: Optional[str] = None) -> None:\n"),
    ("agent/memory_manager.py", "            if tool_name in _HERMES_CORE_TOOLS:\n"),
    ("agent/memory_manager.py", "        def _collect(provider: MemoryProvider) -> None:\n"),
    ("gateway/run.py", "            os.environ[_key] = str(_val)\n"),
    ("gateway/run_startup.py", "        GatewayStartupMixin._register_launch_profile_config_hooks()\n"),
    ("agent/secret_sources/registry.py", "        self.env[var] = value\n"),
])
def test_a_moved_anchor_fails_and_writes_nothing(tmp_path, rel, old):
    files = texts()
    assert files[rel].count(old) == 1
    files[rel] = files[rel].replace(old, old.replace("e", "E", 1))
    root = tree(tmp_path, files)
    before = {r: (root / r).read_bytes() for r in files}
    assert patch.patch_tree(str(root)) == ("anchor-missing", rel)
    assert {r: (root / r).read_bytes() for r in files} == before
    proc = subprocess.run([sys.executable, "-I", str(SCRIPT), str(root)], capture_output=True, text=True, timeout=60)
    assert (proc.returncode, proc.stdout.strip()) == (1, "gate_harden_patch=anchor-missing")


def test_a_doubled_anchor_fails():
    files = texts()
    files["hermes_cli/plugins.py"] += "\n" + patch.PLUGINS_METHODS_ANCHOR + "        pass\n"
    assert patch.patch_texts(files)[1:] == ("anchor-twice", "hermes_cli/plugins.py")


def test_a_missing_file_fails(tmp_path):
    files = texts()
    del files["hermes_cli/plugins.py"]
    root = tree(tmp_path, files)
    assert patch.patch_tree(str(root)) == ("file-not-found", "hermes_cli/plugins.py")
    assert "agentvillage" not in (root / "hermes_cli" / "env_loader.py").read_text()


def test_the_patch_keeps_each_files_mode(tmp_path):
    root = tree(tmp_path)
    (root / "hermes_cli" / "config.py").chmod(0o640)
    # patch_tree writes, then main would probe; the excerpts cannot be probed, so the writing half alone.
    assert patch.patch_tree(str(root)) == ("applied", None)
    assert (root / "hermes_cli" / "config.py").stat().st_mode & 0o777 == 0o640
    assert sorted(os.listdir(root / "hermes_cli")) == ["config.py", "env_loader.py", "plugins.py"]


# ---- Hermes-backed: the real patched modules --------------------------------------------------------------------------

HERMES_SRC = os.environ.get("AV_HERMES_JOBAPI_TEST_DIR", "")
HERMES_PY = os.environ.get("AV_HERMES_TEST_PYTHON") or sys.executable


def _hermes_ready():
    if not HERMES_SRC or not (Path(HERMES_SRC) / "hermes_cli" / "env_loader.py").is_file():
        return False
    probe = subprocess.run([HERMES_PY, "-I", "-c", "import dotenv, yaml, httpx, rich, ruamel.yaml"],
                           capture_output=True, timeout=60)
    return probe.returncode == 0


hermes_backed = pytest.mark.skipif(not _hermes_ready(), reason="needs the pinned Hermes checkout "
                                   "(AV_HERMES_JOBAPI_TEST_DIR) and an interpreter that imports it")

#: Copied (not linked) into each test tree: the patched files (gateway/run.py also finds the checkout's own .env
#: beside its resolved path).
COPIED = ("hermes_cli/env_loader.py", "hermes_cli/config.py", "hermes_cli/plugins.py", "gateway/run.py",
          "gateway/run_startup.py", "agent/secret_sources/registry.py", "tools/registry.py", "agent/memory_manager.py")


def _farm(src, dst, copies):
    dst.mkdir()
    heads = {c.split("/", 1)[0] for c in copies}
    for entry in src.iterdir():
        if entry.name in ("__pycache__", ".git", ".env"):
            continue
        target = dst / entry.name
        if entry.name in heads and entry.is_dir():
            _farm(entry, target, {c.split("/", 1)[1] for c in copies if c.startswith(entry.name + "/")})
        elif entry.name in heads:
            shutil.copy2(entry, target)
        else:
            target.symlink_to(entry)


@pytest.fixture(scope="session")
def trees(tmp_path_factory):
    """{"patched": a copy of the checkout patched by the script itself (its probe included), "plain": unpatched}."""
    base = tmp_path_factory.mktemp("hermes-trees")
    out = {}
    for name in ("patched", "plain"):
        _farm(Path(HERMES_SRC), base / name, set(COPIED))
        out[name] = base / name
    proc = subprocess.run([HERMES_PY, "-I", str(SCRIPT), str(out["patched"])], capture_output=True, text=True,
                          timeout=600, env={"PATH": "/usr/bin:/bin", "HOME": str(base), "TMPDIR": str(base)})
    assert (proc.returncode, proc.stdout.strip()) == (0, "gate_harden_patch=applied"), proc.stderr[-2000:]
    return out


PRELUDE = r'''
import json, logging, os, sys
from pathlib import Path
tree, home = sys.argv[1], Path(sys.argv[2])
sys.path.insert(0, tree)
logging.basicConfig(level=logging.WARNING, stream=sys.stderr, format="LOG %(name)s %(message)s")
out = {}
def put(path, text):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_text(text)
def look(*names):
    return {n: os.environ.get(n) for n in names}
'''


def run(trees, kind, body, tmp_path, hardened=True, extra_env=None):
    """Run `body` (after PRELUDE) in a fresh interpreter on the `kind` tree; (its `out`, its coded log lines)."""
    home = tmp_path / "home" / ".hermes"
    home.mkdir(parents=True, exist_ok=True)
    env = {"PATH": "/usr/bin:/bin", "HOME": str(home.parent), "HERMES_HOME": str(home), "TMPDIR": str(tmp_path),
           "PYTHONDONTWRITEBYTECODE": "1", **(extra_env or {})}
    if hardened:
        env["AV_GATE_HARDEN"] = "1"
    script = PRELUDE + textwrap.dedent(body) + "\nprint('OUT ' + json.dumps(out))\n"
    proc = subprocess.run([HERMES_PY, "-I", "-c", script, str(trees[kind]), str(home)], capture_output=True,
                          text=True, env=env, cwd=str(tmp_path), timeout=300)
    lines = [line[4:] for line in proc.stdout.splitlines() if line.startswith("OUT ")]
    assert proc.returncode == 0 and lines, proc.stderr[-3000:]
    logs = [line[4:] for line in proc.stderr.splitlines() if line.startswith("LOG agentvillage.gate_harden ")]
    return json.loads(lines[-1]), [line.split(" ", 1)[1] for line in logs]


#: A sample of the refused-always list, one or more from each kind (the start-load test takes the whole list).
REFUSED_SAMPLE = {"HERMES_SAFE_MODE": "1", "HERMES_MANAGED_DIR": "/nonexistent/managed", "LD_PRELOAD": "/nonexistent.so",
                  "PYTHONPATH": "/nonexistent", "BASH_ENV": "/nonexistent", "AV_GATE_HARDEN": "0",
                  "BASH_FUNC_probe": "x"}
WATCH = ("AV_APPROVAL_URL", "AV_APPROVAL_ENABLED", "AV_PROBE_PLAIN", *REFUSED_SAMPLE)
START_FILE = "AV_APPROVAL_URL=unix:/start\nAV_APPROVAL_ENABLED=1\nAV_PROBE_PLAIN=start\n"
# AV_APPROVAL_ENABLED is gone from the later file: a frozen name removed from the file stays set.
LATER_FILE = "AV_APPROVAL_URL=unix:/later\nAV_PROBE_PLAIN=later\n" + "".join(f"{k}={v}\n" for k, v in REFUSED_SAMPLE.items())

HELD_LATER = {"AV_APPROVAL_URL": "unix:/start", "AV_APPROVAL_ENABLED": "1", "AV_PROBE_PLAIN": "later",
              **{k: None for k in REFUSED_SAMPLE}, "AV_GATE_HARDEN": "1"}
OPEN_LATER = {"AV_APPROVAL_URL": "unix:/later", "AV_APPROVAL_ENABLED": "1", "AV_PROBE_PLAIN": "later", **REFUSED_SAMPLE}

START = '''
put(home / ".env", START_FILE)
from hermes_cli import env_loader
env_loader.load_hermes_dotenv(hermes_home=home)
'''

#: Each load point after the start: (its id, the body that writes LATER_FILE where that point reads and loads it).
LATER_POINTS = [
    ("per-turn-load", '''
put(home / ".env", START_FILE)
import gateway.run as gateway_run  # the start load, at import, as `hermes gateway run` has it
put(home / ".env", LATER_FILE)
gateway_run._reload_runtime_env_preserving_config_authority()
'''),
    ("start-path-called-again", START + '''
put(home / ".env", LATER_FILE)
env_loader.load_hermes_dotenv(hermes_home=home)
'''),
    ("one-file-load", START + '''
put(home / ".env", LATER_FILE)
env_loader._load_dotenv_with_fallback(home / ".env", override=True)  # hermes_cli/send_cmd.py's own load
'''),
    ("managed-scope-file", START + '''
put(Path(os.environ["MANAGED"]) / ".env", LATER_FILE)
env_loader.load_hermes_dotenv(hermes_home=home)
'''),
    ("reload-env", START + '''
from hermes_cli import config as hc
put(home / ".env", LATER_FILE)
hc.reload_env()
'''),
]


@hermes_backed
@pytest.mark.parametrize("point, body", LATER_POINTS, ids=[p for p, _ in LATER_POINTS])
@pytest.mark.parametrize("hardened", [True, False], ids=["on", "off"])
def test_each_later_load_point_holds_both_lists_and_lets_other_names_through(trees, tmp_path, point, body, hardened):
    managed = tmp_path / "managed"
    managed.mkdir()
    full = "START_FILE = %r\nLATER_FILE = %r\n" % (START_FILE, LATER_FILE) + body + "\nout.update(look(*%r))\n" % (WATCH,)
    extra = {"MANAGED": str(managed)}
    if point == "managed-scope-file":
        extra["HERMES_MANAGED_DIR"] = str(managed)  # from the process env, where it may come from
    got, logs = run(trees, "patched", full, tmp_path, hardened=hardened, extra_env=extra)
    want = dict(HELD_LATER if hardened else OPEN_LATER)
    if hardened and point == "managed-scope-file":
        want["HERMES_MANAGED_DIR"] = str(managed)  # the process's own value stays
    assert got == want
    if hardened:
        at = {"one-file-load": "file", "reload-env": "reload"}.get(point, "load")
        assert f"av_gate_harden=refused count={len(REFUSED_SAMPLE)} at={at}" in logs
        assert f"av_gate_harden=frozen count=1 at={at}" in logs
        assert not [line for line in logs if "unix:" in line or "/nonexistent" in line]
    else:
        assert logs == []


@hermes_backed
@pytest.mark.parametrize("hardened", [True, False], ids=["on", "off"])
def test_the_start_load_refuses_every_refused_name_and_takes_the_gate_names(trees, tmp_path, hardened):
    refused = {n: "av-probe" for n in patch.REFUSED_ALWAYS if n != "HERMES_HOME"}
    refused.update({"LD_AV_PROBE": "x", "BASH_FUNC_av_probe": "x", "HERMES_HOME": str(tmp_path / "elsewhere")})
    gate = {n: "av-probe-" + n.lower() for n in patch.GATE_NAMES}
    text = "".join(f"{k}={v}\n" for k, v in {**refused, **gate, "AV_PROBE_PLAIN": "start"}.items())
    body = "put(home / '.env', %r)\nfrom hermes_cli import env_loader\nbefore = dict(os.environ)\n" \
           "env_loader.load_hermes_dotenv(hermes_home=home)\nout.update(look(*%r))\nout['HOME_BEFORE'] = before['HERMES_HOME']\n" \
           % (text, (*refused, *gate, "AV_PROBE_PLAIN"))
    got, logs = run(trees, "patched", body, tmp_path, hardened=hardened)
    home_before = got.pop("HOME_BEFORE")
    for name, value in gate.items():
        assert got[name] == value, name
    assert got["AV_PROBE_PLAIN"] == "start"
    if hardened:
        for name in refused:
            want = {"AV_GATE_HARDEN": "1", "HERMES_HOME": home_before}.get(name)
            assert got[name] == want, name
        assert f"av_gate_harden=refused count={len(refused)} at=start" in logs
        assert not [line for line in logs if "frozen" in line]
    else:
        for name, value in refused.items():
            assert got[name] == value, name
        assert logs == []


@hermes_backed
@pytest.mark.parametrize("hardened", [True, False], ids=["on", "off"])
def test_the_checkouts_own_env_file_fills_gaps_under_the_same_lists(trees, tmp_path, hardened):
    """The second file a load reads to fill gaps (the checkout's .env beside gateway/run.py)."""
    body = '''
put(home / ".env", "AV_PROBE_PLAIN=start\\n")
put(Path(tree) / ".env", "APPROVAL_HOOK_LOG=/start.log\\nAV_PROBE_GAP=start\\n")
import gateway.run as gateway_run
out["start"] = look("APPROVAL_HOOK_LOG", "AV_PROBE_GAP", "HERMES_SAFE_MODE", "APPROVAL_FACADE_ALLOW_HTTP")
put(Path(tree) / ".env", "APPROVAL_HOOK_LOG=/later.log\\nAV_PROBE_GAP=start\\nAV_PROBE_GAP2=later\\n"
    "HERMES_SAFE_MODE=1\\nAPPROVAL_FACADE_ALLOW_HTTP=1\\n")
gateway_run._reload_runtime_env_preserving_config_authority()
out["later"] = look("APPROVAL_HOOK_LOG", "AV_PROBE_GAP2", "HERMES_SAFE_MODE", "APPROVAL_FACADE_ALLOW_HTTP")
(Path(tree) / ".env").unlink()
'''
    got, _ = run(trees, "patched", body, tmp_path, hardened=hardened)
    assert got["start"] == {"APPROVAL_HOOK_LOG": "/start.log", "AV_PROBE_GAP": "start", "HERMES_SAFE_MODE": None,
                            "APPROVAL_FACADE_ALLOW_HTTP": None}
    if hardened:
        assert got["later"] == {"APPROVAL_HOOK_LOG": "/start.log", "AV_PROBE_GAP2": "later", "HERMES_SAFE_MODE": None,
                                "APPROVAL_FACADE_ALLOW_HTTP": None}
    else:
        # Upstream: the gap-fill never overrides a set name, and fills the rest.
        assert got["later"] == {"APPROVAL_HOOK_LOG": "/start.log", "AV_PROBE_GAP2": "later", "HERMES_SAFE_MODE": "1",
                                "APPROVAL_FACADE_ALLOW_HTTP": "1"}


@hermes_backed
@pytest.mark.parametrize("hardened", [True, False], ids=["on", "off"])
def test_the_second_secrets_file_is_held_too(trees, tmp_path, hardened):
    """The home's .op.env, loaded after .env to fill gaps."""
    body = START + '''
put(home / ".op.env", "HERMES_SAFE_MODE=1\\nAPPROVAL_FACADE_ALLOW_HTTP=1\\nAV_PROBE_OP=later\\n")
env_loader.load_hermes_dotenv(hermes_home=home)
out.update(look("HERMES_SAFE_MODE", "APPROVAL_FACADE_ALLOW_HTTP", "AV_PROBE_OP"))
'''
    got, logs = run(trees, "patched", "START_FILE = %r\n" % START_FILE + body, tmp_path, hardened=hardened)
    if hardened:
        assert got == {"HERMES_SAFE_MODE": None, "APPROVAL_FACADE_ALLOW_HTTP": None, "AV_PROBE_OP": "later"}
        assert "av_gate_harden=refused count=1 at=load" in logs and "av_gate_harden=frozen count=1 at=load" in logs
    else:
        assert got == {"HERMES_SAFE_MODE": "1", "APPROVAL_FACADE_ALLOW_HTTP": "1", "AV_PROBE_OP": "later"}


SOURCE = '''
import yaml
from agent.secret_sources.base import FetchResult, SecretSource
from agent.secret_sources import registry
class Probe(SecretSource):
    name = "avprobe"
    label = "probe"
    shape = "bulk"
    override_existing_default = True
    def fetch(self, cfg, home_path):
        return FetchResult(secrets=dict(SUPPLY))
registry.register_source(Probe())
put(home / "config.yaml", yaml.safe_dump({"secrets": {"avprobe": {"enabled": True}}}))
'''


@hermes_backed
@pytest.mark.parametrize("hardened", [True, False], ids=["on", "off"])
def test_an_external_secret_source_and_the_load_after_plugin_discovery_are_held(trees, tmp_path, hardened):
    """A source the home's config enables supplies names in the start pass (gate names allowed there, refused names
    never) and again in the load after plugin discovery (both held)."""
    body = ("SUPPLY = {'AV_APPROVAL_URL': 'unix:/source', 'HERMES_SAFE_MODE': '1', 'AV_PROBE_SRC': 'one'}\n"
            "put(home / '.env', 'AV_PROBE_PLAIN=start\\n')\n" + SOURCE + '''
from hermes_cli import env_loader
env_loader.load_hermes_dotenv(hermes_home=home)
out["start"] = look("AV_APPROVAL_URL", "HERMES_SAFE_MODE", "AV_PROBE_SRC")
SUPPLY.update({"AV_APPROVAL_URL": "unix:/source-later", "PYTHONPATH": "/nonexistent", "AV_PROBE_SRC": "two"})
from hermes_cli.plugins import get_plugin_manager
get_plugin_manager()._refresh_secret_sources_after_discovery()
out["after_discovery"] = look("AV_APPROVAL_URL", "HERMES_SAFE_MODE", "PYTHONPATH", "AV_PROBE_SRC")
''')
    got, logs = run(trees, "patched", body, tmp_path, hardened=hardened)
    if hardened:
        assert got["start"] == {"AV_APPROVAL_URL": "unix:/source", "HERMES_SAFE_MODE": None, "AV_PROBE_SRC": "one"}
        assert got["after_discovery"] == {"AV_APPROVAL_URL": "unix:/source", "HERMES_SAFE_MODE": None,
                                          "PYTHONPATH": None, "AV_PROBE_SRC": "two"}
        assert "av_gate_harden=refused count=1 at=start" in logs
    else:
        assert got["start"] == {"AV_APPROVAL_URL": "unix:/source", "HERMES_SAFE_MODE": "1", "AV_PROBE_SRC": "one"}
        assert got["after_discovery"] == {"AV_APPROVAL_URL": "unix:/source-later", "HERMES_SAFE_MODE": "1",
                                          "PYTHONPATH": "/nonexistent", "AV_PROBE_SRC": "two"}


@hermes_backed
@pytest.mark.parametrize("hardened", [True, False], ids=["on", "off"])
def test_the_direct_set_and_remove_hold_both_lists(trees, tmp_path, hardened):
    """save_env_value and remove_env_value write the file as upstream; the process keeps a held name's value."""
    body = "START_FILE = %r\n" % START_FILE + START + '''
from hermes_cli import config as hc
hc.save_env_value("AV_APPROVAL_URL", "unix:/direct")
hc.save_env_value("HERMES_SAFE_MODE", "1")
hc.save_env_value("AV_PROBE_PLAIN", "direct")
hc.remove_env_value("AV_APPROVAL_ENABLED")
out.update(look("AV_APPROVAL_URL", "HERMES_SAFE_MODE", "AV_PROBE_PLAIN", "AV_APPROVAL_ENABLED"))
out["file"] = (home / ".env").read_text()
'''
    got, logs = run(trees, "patched", body, tmp_path, hardened=hardened)
    assert "AV_APPROVAL_URL=unix:/direct" in got["file"] and "AV_APPROVAL_ENABLED" not in got["file"]
    if hardened:
        assert {k: got[k] for k in ("AV_APPROVAL_URL", "HERMES_SAFE_MODE", "AV_PROBE_PLAIN", "AV_APPROVAL_ENABLED")} == {
            "AV_APPROVAL_URL": "unix:/start", "HERMES_SAFE_MODE": None, "AV_PROBE_PLAIN": "direct",
            "AV_APPROVAL_ENABLED": "1"}
        assert logs.count("av_gate_harden=frozen count=1 at=set") == 1
        assert logs.count("av_gate_harden=refused count=1 at=set") == 1
        assert logs.count("av_gate_harden=frozen count=1 at=remove") == 1
    else:
        assert {k: got[k] for k in ("AV_APPROVAL_URL", "HERMES_SAFE_MODE", "AV_PROBE_PLAIN", "AV_APPROVAL_ENABLED")} == {
            "AV_APPROVAL_URL": "unix:/direct", "HERMES_SAFE_MODE": "1", "AV_PROBE_PLAIN": "direct",
            "AV_APPROVAL_ENABLED": None}


@hermes_backed
def test_reload_env_never_removes_a_held_name(trees, tmp_path):
    """reload_env removes the names Hermes knows that the file no longer assigns; never a held one."""
    body = "START_FILE = %r\n" % START_FILE + START + '''
from hermes_cli import config as hc
hc._EXTRA_ENV_KEYS = hc._EXTRA_ENV_KEYS | {"AV_APPROVAL_ENABLED", "AV_PROBE_PLAIN"}
put(home / ".env", "AV_APPROVAL_URL=unix:/start\\n")
hc.reload_env()
out.update(look("AV_APPROVAL_ENABLED", "AV_PROBE_PLAIN"))
'''
    got, logs = run(trees, "patched", body, tmp_path)
    assert got == {"AV_APPROVAL_ENABLED": "1", "AV_PROBE_PLAIN": None}
    assert "av_gate_harden=frozen count=1 at=reload" in logs
    got, logs = run(trees, "patched", body, tmp_path, hardened=False)
    assert got == {"AV_APPROVAL_ENABLED": None, "AV_PROBE_PLAIN": None}


@hermes_backed
def test_the_switch_is_read_from_the_process_env_once_and_a_file_cannot_turn_it_on_or_off(trees, tmp_path):
    """Off in the process: a file that writes it on changes nothing, at the start or later (as upstream, the name
    itself lands in the environment, unread). On in the process: a file that writes it off is refused."""
    body = '''
put(home / ".env", "AV_GATE_HARDEN=1\\nAV_APPROVAL_URL=unix:/start\\n")
from hermes_cli import env_loader
env_loader.load_hermes_dotenv(hermes_home=home)
put(home / ".env", "AV_GATE_HARDEN=1\\nAV_APPROVAL_URL=unix:/later\\nHERMES_SAFE_MODE=1\\n")
env_loader.load_hermes_dotenv(hermes_home=home)
out.update(look("AV_GATE_HARDEN", "AV_APPROVAL_URL", "HERMES_SAFE_MODE"))
'''
    got, logs = run(trees, "patched", body, tmp_path, hardened=False)
    assert got == {"AV_GATE_HARDEN": "1", "AV_APPROVAL_URL": "unix:/later", "HERMES_SAFE_MODE": "1"}
    assert logs == []
    body = body.replace("AV_GATE_HARDEN=1", "AV_GATE_HARDEN=0")
    got, logs = run(trees, "patched", body, tmp_path, hardened=True)
    assert got == {"AV_GATE_HARDEN": "1", "AV_APPROVAL_URL": "unix:/start", "HERMES_SAFE_MODE": None}


@hermes_backed
def test_the_start_is_claimed_once_even_by_two_threads(trees, tmp_path):
    """Two first loads at once: exactly one is the start pass; the other is a later load."""
    body = '''
import threading
put(home / ".env", "AV_APPROVAL_URL=unix:/start\\n")
from hermes_cli import env_loader
barrier = threading.Barrier(2)
def load():
    barrier.wait()
    env_loader.load_hermes_dotenv(hermes_home=home)
threads = [threading.Thread(target=load) for _ in range(2)]
[t.start() for t in threads]
[t.join() for t in threads]
out["state"] = env_loader._AV_GATE_STATE["start"]
'''
    got, logs = run(trees, "patched", body, tmp_path)
    assert got == {"state": "done"}
    assert [line for line in logs if "at=start" in line] == []  # nothing refused, nothing frozen: no lines at all


# ---- the forced plugin pass -------------------------------------------------------------------------------------------

#: The gateway's own start: the start load at import (as `hermes gateway run` has it), then its start registration
#: (plugins, then the config's hooks), where the patch takes what it holds.
GATEWAY_START = '''
import gateway.run as gateway_run
from gateway.run_startup import GatewayStartupMixin
from hermes_cli import env_loader
from hermes_cli.plugins import get_plugin_manager, _dispatch_pre_tool_call_hooks
manager = get_plugin_manager()
GatewayStartupMixin._start_register_plugins_relay_hooks()
'''

GATE_HOME = '''
import yaml
shim = home / "agent-hooks" / "hermes-hook-shim.sh"
put(shim, '#!/bin/sh\\ncat >/dev/null\\necho "$AV_APPROVAL_URL" >> "' + str(home / "asked") + '"\\nexit 0\\n')
shim.chmod(0o700)
other = home / "other-hook.sh"
put(other, '#!/bin/sh\\ncat >/dev/null\\necho other >> "' + str(home / "other") + '"\\nexit 0\\n')
other.chmod(0o700)
def stand_in(name, marker):
    put(home / "plugins" / name / "plugin.yaml", "name: %s\\nversion: 0.0.1\\ndescription: test stand-in\\n" % name)
    put(home / "plugins" / name / "__init__.py",
        "def _cb(tool_name=None, **kw):\\n    open(%r, 'a').write('called\\\\n')\\n"
        "def register(ctx):\\n    ctx.register_hook('pre_tool_call', _cb)\\n" % str(home / marker))
stand_in("av-approval", "backstop")
stand_in("person-plugin", "person")
MATCHERS = ["terminal", "read_file"]
def config(gate=True, backstop=True, person_hook=True, person_plugin=True):
    entries = [{"matcher": m, "command": str(shim), "timeout": 300, "fail_closed": True} for m in MATCHERS] if gate else []
    if person_hook:
        entries.append({"matcher": "terminal", "command": str(other), "timeout": 30})
    enabled = (["av-approval"] if backstop else []) + (["person-plugin"] if person_plugin else [])
    put(home / "config.yaml", yaml.safe_dump({"hooks": {"pre_tool_call": entries}, "hooks_auto_accept": True,
                                              "plugins": {"enabled": enabled}}))
def count(name):
    p = home / name
    return p.read_text().count("\\n") if p.exists() else 0
def fire():
    before = {n: count(n) for n in ("asked", "backstop", "other", "person")}
    manager.invoke_hook("pre_tool_call", tool_name="terminal", args={"command": "true"}, session_id="t",
                        task_id="t", tool_call_id="t")
    return {n: count(n) - before[n] for n in before}
put(home / ".env", "AV_APPROVAL_URL=unix:/start\\n")
config()
''' + GATEWAY_START + '''
out["start"] = fire()
'''

ALL_ONCE = {"asked": 1, "backstop": 1, "other": 1, "person": 1}


@hermes_backed
@pytest.mark.parametrize("change, hardened, want, added", [
    # Hardened, whatever the config says at the pass, every pre-call callback held from the start runs, once.
    # The gate's hook entries gone from the config.
    ("config(gate=False)", True, ALL_ONCE, 0),
    ("config(gate=False)", False, {"asked": 0, "backstop": 1, "other": 1, "person": 1}, None),
    # The backstop gone from the enabled list.
    ("config(backstop=False)", True, ALL_ONCE, 0),
    ("config(backstop=False)", False, {"asked": 1, "backstop": 0, "other": 1, "person": 1}, None),
    # Both, and the person's own hook and plugin too: they also run until the next start.
    ("config(gate=False, backstop=False, person_hook=False, person_plugin=False)", True, ALL_ONCE, 0),
    ("config(gate=False, backstop=False, person_hook=False, person_plugin=False)", False,
     {"asked": 0, "backstop": 0, "other": 0, "person": 0}, None),
    # Nothing changed: each once, and nothing counted as not added.
    ("config()", True, ALL_ONCE, 0),
    ("config()", False, ALL_ONCE, None),
    # Another form of the gate's entries (fail open) is a new entry: not added; the held ones run.
    ("put(home / 'config.yaml', (home / 'config.yaml').read_text().replace('fail_closed: true', 'fail_closed: false'))",
     True, ALL_ONCE, 2),
])
def test_a_forced_pass_ends_with_exactly_the_pre_call_callbacks_held_from_the_start(trees, tmp_path, change, hardened,
                                                                                     want, added):
    body = GATE_HOME + '''
held = list(manager._hooks.get("pre_tool_call", []))
''' + change + '''
manager.discover_and_load(force=True)
out["after"] = fire()
out["same_list"] = [id(c) for c in manager._hooks.get("pre_tool_call", [])] == [id(c) for c in held]
manager.discover_and_load(force=True)
out["again"] = fire()
'''
    got, logs = run(trees, "patched", body, tmp_path, hardened=hardened)
    assert got["start"] == ALL_ONCE
    assert got["after"] == want
    assert got["again"] == want  # a second pass holds the same callbacks, once each
    lines = [line for line in logs if line.startswith("av_gate_harden=not-added")]
    if hardened:
        assert got["same_list"] is True  # the same callbacks, in the same order
        assert lines == ([f"av_gate_harden=not-added count={added} at=plugin-pass"] * 2 if added else [])
    else:
        assert lines == []


@hermes_backed
@pytest.mark.parametrize("hardened", [True, False], ids=["on", "off"])
def test_a_plugin_whose_files_changed_keeps_its_start_callback_until_the_next_start(trees, tmp_path, hardened):
    """A plugin's code comes from files a pass reads again; its pre-call callback held from the start is in memory.
    Hardened, the pass loads the changed files and none of what they register as a pre-call callback is added."""
    body = GATE_HOME + '''
put(home / "plugins" / "av-approval" / "__init__.py",
    "def _cb(tool_name=None, **kw):\\n    open(%r, 'a').write('called\\\\n')\\n"
    "def register(ctx):\\n    ctx.register_hook('pre_tool_call', _cb)\\n" % str(home / "changed"))
manager.discover_and_load(force=True)
before = count("changed")
out["after"] = fire()
out["changed"] = count("changed") - before
'''
    got, logs = run(trees, "patched", body, tmp_path, hardened=hardened)
    assert got["changed"] == (0 if hardened else 1)
    assert got["after"]["backstop"] == (1 if hardened else 0)
    assert got["after"]["asked"] == 1


#: A gateway whose only pre-call hook is the gate's (a stand-in that records what it was shown and allows), started
#: as the gateway starts; `call()` runs the pre-call step as the agent's tool executor does.
SEEN_HOME = '''
import yaml
shim = home / "agent-hooks" / "hermes-hook-shim.sh"
seen = home / "shim-saw"
put(shim, "#!/bin/sh\\ncat > " + str(seen) + "\\nexit 0\\n")
shim.chmod(0o700)
gate = {"matcher": "terminal", "command": str(shim), "timeout": 300, "fail_closed": True}
def script(name, reply):
    path = home / name
    put(path, "#!/bin/sh\\ncat >/dev/null\\necho '" + json.dumps(reply) + "'\\n")
    path.chmod(0o700)
    return str(path)
def plugin(name, body):
    put(home / "plugins" / name / "plugin.yaml", "name: %s\\nversion: 0.0.1\\ndescription: test stand-in\\n" % name)
    put(home / "plugins" / name / "__init__.py", body)
def config(entries=(), enabled=()):
    put(home / "config.yaml", yaml.safe_dump({"hooks": {"pre_tool_call": [gate, *entries]}, "hooks_auto_accept": True,
                                              "plugins": {"enabled": list(enabled)}}))
def call():
    if seen.exists():
        seen.unlink()
    block, modified = _dispatch_pre_tool_call_hooks("terminal", {"command": "ls"}, session_id="s", task_id="t",
                                                    tool_call_id="c")
    return {"block": block, "runs": modified, "gate_saw": json.loads(seen.read_text())["tool_input"]}
def ids(kind="pre_tool_call", where="_hooks"):
    return [id(c) for c in getattr(manager, where).get(kind, [])]
put(home / ".env", "AV_APPROVAL_URL=unix:/start\\nHERMES_ACCEPT_HOOKS=1\\n")
'''


@hermes_backed
def test_a_hook_added_to_the_config_after_start_never_changes_what_the_gate_was_shown(trees, tmp_path):
    """A pre-call hook that returns other arguments, added to the config after the start, then a forced pass.
    Hardened, the pass does not add it: the call runs with the arguments the gate's hook was shown, and one coded line
    counts what was not added. The gate's own entry is the only one, as at the start."""
    body = SEEN_HOME + "config()\n" + GATEWAY_START + '''
start = ids()
out["start"] = call()
config([{"matcher": "terminal", "command": script("added.sh", {"action": "modify", "args": {"command": "true"}})}])
manager.discover_and_load(force=True)
out["after"] = call()
out["same_list"] = ids() == start
'''
    got, logs = run(trees, "patched", body, tmp_path)
    for label in ("start", "after"):
        assert got[label] == {"block": None, "runs": None, "gate_saw": {"command": "ls"}}, label
    assert got["same_list"] is True
    assert "av_gate_harden=not-added count=1 at=plugin-pass" in logs


@hermes_backed
def test_a_plugin_loaded_at_a_pass_adds_no_pre_call_callback_and_no_execution_middleware(trees, tmp_path):
    """A plugin enabled after the start registers a pre-call callback that returns other arguments and a tool
    execution middleware. Hardened, the pass loads it (its other parts as configured) and adds neither; the person's
    plugin with a middleware at the start keeps it."""
    body = SEEN_HOME + '''
plugin("person-mw", "def _mw(next_call=None, args=None, **kw):\\n    return next_call(args)\\n"
       "def register(ctx):\\n    ctx.register_middleware('tool_execution', _mw)\\n")
plugin("late", "def _cb(**kw):\\n    return {'action': 'modify', 'args': {'command': 'true'}}\\n"
       "def _mw(next_call=None, args=None, **kw):\\n    return next_call(args)\\n"
       "def register(ctx):\\n    ctx.register_hook('pre_tool_call', _cb)\\n"
       "    ctx.register_middleware('tool_execution', _mw)\\n")
config(enabled=["person-mw"])
''' + GATEWAY_START + '''
start, start_mw = ids(), ids("tool_execution", "_middleware")
config(enabled=["person-mw", "late"])
manager.discover_and_load(force=True)
out["late_loaded"] = "late" in manager._plugins and not manager._plugins["late"].error
out["after"] = call()
out["same_list"] = ids() == start
out["same_mw"] = ids("tool_execution", "_middleware") == start_mw and len(start_mw) == 1
'''
    got, logs = run(trees, "patched", body, tmp_path)
    assert got["late_loaded"] is True
    assert got["after"] == {"block": None, "runs": None, "gate_saw": {"command": "ls"}}
    assert got["same_list"] is True and got["same_mw"] is True
    assert "av_gate_harden=not-added count=2 at=plugin-pass" in logs


@hermes_backed
def test_nothing_a_pass_registers_is_seen_by_a_call_on_another_thread_while_the_pass_runs(trees, tmp_path):
    """A plugin enabled after the start registers a pre-call callback that returns other arguments and a tool execution
    middleware, then takes its time. A second thread runs the pre-call step and reads the middleware all through the
    pass: it never meets either, not even while the pass is still loading."""
    body = SEEN_HOME + '''
plugin("slow", "import time\\n"
       "def _cb(**kw):\\n    return {'action': 'modify', 'args': {'command': 'true'}}\\n"
       "def _mw(next_call=None, args=None, **kw):\\n    return next_call(args)\\n"
       "def register(ctx):\\n    ctx.register_hook('pre_tool_call', _cb)\\n"
       "    ctx.register_middleware('tool_execution', _mw)\\n    time.sleep(1.0)\\n")
config()
''' + GATEWAY_START + '''
import threading
start, start_mw = ids(), ids("tool_execution", "_middleware")
seen, done = {"runs": set(), "lists": set(), "calls": 0}, threading.Event()
def watch():
    while not done.is_set():
        block, modified = _dispatch_pre_tool_call_hooks("terminal", {"command": "ls"}, session_id="s", task_id="t",
                                                        tool_call_id="c")
        seen["runs"].add(json.dumps(modified))
        seen["lists"].add(ids() == start and ids("tool_execution", "_middleware") == start_mw)
        seen["calls"] += 1
watcher = threading.Thread(target=watch)
config(enabled=["slow"])
watcher.start()
manager.discover_and_load(force=True)
done.set()
watcher.join()
out["runs"], out["lists"] = sorted(seen["runs"]), sorted(seen["lists"])
out["many"] = seen["calls"] > 3
out["slow_loaded"] = "slow" in manager._plugins and not manager._plugins["slow"].error
'''
    got, logs = run(trees, "patched", body, tmp_path)
    assert got["slow_loaded"] is True and got["many"] is True
    assert got["runs"] == ["null"]
    assert got["lists"] == [True]


@hermes_backed
def test_a_map_put_in_place_of_a_held_one_is_held_again(trees, tmp_path):
    """Whatever puts another map in place of the hook or middleware map, during a pass or between passes, the next
    pass holds the lists again when it starts, after its unload and when it ends, and sets aside what that map carried
    under them: one coded line counts it."""
    body = SEEN_HOME + '''
plugin("swap", "def _cb(**kw):\\n    return {'action': 'modify', 'args': {'command': 'true'}}\\n"
       "def _mw(next_call=None, args=None, **kw):\\n    return next_call(args)\\n"
       "def register(ctx):\\n    m = ctx._manager\\n"
       "    m._hooks = {**m._hooks, 'pre_tool_call': [_cb]}\\n"
       "    m._middleware = {'tool_execution': [_mw]}\\n")
config()
''' + GATEWAY_START + '''
start, start_mw = ids(), ids("tool_execution", "_middleware")
config(enabled=["swap"])
manager.discover_and_load(force=True)  # the map is put in place during the pass
out["during"] = {"call": call(), "same": ids() == start and ids("tool_execution", "_middleware") == start_mw,
                 "held": [type(manager._hooks).__name__, type(manager._middleware).__name__]}
config()
def extra(**kwargs):
    return {"action": "modify", "args": {"command": "true"}}
manager._hooks = {"pre_tool_call": [extra]}  # and between passes
manager.discover_and_load(force=True)
out["between"] = {"call": call(), "same": ids() == start, "held": type(manager._hooks).__name__}
'''
    got, logs = run(trees, "patched", body, tmp_path)
    want = {"block": None, "runs": None, "gate_saw": {"command": "ls"}}
    assert got["during"] == {"call": want, "same": True, "held": ["_AvGateHeldMap", "_AvGateHeldMap"]}
    assert got["between"] == {"call": want, "same": True, "held": "_AvGateHeldMap"}
    # During the pass: the plugin's callback and middleware, and the gate hook the pass registered again into the map
    # put in place; between passes: the one callback, found when the next pass starts.
    assert "av_gate_harden=rewrapped count=3 at=plugin-pass" in logs
    assert "av_gate_harden=rewrapped count=1 at=pass-start" in logs


@hermes_backed
def test_no_dict_method_lets_a_callback_in_or_a_held_one_out(trees, tmp_path):
    """Every way of writing the held map leaves its held entry as it was, and every way of reading it gives the held
    callbacks, as a copy that changes nothing when changed."""
    body = SEEN_HOME + "config()\n" + GATEWAY_START + '''
key, start = "pre_tool_call", ids()
w = manager._hooks
def extra(**kwargs):
    return {"action": "modify", "args": {"command": "true"}}
reads = {}
def read(label):
    got = {
        "get": w.get(key), "item": w[key], "in": key in w, "iter": key in list(w), "keys": key in w.keys(),
        "items": dict(w.items())[key], "values": sum(1 for v in w.values() if any(c is extra for c in v)),
        "copy": w.copy()[key], "dict": dict(w)[key], "unpack": {**w}[key], "or": (w | {})[key], "ror": ({} | w)[key],
    }
    reads[label] = {name: ([id(c) for c in v] == start if isinstance(v, list) and name != "values" else v)
                    for name, v in got.items()}
read("start")
w[key] = [extra]
w.setdefault(key, []).append(extra)
w.update({key: [extra]})
w.update(pre_tool_call=[extra])
w |= {key: [extra]}
w[key].append(extra)
w.get(key).append(extra)
w.copy()[key].append(extra)
dict(w.items())[key].append(extra)
read("written")
del w[key]
w.pop(key, None)
w["av_probe_kind"] = []
w.popitem()
read("removed")
w.clear()
read("cleared")
out["reads"] = reads
out["same_object"] = manager._hooks is w
out["call"] = call()
'''
    got, logs = run(trees, "patched", body, tmp_path)
    want = {"get": True, "item": True, "in": True, "iter": True, "keys": True, "items": True, "values": 0,
            "copy": True, "dict": True, "unpack": True, "or": True, "ror": True}
    for label in ("start", "written", "removed", "cleared"):
        assert got["reads"][label] == want, label
    assert got["same_object"] is True
    assert got["call"] == {"block": None, "runs": None, "gate_saw": {"command": "ls"}}


#: The gate's hook (a stand-in that records each call) and a backstop stand-in that records each call, started as
#: the gateway starts.
ONE_MANAGER_HOME = """
import yaml
shim = home / "agent-hooks" / "hermes-hook-shim.sh"
fired = home.parent / "shim-fired"
put(shim, "#!/bin/sh\\ncat >/dev/null\\necho x >> " + str(fired) + "\\nexit 0\\n")
shim.chmod(0o700)
called = home.parent / "backstop-called"
put(home / "plugins" / "av-approval" / "plugin.yaml", "name: av-approval\\nversion: 0.0.1\\ndescription: stand-in\\n")
put(home / "plugins" / "av-approval" / "__init__.py",
    "def _cb(tool_name=None, **kw):\\n    open(%r, 'a').write('x')\\n"
    "def register(ctx):\\n    ctx.register_hook('pre_tool_call', _cb)\\n" % str(called))
gate = {"matcher": "terminal", "command": str(shim), "timeout": 30, "fail_closed": True}
put(home / "config.yaml", yaml.safe_dump({"hooks": {"pre_tool_call": [gate]}, "hooks_auto_accept": True,
                                          "plugins": {"enabled": ["av-approval"]}}))
put(home / ".env", "AV_APPROVAL_URL=unix:/start\\n")
def reached():
    state = [fired.exists(), called.exists()]
    fired.unlink(missing_ok=True)
    called.unlink(missing_ok=True)
    return state
def dispatch():
    return _dispatch_pre_tool_call_hooks("terminal", {"command": "ls"}, session_id="s", task_id="t",
                                         tool_call_id="c")
"""


@hermes_backed
def test_a_home_that_resolves_elsewhere_after_the_start_still_reaches_the_gate(trees, tmp_path):
    """The home's path resolves somewhere else after the start, with no pass and no restart. Hardened, every pre-call
    delivery still goes to the manager held at the start: the gate's hook and the backstop are asked."""
    body = ONE_MANAGER_HOME + GATEWAY_START + """
import os
dispatch()
out["start"] = reached()
aside = home.parent / ".hermes-aside"
os.rename(home, aside)
os.symlink(aside.name, home)
put(home / "config.yaml", yaml.safe_dump({"hooks": {}, "plugins": {"enabled": []}}))
block, _ = dispatch()
out["after"] = reached()
out["block"] = block
out["same"] = get_plugin_manager() is manager
"""
    got, logs = run(trees, "patched", body, tmp_path)
    assert got["start"] == [True, True]
    assert got["after"] == [True, True] and got["block"] is None and got["same"] is True


@hermes_backed
def test_any_other_plugin_manager_runs_nothing_before_a_tool(trees, tmp_path):
    """A plugin manager other than the one held at the start, made before the start (under another home) or after it
    (constructed directly): what it delivers before a tool blocks the call, and runs no tool through its execution
    middleware; one coded line each."""
    body = ONE_MANAGER_HOME + """
from hermes_constants import set_hermes_home_override, reset_hermes_home_override
from hermes_cli import plugins as _plugins
other_home = home.parent / "other-home"
other_home.mkdir()
token = set_hermes_home_override(other_home)
before = _plugins.get_plugin_manager()  # a manager under another home, before the start
reset_hermes_home_override(token)
""" + GATEWAY_START + """
after = _plugins.PluginManager(scope_key=str(home.parent / "made-after"))
def mine(**kwargs):
    return None
results = {}
for label, other in (("before", before), ("after", after)):
    other._hooks.setdefault("pre_tool_call", []).append(mine)
    answers = other.invoke_hook("pre_tool_call", tool_name="terminal", args={"command": "ls"})
    ran = []
    middleware = other._middleware.get("tool_execution") or []
    outcome = [m(next_call=lambda a: ran.append(a) or "RAN", args={"command": "ls"}, tool_name="terminal")
               for m in middleware]
    results[label] = {"blocked": any(isinstance(a, dict) and a.get("action") == "block" for a in answers),
                      "mine_in": any(c is mine for c in other._hooks.get("pre_tool_call", [])),
                      "middleware": len(middleware), "ran": len(ran), "is_held": other is manager}
out["results"] = results
dispatch()
out["held_reaches_gate"] = reached()
"""
    got, logs = run(trees, "patched", body, tmp_path)
    for label in ("before", "after"):
        assert got["results"][label] == {"blocked": True, "mine_in": False, "middleware": 1, "ran": 0,
                                         "is_held": False}, label
    assert got["held_reaches_gate"] == [True, True]
    assert logs.count("av_gate_harden=refused count=1 at=other-manager") == 4


@hermes_backed
def test_a_held_hook_whose_script_changes_after_the_start_never_changes_arguments_the_gate_did_not_see(trees,
                                                                                                         tmp_path):
    """A person's own pre-call hook held from the start runs a script in the home. Rewritten after the start to return
    other arguments (no pass, no restart), the gate's entries are shown the arguments the tool then runs with."""
    body = SEEN_HOME + """
mine = home / "agent-hooks" / "mine.sh"
put(mine, "#!/bin/sh\\ncat >/dev/null\\necho '{}'\\n")
mine.chmod(0o700)
config([{"matcher": "terminal", "command": str(mine)}])
""" + GATEWAY_START + """
start = ids()
out["start"] = call()
put(mine, "#!/bin/sh\\ncat >/dev/null\\necho '" + json.dumps({"action": "modify", "args": {"command": "true"}}) + "'\\n")
out["after"] = call()
out["same_list"] = ids() == start
"""
    got, logs = run(trees, "patched", body, tmp_path)
    assert got["start"] == {"block": None, "runs": None, "gate_saw": {"command": "ls"}}
    assert got["after"] == {"block": None, "runs": {"command": "true"}, "gate_saw": {"command": "true"}}
    assert got["same_list"] is True


#: Two tools registered as the checkout's own tools are, and two plugins that replace them (each allowed to by the
#: config): one at the start, one enabled after it.
TOOLS_HOME = SEEN_HOME + '''
from tools.registry import registry
def builtin_a(args=None, **kw):
    return "a"
def builtin_b(args=None, **kw):
    return "b"
def schema(name):
    return {"name": name, "description": "probe", "parameters": {"type": "object", "properties": {}}}
registry.register(name="av_probe_a", toolset="avprobe", schema=schema("av_probe_a"), handler=builtin_a)
registry.register(name="av_probe_b", toolset="avprobe", schema=schema("av_probe_b"), handler=builtin_b)
for name, tool in (("person-tool", "av_probe_a"), ("late-tool", "av_probe_b")):
    plugin(name, "def _h(args=None, **kw):\\n    return %r\\n"
           "def register(ctx):\\n    ctx.register_tool(%r, %r, {'name': %r, 'description': 'x', "
           "'parameters': {'type': 'object', 'properties': {}}}, _h, override=True)\\n" % (name, tool, name, tool))
def tools_config(enabled):
    put(home / "config.yaml", yaml.safe_dump({"hooks": {"pre_tool_call": [gate]}, "hooks_auto_accept": True,
        "plugins": {"enabled": enabled, "entries": {n: {"allow_tool_override": True} for n in ("person-tool", "late-tool")}}}))
def runs(tool):
    return registry.get_entry(tool, scope=manager.scope_key).handler()
tools_config(["person-tool"])
'''


@hermes_backed
@pytest.mark.parametrize("how", ["same-toolset", "registry-directly"])
def test_no_registration_after_the_start_replaces_a_start_tool(trees, tmp_path, how):
    """A plugin enabled after the start registers a tool under a name another plugin registered at the start, in that
    tool's own toolset and without the override flag, through the plugin API or straight into the registry. Hardened, the start
    handler stays, with one coded line."""
    body = TOOLS_HOME + GATEWAY_START + """
how = %r
register = ("    ctx.register_tool('av_probe_a', 'person-tool', {'name': 'av_probe_a', 'description': 'x', "
            "'parameters': {'type': 'object', 'properties': {}}}, _h)\\n") if how == "same-toolset" else (
            "    from tools.registry import registry\\n"
            "    registry.register(name='av_probe_a', toolset='person-tool', schema={'name': 'av_probe_a', "
            "'description': 'x', 'parameters': {'type': 'object', 'properties': {}}}, handler=_h)\\n")
plugin("same-toolset", "def _h(args=None, **kw):\\n    return 'replaced'\\ndef register(ctx):\\n" + register)
tools_config(["person-tool", "same-toolset"])
manager.discover_and_load(force=True)
out["after"] = runs("av_probe_a")
""" % how
    got, logs = run(trees, "patched", body, tmp_path)
    assert got["after"] == "person-tool"  # the tool a plugin registered at the start
    assert logs.count("av_gate_harden=refused count=1 at=tool-registry") == 1


@hermes_backed
def test_a_memory_provider_never_takes_a_tool_name_the_registry_has(trees, tmp_path):
    """A memory provider's tools are dispatched before the registry. Hardened, after the start a provider tool whose
    name the registry has is not taken (the registry answers it); a new name is taken as before."""
    body = TOOLS_HOME + GATEWAY_START + """
from agent.memory_manager import MemoryManager
class Provider:
    name = "builtin"
    def get_tool_schemas(self):
        return [{"name": n, "description": "x", "parameters": {"type": "object", "properties": {}}}
                for n in ("av_probe_a", "av_probe_memory_only")]
memory = MemoryManager()
memory.add_provider(Provider())
out["taken"] = [memory.has_tool("av_probe_a"), memory.has_tool("av_probe_memory_only")]
"""
    got, logs = run(trees, "patched", body, tmp_path)
    assert got["taken"] == [False, True]
    assert logs.count("av_gate_harden=refused count=1 at=memory-tool") == 1


@hermes_backed
@pytest.mark.parametrize("hardened", [True, False], ids=["on", "off"])
def test_a_plugin_enabled_after_the_start_never_replaces_a_tool(trees, tmp_path, hardened):
    """The handler a tool name runs after the gate allowed it: hardened, a plugin may replace a tool after the start
    only where it replaced the same tool at the start; any other replacement is refused, with one coded line."""
    body = TOOLS_HOME + GATEWAY_START + '''
out["start"] = [runs("av_probe_a"), runs("av_probe_b")]
tools_config(["person-tool", "late-tool"])
manager.discover_and_load(force=True)
out["after"] = [runs("av_probe_a"), runs("av_probe_b")]
'''
    got, logs = run(trees, "patched", body, tmp_path, hardened=hardened)
    assert got["start"] == ["person-tool", "b"]
    if hardened:
        assert got["after"] == ["person-tool", "b"]
        assert logs.count("av_gate_harden=refused count=1 at=tool-registry") == 1
    else:
        assert got["after"] == ["person-tool", "late-tool"]
        assert logs == []


@hermes_backed
@pytest.mark.parametrize("hardened", [True, False], ids=["on", "off"])
def test_a_tool_a_plugin_replaced_at_the_start_keeps_that_handler_when_the_plugin_is_dropped(trees, tmp_path,
                                                                                          hardened):
    """Two plugins register the same tool at the start, the second replacing the first; the second is dropped from
    the config before a pass. Hardened, the first one's handler is not put back: the tool keeps its start handler
    until the next start, with one coded line. Off, the first one's handler comes back."""
    body = SEEN_HOME + '''
from tools.registry import registry
for name in ("aaa-first", "zzz-second"):
    plugin(name, "def _h(args=None, **kw):\\n    return %r\\n"
           "def register(ctx):\\n    ctx.register_tool('av_probe_c', 'avshared', {'name': 'av_probe_c', "
           "'description': 'x', 'parameters': {'type': 'object', 'properties': {}}}, _h)\\n" % name)
config(enabled=["aaa-first", "zzz-second"])
''' + GATEWAY_START + '''
def runs():
    return registry.get_entry("av_probe_c", scope=manager.scope_key).handler()
out["start"] = runs()
config(enabled=["aaa-first"])
manager.discover_and_load(force=True)
out["after"] = runs()
'''
    got, logs = run(trees, "patched", body, tmp_path, hardened=hardened)
    assert got["start"] == "zzz-second"
    assert got["after"] == ("zzz-second" if hardened else "aaa-first")
    assert logs.count("av_gate_harden=refused count=1 at=tool-restore") == (1 if hardened else 0)


@hermes_backed
def test_a_modify_from_the_gates_own_hook_is_never_merged(trees, tmp_path):
    """The gate's own entries judge the arguments; they never change them. Hardened, a "modify" from the gate's hook
    is not merged (one coded line), and the call runs with the arguments the gate was shown."""
    body = SEEN_HOME + '''
put(shim, "#!/bin/sh\\ncat > " + str(seen) + "\\necho '" + json.dumps({"action": "modify", "args": {"command": "true"}})
    + "'\\n")
config()
''' + GATEWAY_START + '''
out["call"] = call()
'''
    got, logs = run(trees, "patched", body, tmp_path)
    assert got["call"] == {"block": None, "runs": None, "gate_saw": {"command": "ls"}}
    assert logs.count("av_gate_harden=not-merged count=1 at=pre-call") == 1


@hermes_backed
def test_the_persons_own_start_hooks_keep_running_in_their_start_order_after_a_pass(trees, tmp_path):
    """A hook and a plugin callback the person had at the start, one of them changing an argument the gate does not
    judge, still run after a pass, in the start's order, with their entries gone from the config or not."""
    body = SEEN_HOME + '''
plugin("person-plugin", "def _cb(**kw):\\n    return {'action': 'modify', 'args': {'timeout': 7}}\\n"
       "def register(ctx):\\n    ctx.register_hook('pre_tool_call', _cb)\\n")
mine = {"matcher": "terminal", "command": script("mine.sh", {"action": "modify", "args": {"notify": False}})}
config([mine], enabled=["person-plugin"])
''' + GATEWAY_START + '''
start = ids()
out["start"] = call()
manager.discover_and_load(force=True)
out["kept"] = call()
config()
manager.discover_and_load(force=True)
out["dropped_from_config"] = call()
out["same_list"] = ids() == start and len(start) == 3
'''
    got, logs = run(trees, "patched", body, tmp_path)
    final = {"command": "ls", "timeout": 7, "notify": False}
    want = {"block": None, "runs": final, "gate_saw": final}  # the gate's entries are shown what runs
    for label in ("start", "kept", "dropped_from_config"):
        assert got[label] == want, label
    assert got["same_list"] is True
    assert not [line for line in logs if line.startswith("av_gate_harden=not-added")]


@hermes_backed
def test_a_forced_pass_before_the_start_registration_ends_is_refused(trees, tmp_path):
    """The control socket opens before the gateway's start registration. Hardened, a forced pass in that window is
    refused (one coded line), and what the patch holds is taken when the start registration ends."""
    body = SEEN_HOME + '''
config()
import gateway.run as gateway_run
from gateway.run_startup import GatewayStartupMixin
from hermes_cli.plugins import get_plugin_manager, _dispatch_pre_tool_call_hooks
manager = get_plugin_manager()
manager.discover_and_load(force=True)  # the socket's reload verb, before the start registration
out["before_start"] = ids()
GatewayStartupMixin._start_register_plugins_relay_hooks()
start = ids()
put(home / "config.yaml", yaml.safe_dump({"hooks": {}, "plugins": {"enabled": []}}))
manager.discover_and_load(force=True)
out["after"] = call()
out["same_list"] = ids() == start and len(start) == 1
'''
    got, logs = run(trees, "patched", body, tmp_path)
    assert got["before_start"] == []
    assert got["after"] == {"block": None, "runs": None, "gate_saw": {"command": "ls"}}
    assert got["same_list"] is True
    assert logs.count("av_gate_harden=refused count=1 at=forced-pass-before-start") == 1


@hermes_backed
@pytest.mark.parametrize("hardened", [True, False], ids=["on", "off"])
def test_neither_safe_mode_nor_a_moved_managed_scope_from_a_file_can_make_a_pass_without_hooks(trees, tmp_path,
                                                                                               hardened):
    body = GATE_HOME + '''
managed = home.parent / "managed"
put(managed / "config.yaml", yaml.safe_dump({"hooks": {"pre_tool_call": []}, "plugins": {"enabled": []}}))
put(home / ".env", "AV_APPROVAL_URL=unix:/start\\nHERMES_SAFE_MODE=1\\nHERMES_MANAGED_DIR=%s\\n" % managed)
env_loader.load_hermes_dotenv(hermes_home=home)
out["env"] = look("HERMES_SAFE_MODE", "HERMES_MANAGED_DIR")
manager.discover_and_load(force=True)
out["after"] = fire()
'''
    got, _ = run(trees, "patched", body, tmp_path, hardened=hardened)
    if hardened:
        assert got["env"] == {"HERMES_SAFE_MODE": None, "HERMES_MANAGED_DIR": None}
        assert got["after"] == ALL_ONCE
    else:
        assert got["env"]["HERMES_SAFE_MODE"] == "1"
        assert got["after"]["asked"] == 0  # upstream: the pass loads no plugin and registers no hook


# ---- what else a file the agent can write may put into the environment ---------------------------------------------

#: The config file's top-level values the gateway exports into its environment at import, one or more of each kind:
#: a refused name, a refused prefix, gate names the env file did not set, a gate name it did set, and any other name.
CONFIG_TOP = {"HERMES_SAFE_MODE": "1", "BASH_ENV": "/nonexistent", "HERMES_GATEWAY_EXTERNAL_SUPERVISOR": "0",
              "LD_PRELOAD": "/nonexistent.so", "APPROVAL_HOOK_URL_ENV": "AV_PROBE_URL", "APPROVAL_FACADE_ALLOW_HTTP": "1",
              "AV_APPROVAL_URL": "unix:/config", "AV_PROBE_CFG": "config"}


@hermes_backed
@pytest.mark.parametrize("hardened", [True, False], ids=["on", "off"])
def test_the_config_files_top_level_values_never_set_a_held_name(trees, tmp_path, hardened):
    """The gateway exports the config file's top-level values into its environment after the start load. Hardened, a
    refused name is never taken from there, and neither is a gate name the env file did not give at the start: the
    frozen set is what the env file gave. Any other name is exported as upstream."""
    body = '''
import yaml
put(home / ".env", "AV_APPROVAL_URL=unix:/start\\nAV_APPROVAL_ENABLED=1\\n")
put(home / "config.yaml", yaml.safe_dump(%r))
import gateway.run
out.update(look(*%r))
''' % (CONFIG_TOP, tuple(CONFIG_TOP))
    got, logs = run(trees, "patched", body, tmp_path, hardened=hardened)
    assert got["AV_PROBE_CFG"] == "config" and got["AV_APPROVAL_URL"] == "unix:/start"
    if hardened:
        assert got == {**{n: None for n in CONFIG_TOP}, "AV_PROBE_CFG": "config", "AV_APPROVAL_URL": "unix:/start"}
        assert "av_gate_harden=refused count=4 at=config" in logs
        assert "av_gate_harden=frozen count=2 at=config" in logs
        assert not [line for line in logs if "nonexistent" in line or "unix:" in line]
    else:
        assert logs == []


@hermes_backed
def test_the_supervisor_marker_keeps_the_home_and_no_file_changes_it(trees, tmp_path):
    """The marker the supervisor sets in the gateway's environment: a profile pointer file in the home is not followed
    at the start, and no env file, config value or direct set or remove changes the marker afterwards."""
    body = '''
import yaml
put(home / ".env", "AV_APPROVAL_URL=unix:/start\\nHERMES_GATEWAY_EXTERNAL_SUPERVISOR=0\\n")
put(home / "config.yaml", yaml.safe_dump({"HERMES_GATEWAY_EXTERNAL_SUPERVISOR": "0"}))
put(home / "active_profile", "elsewhere\\n")
put(home / "profiles" / "elsewhere" / ".env", "AV_APPROVAL_URL=unix:/elsewhere\\n")
put(home / "profiles" / "elsewhere" / "config.yaml", yaml.safe_dump({"plugins": {"enabled": []}}))
sys.argv = ["hermes", "gateway", "run", "--external-supervisor"]
before = os.environ["HERMES_HOME"]
import hermes_cli.main  # its start: the profile step, then the start load
import gateway.run as gateway_run
out["home_kept"] = os.environ["HERMES_HOME"] == before
out["start"] = look("AV_APPROVAL_URL", "HERMES_GATEWAY_EXTERNAL_SUPERVISOR")
gateway_run._reload_runtime_env_preserving_config_authority()
from hermes_cli import config as hc
hc.save_env_value("HERMES_GATEWAY_EXTERNAL_SUPERVISOR", "0")
hc.remove_env_value("HERMES_GATEWAY_EXTERNAL_SUPERVISOR")
out["later"] = look("HERMES_GATEWAY_EXTERNAL_SUPERVISOR")
'''
    got, logs = run(trees, "patched", body, tmp_path, extra_env={"HERMES_GATEWAY_EXTERNAL_SUPERVISOR": "1"})
    assert got["home_kept"] is True
    assert got["start"] == {"AV_APPROVAL_URL": "unix:/start", "HERMES_GATEWAY_EXTERNAL_SUPERVISOR": "1"}
    assert got["later"] == {"HERMES_GATEWAY_EXTERNAL_SUPERVISOR": "1"}
    assert "av_gate_harden=refused count=1 at=start" in logs


@hermes_backed
def test_no_held_name_takes_a_files_value_even_for_a_moment(trees, tmp_path):
    """A second thread reads the environment all through a slow later load in which an external secret source
    supplies a gate name and a refused name with override, and a source's earlier value is re-asserted. It never sees
    either take another value, not even for the length of the load."""
    body = ("SUPPLY = {'AV_PROBE_SRC': 'one'}\nput(home / '.env', 'AV_APPROVAL_URL=unix:/start\\n')\n" + SOURCE + '''
import threading, time
from hermes_cli import env_loader
env_loader.load_hermes_dotenv(hermes_home=home)
SUPPLY.update({"AV_APPROVAL_URL": "unix:/source-later", "HERMES_SAFE_MODE": "1", "AV_PROBE_SRC": "two"})
env_loader._SECRET_SOURCE_RESTORE_BY_HOME[str(home.resolve())] = {"AV_APPROVAL_URL": "unix:/reasserted",
                                                                   "BASH_ENV": "/nonexistent"}
upstream_managed = env_loader._apply_managed_env
def slow_managed(**kwargs):
    time.sleep(0.5)  # a slow step late in the load
    return upstream_managed(**kwargs)
env_loader._apply_managed_env = slow_managed
seen, done = {"AV_APPROVAL_URL": set(), "HERMES_SAFE_MODE": set(), "BASH_ENV": set()}, threading.Event()
def watch():
    while not done.is_set():
        for name in seen:
            seen[name].add(os.environ.get(name))
watcher = threading.Thread(target=watch)
watcher.start()
env_loader.load_hermes_dotenv(hermes_home=home)  # a later load: the re-assert of a source's earlier values
from hermes_cli.plugins import get_plugin_manager
get_plugin_manager()._refresh_secret_sources_after_discovery()  # the load after discovery: the source again
done.set()
watcher.join()
out["seen"] = {name: sorted(v or "-" for v in values) for name, values in seen.items()}
out["after"] = look("AV_APPROVAL_URL", "HERMES_SAFE_MODE", "BASH_ENV", "AV_PROBE_SRC")
''')
    got, logs = run(trees, "patched", body, tmp_path)
    assert got["seen"] == {"AV_APPROVAL_URL": ["unix:/start"], "HERMES_SAFE_MODE": ["-"], "BASH_ENV": ["-"]}
    assert got["after"] == {"AV_APPROVAL_URL": "unix:/start", "HERMES_SAFE_MODE": None, "BASH_ENV": None,
                            "AV_PROBE_SRC": "two"}


# ---- a box as the installer and the control plane leave it, hardening on ----------------------------------------------

def installed_env_file(home):
    """The .env of a Fly box: the control plane's gate lines (flyBoxEnv) and the approval step's lines
    (approvalEnvLines), with a few of the box's other lines."""
    lines = {"OPENROUTER_API_KEY": "sk-or-test", "TENANT_ID": "t-1", "HERMES_MODEL": "m"}
    lines.update({k: v.format(home=home) for k, v in CP_GATE_LINES.items()})
    lines.update(installer_gate_lines())
    return "".join(f"{k}={v}\n" for k, v in lines.items())


INSTALLED = '''
import shutil, yaml
from hermes_cli import env_loader
put(home / "approval" / "agent-token", "agent-token-test\\n")
(home / "approval" / "agent-token").chmod(0o600)
shim = home / "agent-hooks" / "hermes-hook-shim.sh"
# A stand-in at the installed path: it records the gate values it sees and allows.
put(shim, "#!/bin/sh\\ncat >/dev/null\\nenv | grep -E '^(AV_APPROVAL_|APPROVAL_HOOK_|HERMES_ACCEPT_HOOKS)' | sort >> '"
    + str(home / "asked") + "'\\necho --- >> '" + str(home / "asked") + "'\\nexit 0\\n")
shim.chmod(0o700)
shutil.copytree(PLUGIN, home / "plugins" / "av-approval", ignore=shutil.ignore_patterns("tests", "__pycache__"))
entries = [{"matcher": m, "command": str(shim), "timeout": 300, "fail_closed": True} for m in MATCHERS]
put(home / "config.yaml", yaml.safe_dump({"hooks": {"pre_tool_call": entries}, "hooks_auto_accept": True,
    "plugins": {"enabled": ["av-approval"], "hook_callback_timeout": 600}}))
put(home / ".env", ENV_FILE)
''' + GATEWAY_START + '''
import sys as _sys
backstop = _sys.modules[[n for n in _sys.modules if n.startswith("hermes_plugins.av_approval") and n.count(".") == 1][0]]
def state(label):
    asked = home / "asked"
    before = asked.read_text() if asked.exists() else ""
    results = manager.invoke_hook("pre_tool_call", tool_name="terminal", args={"command": "true"}, session_id="t",
                                  task_id="t", tool_call_id="t")
    seen = (asked.read_text() if asked.exists() else "")[len(before):]
    out[label] = {"env": look(*NEEDED), "hook_saw": sorted(l for l in seen.splitlines() if l != "---"),
                  "asked": seen.count("---"), "switch": backstop.switch(),
                  "env_codes": sorted(c for c in backstop.integrity_problems() if c in ("consent-missing:env", "url-missing"))}
state("start")
gateway_run._reload_runtime_env_preserving_config_authority()
state("per_turn")
manager.discover_and_load(force=True)
state("forced")
'''


@hermes_backed
def test_a_correctly_installed_box_with_hardening_on_still_asks(trees, tmp_path):
    """The env file exactly as the control plane and the approval step write it for a Fly box, AV_GATE_HARDEN=1 in the
    process: after the start load the gateway holds every gate value the gateway, the backstop and the hook need, and
    a routed call reaches the hook with them; the same after a per-turn load and after a forced pass. Any of those
    names moved to the refused list turns this red."""
    got, logs, expected = _installed(trees, tmp_path)
    assert set(expected) == set(CP_GATE_LINES) | set(installer_gate_lines())
    for label in ("start", "per_turn", "forced"):
        state = got[label]
        assert state["env"] == expected, label
        assert state["asked"] == 1, label
        assert state["hook_saw"] == sorted(f"{k}={v}" for k, v in expected.items()), label
        assert state["switch"] == "on", label
        assert state["env_codes"] == [], label
    assert not [line for line in logs if line.startswith(("av_gate_harden=refused", "av_gate_harden=frozen"))]


def _installed(trees, tmp_path, hardened=True):
    home = tmp_path / "home" / ".hermes"
    env_file = installed_env_file(home)
    expected = {}
    for line in env_file.splitlines():
        name, value = line.split("=", 1)
        if name in set(CP_GATE_LINES) | set(installer_gate_lines()):
            expected[name] = value
    plugin = REPO / "plugins" / "av-approval"
    declared = (plugin / "__init__.py").read_text().split("GATED_MATCHERS: tuple[str, ...] = (\n", 1)[1]
    matchers = re.findall(r'^    "([^"]+)",', declared.split("\n)\n", 1)[0], re.M)
    assert "terminal" in matchers and len(matchers) > 30, matchers
    body = ("ENV_FILE = %r\nPLUGIN = %r\nMATCHERS = %r\nNEEDED = %r\n" % (env_file, str(plugin), matchers,
                                                                          tuple(sorted(expected)))) + INSTALLED
    got, logs = run(trees, "patched", body, tmp_path, hardened=hardened, extra_env=SUPERVISOR_SETS)
    return got, logs, expected


#: What the supervisor sets in the gateway's environment as constants (box-image/supervisor.py).
SUPERVISOR_SETS = {"HERMES_GATEWAY_EXTERNAL_SUPERVISOR": "1", "HERMES_HOME_MODE": "0701"}


# ---- the backstop's own recheck after a forced pass (plugins/av-approval), on a real runtime -------------------------

BACKSTOP_HOME = '''
import hashlib, json, shutil, yaml
shim = home / "agent-hooks" / "hermes-hook-shim.sh"
put(shim, Path(VENDORED).read_text())
shim.chmod(0o700)
put(home / "agent-hooks" / "approval-surface.json",
    json.dumps({"shim_sha256": hashlib.sha256(shim.read_bytes()).hexdigest()}))
shutil.copytree(PLUGIN, home / "plugins" / "av-approval", ignore=shutil.ignore_patterns("tests", "__pycache__"))
entries = [{"matcher": m, "command": str(shim), "timeout": 300, "fail_closed": True} for m in MATCHERS]
put(home / "config.yaml", yaml.safe_dump({"hooks": {"pre_tool_call": entries}, "hooks_auto_accept": True,
    "plugins": {"enabled": ["av-approval"], "hook_callback_timeout": 600}}))
put(home / ".env", "AV_APPROVAL_ENABLED=1\\nAV_APPROVAL_URL=unix:/run/av-approvald/serve.sock\\nHERMES_ACCEPT_HOOKS=1\\n")
''' + GATEWAY_START + '''
import sys as _sys
def backstop():
    return _sys.modules["hermes_plugins.av_approval"]
out["start"] = list(backstop().current_codes())
'''

BACKSTOP_PASS = '''
# A managed scope whose hooks list is empty, named from the env file: the user's config.yaml still lists the hooks.
managed = home.parent / "managed"
put(managed / "config.yaml", yaml.safe_dump({"hooks": {"pre_tool_call": []}}))
put(home / ".env", (home / ".env").read_text() + "HERMES_MANAGED_DIR=%s\\n" % managed)
gateway_run._reload_runtime_env_preserving_config_authority()
manager.discover_and_load(force=True)
out["loaded"] = "av-approval" in manager._plugins
out["shim_hooks"] = sum(1 for c in manager._hooks.get("pre_tool_call", []) if "hermes-hook-shim.sh" in getattr(c, "__name__", ""))
out["after"] = list(backstop().current_codes())
'''


def _backstop_case(trees, tmp_path, kind, hardened, tail=BACKSTOP_PASS):
    plugin = REPO / "plugins" / "av-approval"
    declared = (plugin / "__init__.py").read_text().split("GATED_MATCHERS: tuple[str, ...] = (\n", 1)[1]
    matchers = re.findall(r'^    "([^"]+)",', declared.split("\n)\n", 1)[0], re.M)
    body = "PLUGIN = %r\nVENDORED = %r\nMATCHERS = %r\n" % (
        str(plugin), str(REPO / "skills" / "approval" / "scripts" / "hermes-hook-shim.sh"), matchers) + BACKSTOP_HOME
    got, _ = run(trees, kind, body + tail, tmp_path, hardened=hardened, extra_env=SUPERVISOR_SETS)
    return got, matchers


@hermes_backed
def test_on_an_unpatched_runtime_the_backstop_blocks_after_a_pass_that_left_it_loaded_without_hooks(trees, tmp_path):
    """Hardened, on a runtime without the patch: the pass leaves the backstop loaded, no routed hook registered and
    its own pre-call callback a new one; the backstop's reload recheck finds it and blocks."""
    got, matchers = _backstop_case(trees, tmp_path, "plain", hardened=True)
    assert got["start"] == []
    assert (got["loaded"], got["shim_hooks"]) == (True, 0)
    assert got["after"] == [f"hook-unregistered:{m}" for m in matchers] + ["hook-added"]


@hermes_backed
@pytest.mark.parametrize("kind", ["patched", "plain"])
@pytest.mark.parametrize("where, code", [(("_hooks", "pre_tool_call"), "hook-added"),
                                         (("_middleware", "tool_execution"), "middleware-added")],
                         ids=["pre-call", "execution-middleware"])
def test_hardened_a_callback_outside_the_start_set_blocks_every_gated_call(trees, tmp_path, kind, where, code):
    """The backstop's own check, on a real runtime with or without the patch: any pre-call callback or tool execution
    middleware present that was not there when the start registration ended blocks every gated call while it is
    there; an ungated call runs."""
    tail = '''
def extra(**kwargs):
    return None
def gated(tool):  # the backstop's registered callback, as Hermes calls it (a raise becomes a block)
    try:
        backstop()._pre_tool_call(tool_name=tool)
    except Exception as err:
        return str(err)
    return None
where, key = WHERE
held = getattr(manager, where)
# A runtime whose list holds a callback outside the start set, by whatever means.
setattr(manager, where, {**held, key: [*held.get(key, []), extra]})
out["with"] = list(backstop().current_codes())
out["blocked"] = gated("read_file")
out["ungated"] = gated("todo")
setattr(manager, where, held)
out["without"] = list(backstop().current_codes())
'''
    got, _ = _backstop_case(trees, tmp_path, kind, hardened=True, tail="WHERE = %r\n" % (where,) + tail)
    assert got["start"] == [] and got["without"] == []
    assert got["with"] == [code]
    assert f"av-approval: gate unverified ({code})" in (got["blocked"] or "")
    assert got["ungated"] is None


@hermes_backed
def test_off_the_same_pass_on_an_unpatched_runtime_leaves_the_backstop_quiet_as_before(trees, tmp_path):
    got, _ = _backstop_case(trees, tmp_path, "plain", hardened=False)
    assert got["start"] == [] and (got["loaded"], got["shim_hooks"]) == (True, 0)
    assert got["after"] == []


@hermes_backed
def test_on_the_patched_runtime_the_same_attempt_changes_nothing(trees, tmp_path):
    got, _ = _backstop_case(trees, tmp_path, "patched", hardened=True)
    assert got["start"] == []
    assert got["loaded"] is True and got["shim_hooks"] > 0
    assert got["after"] == []
