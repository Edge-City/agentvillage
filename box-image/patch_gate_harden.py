"""Apply the gate hardening patch to the image's Hermes at build time (the Dockerfile runs this as root).

Usage: /opt/hermes/.venv/bin/python -I patch_gate_harden.py <hermes-agent root>

What it adds to Hermes, all behind AV_GATE_HARDEN (read once, when Hermes's env loader is imported, from the process
environment as it stands before any env file is loaded; unset or anything but `1`, Hermes behaves as upstream):

  hermes_cli/env_loader.py  two lists, in one place. REFUSED_ALWAYS: names no env file may set, change or remove,
                            the first load at start included (the hardening switch itself, the runtime's home and
                            its switches that skip plugins and hooks or move where plugins and the managed scope
                            come from, and the start-up names of the image's dynamic loader, shells and
                            interpreters). GATE_NAMES: the approval gate's own names (what the gateway, the
                            av-approval backstop and the approval hook read); the first load at start may set
                            them, and no later load may change or remove them. Every env file Hermes loads goes
                            through `_load_dotenv_with_fallback` (the home's .env, its .op.env, the checkout's
                            .env, the managed scope's .env, and the commands that load one file themselves), and
                            every load pass through `load_hermes_dotenv` (the start load, the gateway's per-turn
                            load, the load after plugin discovery, and any other caller): both hold the lists. A
                            name a pass changed by other means (an external secret source) is put back as it was
                            before the pass. One coded log line per load gives a count of the refused names
                            present and one a count of the frozen names present with another value; never a
                            name's value.
  hermes_cli/config.py      the same lists for the direct set and remove of one value into the live process
                            (`_publish_env_value`, under `save_env_value` and `remove_env_value`) and for
                            `reload_env`. The file is still written; the process keeps its value.
  hermes_cli/plugins.py     a forced plugin pass (`discover_and_load(force=True)`, every caller's single path) never
                            ends without the approval gate's entries in the `pre_tool_call` hook list: the approval
                            hook's shell-hook callbacks and the av-approval plugin's callbacks, as they were in
                            memory when the first forced pass began. They go back into the list right after the pass
                            unloads; a shell-hook entry the pass registers again in the same form replaces its held
                            copy, and the plugin's held callbacks stay beside whatever the pass loads; one coded log
                            line counts the held entries the pass did not bring back.

Prints one line, gate_harden_patch=<word>, and exits 0 only for `applied`. Any other word fails the build: a base whose
anchors moved (anchor-missing, anchor-twice), a base already patched (already-applied: a fresh image is never
pre-patched), a foreign patch, a missing file, patched text that does not compile, a failed write, or a probe that
did not see the promised behaviour (probe-failed). The three files are patched in memory and compiled before any is
written; each is replaced whole (a temp file beside it, then a rename) and keeps its mode and owner. Then the probe
runs the patched Hermes in fresh interpreters (this interpreter: run it with Hermes's own venv Python) against a
temporary home, hardening on and off, and checks each answer. Standard library only.
"""

import json
import os
import subprocess
import sys
import tempfile

#: In every file this patch writes: what marks a file as patched.
MARKER = "agentvillage overlay patch (box-image/patch_gate_harden.py)"

REFUSED_ALWAYS = (
    # The hardening switch itself.
    "AV_GATE_HARDEN",
    # The runtime's home, and its switches that skip plugins and hooks or move where plugins and the managed scope
    # come from (hermes_constants.get_process_hermes_home, plugins.discover_and_load, agent/shell_hooks.py
    # register_from_config, plugins_discovery, managed_scope.get_managed_dir, plugins.get_bundled_plugins_dir).
    "HERMES_HOME", "HERMES_SAFE_MODE", "HERMES_MANAGED_DIR", "HERMES_BUNDLED_PLUGINS", "HERMES_ENABLE_PROJECT_PLUGINS",
    # glibc's dynamic loader and the code or data it loads (the LD_ family by prefix, below).
    "GCONV_PATH", "GLIBC_TUNABLES", "LOCPATH",
    # sh (dash) and bash: what a shell reads or runs as it starts (exported functions by prefix, below).
    "BASH_ENV", "ENV", "SHELLOPTS", "BASHOPTS", "CDPATH", "GLOBIGNORE", "PS4", "PROMPT_COMMAND",
    # Python: start-up names that add to the import path or import code.
    "PYTHONPATH", "PYTHONHOME", "PYTHONSTARTUP", "PYTHONUSERBASE", "PYTHONEXECUTABLE", "PYTHONNOUSERSITE",
    "PYTHONBREAKPOINT", "PYTHONCASEOK", "PYTHONPLATLIBDIR", "PYTHONPYCACHEPREFIX", "PYTHONSAFEPATH",
    "PYTHONWARNINGS", "PYTHONINSPECT",
    # Node, Bun and Perl: start-up options and module paths.
    "NODE_OPTIONS", "NODE_PATH", "NODE_REPL_EXTERNAL_MODULE", "BUN_OPTIONS",
    "PERL5OPT", "PERL5LIB", "PERLLIB", "PERL5DB",
)
REFUSED_PREFIXES = ("LD_", "BASH_FUNC_")

GATE_NAMES = (
    # The backstop's switch, the daemon's address, the consent the backstop and Hermes read.
    "AV_APPROVAL_ENABLED", "AV_APPROVAL_URL", "HERMES_ACCEPT_HOOKS",
    # What the approval hook reads: the credential's file and name, the daemon's uid, its own names and timings.
    "AV_APPROVAL_TOKEN_FILE", "AV_APPROVAL_TOKEN", "AV_APPROVAL_DAEMON_UID",
    "APPROVAL_HOOK_URL_ENV", "APPROVAL_HOOK_TOKEN_ENV", "APPROVAL_HOOK_WAIT_S", "APPROVAL_HOOK_MAX_TIME",
    "APPROVAL_HOOK_LOG", "APPROVAL_HOOK_SOURCE", "APPROVAL_FACADE_ALLOW_HTTP",
)


def _names(names, indent):
    """A frozenset body, one line per group of names, sorted, as Python source."""
    out, line = [], indent
    for name in sorted(names):
        item = '"' + name + '", '
        if len(line) + len(item) > 110:
            out.append(line.rstrip())
            line = indent
        line += item
    out.append(line.rstrip())
    return "\n".join(out)


# ---- hermes_cli/env_loader.py ----------------------------------------------------------------------------------------

ENV_LISTS_ANCHOR = (
    '_PROFILE_MANAGED_ENV_KEYS: frozenset[str] = frozenset({\n'
    '    "HERMES_ACP_AUTH_METHOD", "HERMES_ACP_AUTO_APPROVE", "HERMES_COPILOT_ACP_COMMAND",\n'
    '    "HERMES_COPILOT_ACP_ARGS", "COPILOT_CLI_PATH", "COPILOT_ACP_BASE_URL",\n'
    '})\n'
)

ENV_LISTS = ENV_LISTS_ANCHOR + '''
# ''' + MARKER + ''', not upstream: AV_GATE_HARDEN.
# Read once, here, from the process environment as it stands before any env file is loaded (every env file is loaded
# through this module); nothing reads it again. Unset or anything but "1": every _av_gate_* function is a no-op.
_AV_GATE_HARDEN = os.environ.get("AV_GATE_HARDEN") == "1"
# The gate's own names: True, the first load_hermes_dotenv pass (the start load) may set them and nothing later may
# change or remove them; False, no env file may set them at all, as _AV_GATE_REFUSED_ALWAYS.
_AV_GATE_FREEZE_AT_START = True
# Never set, changed or removed by an env file, the start load included, nor by a direct set or remove.
_AV_GATE_REFUSED_ALWAYS: frozenset[str] = frozenset({
''' + _names(REFUSED_ALWAYS, "    ") + '''
})
_AV_GATE_REFUSED_PREFIXES: tuple[str, ...] = (''' + ", ".join('"' + p + '"' for p in REFUSED_PREFIXES) + ''')
# The approval gate's own names: what the gateway, the av-approval backstop and the approval hook read.
_AV_GATE_NAMES: frozenset[str] = frozenset({
''' + _names(GATE_NAMES, "    ") + '''
})
_AV_GATE_LOGGER = logging.getLogger("agentvillage.gate_harden")
# "pending" until the first load_hermes_dotenv pass claims the start, "running" during it, then "done" for good.
_AV_GATE_STATE: dict[str, str] = {"start": "pending"}
# Per thread: whether the pass running on it is the start pass, and its counts (refused, frozen).
_AV_GATE_TLS = threading.local()


def _av_gate_held(name: str, start: bool = False) -> bool:
    """True when a load, reload, set or remove must leave ``name`` as the process has it."""
    if not _AV_GATE_HARDEN:
        return False
    if name in _AV_GATE_REFUSED_ALWAYS or name.startswith(_AV_GATE_REFUSED_PREFIXES):
        return True
    return name in _AV_GATE_NAMES and not (start and _AV_GATE_FREEZE_AT_START)


def _av_gate_tally(name: str, value: str | None, counts: list[int]) -> None:
    """Count one held name: [0] a refused name present, [1] a frozen name present with another value."""
    if name in _AV_GATE_NAMES:
        if os.environ.get(name) != value:
            counts[1] += 1
    else:
        counts[0] += 1


def _av_gate_report(counts: list[int], at: str) -> None:
    """The coded lines: counts only, never a name's value."""
    if counts[0]:
        _AV_GATE_LOGGER.warning("av_gate_harden=refused count=%d at=%s", counts[0], at)
    if counts[1]:
        _AV_GATE_LOGGER.warning("av_gate_harden=frozen count=%d at=%s", counts[1], at)


def _av_gate_guarded_load(load, **kwargs):
    """One load_hermes_dotenv pass under the lists. The first pass of the process is the start pass: it claims the
    start under the lock before it loads, and marks it done when it ends, so no later call (a second call to the
    start path included) is ever the start pass. Whatever the pass changed of a held name by any means is put back."""
    with _DOTENV_LOCK:
        start = _AV_GATE_STATE["start"] == "pending"
        if start:
            _AV_GATE_STATE["start"] = "running"
    outer = (getattr(_AV_GATE_TLS, "start", False), getattr(_AV_GATE_TLS, "counts", None))
    counts = [0, 0]
    _AV_GATE_TLS.start, _AV_GATE_TLS.counts = start, counts
    names = set(_AV_GATE_REFUSED_ALWAYS)
    if not (start and _AV_GATE_FREEZE_AT_START):
        names |= _AV_GATE_NAMES
    names |= {n for n in os.environ if n.startswith(_AV_GATE_REFUSED_PREFIXES)}
    before = {n: os.environ.get(n) for n in names}
    try:
        return load(**kwargs)
    finally:
        try:
            for name, value in before.items():
                if os.environ.get(name) != value:
                    counts[1 if name in _AV_GATE_NAMES else 0] += 1
                    if value is None:
                        os.environ.pop(name, None)
                    else:
                        os.environ[name] = value
            for name in [n for n in os.environ if n.startswith(_AV_GATE_REFUSED_PREFIXES) and n not in before]:
                counts[0] += 1
                os.environ.pop(name, None)
        finally:
            _AV_GATE_TLS.start, _AV_GATE_TLS.counts = outer
            if start:
                with _DOTENV_LOCK:
                    _AV_GATE_STATE["start"] = "done"
            _av_gate_report(counts, "start" if start else "load")


def _av_gate_refuses_direct(key: str, value: str | None) -> bool:
    """True (and one coded line) when a direct set or remove of ``key`` must not reach the process. Never start."""
    if not _av_gate_held(key):
        return False
    counts = [0, 0]
    _av_gate_tally(key, value, counts)
    _av_gate_report(counts, "set" if value is not None else "remove")
    return True


def _av_gate_screen(env_vars, known, at: str):
    """For a whole-file reload: (the assignments it may apply, the known names it may not remove)."""
    if not _AV_GATE_HARDEN:
        return env_vars, frozenset()
    counts = [0, 0]
    kept = {}
    for name, value in env_vars.items():
        if _av_gate_held(name):
            _av_gate_tally(name, value, counts)
        else:
            kept[name] = value
    held = frozenset(n for n in known if _av_gate_held(n))
    for name in held - set(env_vars):
        if name in os.environ:
            _av_gate_tally(name, None, counts)
    _av_gate_report(counts, at)
    return kept, held
'''

ENV_LOOP_ANCHOR = (
    "        for name, value in resolved.items():\n"
    "            if value is None or (not override and name in os.environ):\n"
    "                continue\n"
)
ENV_LOOP = (
    "        # " + MARKER + ": a held name keeps the process's value.\n"
    "        _av_start, _av_pass = getattr(_AV_GATE_TLS, \"start\", False), getattr(_AV_GATE_TLS, \"counts\", None)\n"
    "        _av_counts = _av_pass if _av_pass is not None else [0, 0]\n"
    "        for name, value in resolved.items():\n"
    "            if value is not None and _av_gate_held(name, _av_start):\n"
    "                _av_gate_tally(name, value, _av_counts)\n"
    "                continue\n"
    "            if value is None or (not override and name in os.environ):\n"
    "                continue\n"
)

ENV_REPORT_ANCHOR = "    _sanitize_loaded_credentials()  # httpx encodes headers as ASCII\n"
ENV_REPORT = (
    "    if _av_pass is None:  # " + MARKER + ": a load outside a pass reports for itself\n"
    "        _av_gate_report(_av_counts, \"file\")\n"
    + ENV_REPORT_ANCHOR
)

ENV_PASS_ANCHOR = (
    "def load_hermes_dotenv(\n"
    "    *,\n"
    "    hermes_home: str | os.PathLike | None = None,\n"
    "    project_env: str | os.PathLike | None = None,\n"
    "    load_external_secrets: bool = True,\n"
    ") -> list[Path]:\n"
)
ENV_PASS = (
    ENV_PASS_ANCHOR
    + '    """' + MARKER + ', not upstream: upstream\'s load (below), held to the\n'
    "    AV_GATE_HARDEN lists when it is on (_av_gate_guarded_load).\"\"\"\n"
    "    kwargs = dict(hermes_home=hermes_home, project_env=project_env, load_external_secrets=load_external_secrets)\n"
    "    if not _AV_GATE_HARDEN:\n"
    "        return _av_upstream_load_hermes_dotenv(**kwargs)\n"
    "    return _av_gate_guarded_load(_av_upstream_load_hermes_dotenv, **kwargs)\n"
    "\n"
    "\n"
    + ENV_PASS_ANCHOR.replace("def load_hermes_dotenv(", "def _av_upstream_load_hermes_dotenv(")
)

# ---- hermes_cli/config.py --------------------------------------------------------------------------------------------

CONFIG_SET_ANCHOR = (
    '    """\n'
    "    try:\n"
    "        from agent.secret_scope import current_secret_scope, serves_routed_profile\n"
)
CONFIG_SET = (
    '    """\n'
    "    from hermes_cli.env_loader import _av_gate_refuses_direct  # " + MARKER + "\n"
    "    if _av_gate_refuses_direct(key, value):\n"
    "        return\n"
    "    try:\n"
    "        from agent.secret_scope import current_secret_scope, serves_routed_profile\n"
)

CONFIG_RELOAD_ANCHOR = (
    "    env_vars = load_env()\n"
    "    count = 0\n"
    "    for key, value in env_vars.items():\n"
    "        if os.environ.get(key) != value:\n"
    "            os.environ[key] = value\n"
    "            count += 1\n"
    "    for key in (set(OPTIONAL_ENV_VARS) | _EXTRA_ENV_KEYS) - set(env_vars):\n"
)
CONFIG_RELOAD = (
    "    env_vars = load_env()\n"
    "    from hermes_cli.env_loader import _av_gate_screen  # " + MARKER + "\n"
    "    env_vars, _av_held = _av_gate_screen(env_vars, set(OPTIONAL_ENV_VARS) | _EXTRA_ENV_KEYS, \"reload\")\n"
    "    count = 0\n"
    "    for key, value in env_vars.items():\n"
    "        if os.environ.get(key) != value:\n"
    "            os.environ[key] = value\n"
    "            count += 1\n"
    "    for key in (set(OPTIONAL_ENV_VARS) | _EXTRA_ENV_KEYS) - set(env_vars) - _av_held:\n"
)

# ---- hermes_cli/plugins.py -------------------------------------------------------------------------------------------

PLUGINS_METHODS_ANCHOR = "    def discover_and_load(self, force: bool = False) -> None:\n"
PLUGINS_METHODS = '''    # ''' + MARKER + ''', not upstream: AV_GATE_HARDEN. A forced pass never ends
    # without the approval gate's entries in the pre_tool_call hook list: the approval hook's shell-hook callbacks
    # and the av-approval plugin's callbacks, as they were in memory when the first forced pass began (what the
    # gateway registered at start; held here, never re-read from a file). They go back into the list right after the
    # pass unloads. A shell-hook entry the pass registers again in the same form (Hermes's own code, the same command,
    # matcher, timeout and fail_closed) replaces its held copy. The plugin's held callbacks stay whatever the pass
    # loads: their code is what was in memory at the start, and the pass may have read changed files. Off: none of
    # this runs.
    _AV_GATE_PLUGIN = "av-approval"
    _AV_GATE_HOOK = "pre_tool_call"
    _AV_GATE_SHIM = ("agent-hooks", "hermes-hook-shim.sh")

    @staticmethod
    def _av_gate_shell_spec(callback):
        """The ShellHookSpec a shell-hook callback was made from (agent/shell_hooks.py _make_callback), else None."""
        try:
            from agent.shell_hooks import ShellHookSpec
        except Exception:
            return None
        for cell in getattr(callback, "__closure__", None) or ():
            try:
                value = cell.cell_contents
            except ValueError:
                continue
            if isinstance(value, ShellHookSpec):
                return value
        return None

    def _av_gate_entries(self):
        """(identity, callback) for each gate entry in the hook list now."""
        shim = os.path.normpath(os.path.join(str(self.home_path), *self._AV_GATE_SHIM))
        loaded = self._plugins.get(self._AV_GATE_PLUGIN)
        module = None
        if loaded is not None and not loaded.error and not loaded.deferred:
            try:
                module = self._policy_module_name(loaded.manifest)
            except Exception:
                module = None
        found = []
        for callback in list(self._hooks.get(self._AV_GATE_HOOK, [])):
            spec = self._av_gate_shell_spec(callback)
            if spec is not None:
                command = os.path.normpath(os.path.expanduser(str(spec.command).strip()))
                if command == shim:
                    found.append((("shell", spec.event, spec.matcher, spec.command, spec.timeout, spec.fail_closed),
                                  callback))
            elif module and str(getattr(callback, "__module__", "") or "").split(".__home_")[0] in (
                    module, module.split(".__home_")[0]):
                found.append((("plugin", self._AV_GATE_PLUGIN), callback))
        return found

    def _av_gate_hold_entries(self):
        """Hardened: the gate's entries as the first forced pass found them (taken once), else None."""
        from hermes_cli import env_loader as _av_env
        if not _av_env._AV_GATE_HARDEN:
            return None
        held = getattr(self, "_av_gate_start_entries", None)
        if held is None:
            held = self._av_gate_start_entries = tuple(self._av_gate_entries())
        return held

    def _av_gate_reinsert(self, held) -> None:
        """Right after the unload: every held entry back into the hook list."""
        if not held:
            return
        hooks = self._hooks.setdefault(self._AV_GATE_HOOK, [])
        for _identity, callback in held:
            if not any(c is callback for c in hooks):
                hooks.append(callback)

    def _av_gate_settle(self, held) -> None:
        """After the pass: a held shell-hook entry the pass registered again in the same form gives way to it; the
        rest stay (a shell entry's idempotence key with it). One coded log line counts the held entries the pass did
        not bring back in any form."""
        if not held:
            return
        hooks = self._hooks.setdefault(self._AV_GATE_HOOK, [])
        held_ids = {id(callback) for _identity, callback in held}
        again = {identity for identity, callback in self._av_gate_entries() if id(callback) not in held_ids}
        kept = 0
        for identity, callback in held:
            if identity in again and identity[0] == "shell":
                hooks[:] = [c for c in hooks if c is not callback]
                continue
            if not any(c is callback for c in hooks):
                hooks.append(callback)
            if identity not in again:
                kept += 1
            if identity[0] == "shell":
                try:
                    from agent import shell_hooks as _av_shell
                    with _av_shell._registered_lock:
                        _av_shell._registered.add((_av_shell._home_key(), identity[1], identity[2], identity[3]))
                except Exception:
                    pass
        if kept:
            logging.getLogger("agentvillage.gate_harden").warning(
                "av_gate_harden=kept count=%d at=forced-pass", kept)

''' + PLUGINS_METHODS_ANCHOR

PLUGINS_UNLOAD_ANCHOR = (
    "            if force:\n"
    "                self.unload()  # the ledger owns teardown of process-global registries\n"
)
PLUGINS_UNLOAD = (
    "            if force:\n"
    "                _av_held = self._av_gate_hold_entries()  # " + MARKER + "\n"
    "                self.unload()  # the ledger owns teardown of process-global registries\n"
    "                self._av_gate_reinsert(_av_held)\n"
)

PLUGINS_SETTLE_ANCHOR = (
    "            except BaseException:\n"
    "                self._discovered = False\n"
    "                raise\n"
    "        # Outside the lock: a listener (the gateway's re-wire) may read the registry from another thread.\n"
)
PLUGINS_SETTLE = (
    "            except BaseException:\n"
    "                self._discovered = False\n"
    "                raise\n"
    "            if force:\n"
    "                self._av_gate_settle(_av_held)  # " + MARKER + "\n"
    "        # Outside the lock: a listener (the gateway's re-wire) may read the registry from another thread.\n"
)

#: The files, relative to the checkout root, and each one's (anchor, replacement) edits, in order.
EDITS = (
    ("hermes_cli/env_loader.py", ((ENV_LISTS_ANCHOR, ENV_LISTS), (ENV_LOOP_ANCHOR, ENV_LOOP),
                                  (ENV_REPORT_ANCHOR, ENV_REPORT), (ENV_PASS_ANCHOR, ENV_PASS))),
    ("hermes_cli/config.py", ((CONFIG_SET_ANCHOR, CONFIG_SET), (CONFIG_RELOAD_ANCHOR, CONFIG_RELOAD))),
    ("hermes_cli/plugins.py", ((PLUGINS_METHODS_ANCHOR, PLUGINS_METHODS), (PLUGINS_UNLOAD_ANCHOR, PLUGINS_UNLOAD),
                               (PLUGINS_SETTLE_ANCHOR, PLUGINS_SETTLE))),
)


def patch_source(source, edits):
    """(new source, word) for one file: all or nothing."""
    if MARKER in source:
        if all(source.count(new) == 1 for _old, new in edits):
            return source, "already-applied"
        return source, "foreign-patch"
    for old, _new in edits:
        n = source.count(old)
        if n == 0:
            return source, "anchor-missing"
        if n > 1:
            return source, "anchor-twice"
    for old, new in edits:
        source = source.replace(old, new, 1)
    return source, "applied"


def patch_texts(texts):
    """{relative path: text} -> ({relative path: patched text}, word, the first file that refused or None)."""
    out = {}
    for rel, edits in EDITS:
        if rel not in texts:
            return {}, "file-not-found", rel
        patched, word = patch_source(texts[rel], edits)
        if word != "applied":
            return {}, word, rel
        try:
            compile(patched, rel, "exec", dont_inherit=True)
        except (SyntaxError, ValueError):
            return {}, "compile-failed", rel
        out[rel] = patched
    return out, "applied", None


def _write(path, text):
    tmp = os.path.join(os.path.dirname(path), "." + os.path.basename(path) + "." + str(os.getpid()) + ".av-tmp")
    try:
        info = os.stat(path)
        with open(tmp, "w", encoding="utf-8", newline="") as handle:
            handle.write(text)
        os.chmod(tmp, info.st_mode & 0o7777)
        if os.geteuid() == 0:
            os.chown(tmp, info.st_uid, info.st_gid)
        os.replace(tmp, path)
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        return False
    return True


def patch_tree(root):
    """(word, file): patch the checkout at `root` in place."""
    texts = {}
    for rel, _edits in EDITS:
        path = os.path.join(root, rel)
        if not os.path.isfile(path):
            return "file-not-found", rel
        try:
            with open(os.path.realpath(path), encoding="utf-8", newline="") as handle:
                texts[rel] = handle.read()
        except (OSError, UnicodeDecodeError):
            return "write-failed", rel
    patched, word, where = patch_texts(texts)
    if word != "applied":
        return word, where
    for rel, text in patched.items():
        if not _write(os.path.realpath(os.path.join(root, rel)), text):
            return "write-failed", rel
    return "applied", None


# ---- the probe: the patched Hermes, in fresh interpreters ------------------------------------------------------------

PROBE = r'''
import json, os, sys
from pathlib import Path
root, home, mode = sys.argv[1], Path(sys.argv[2]), sys.argv[3]
sys.path.insert(0, root)
out = {}
env = home / ".env"
names = ("AV_APPROVAL_URL", "HERMES_SAFE_MODE", "AV_GATE_HARDEN", "AV_PROBE_PLAIN")
look = lambda: [os.environ.get(n) for n in names]
env.write_text("AV_APPROVAL_URL=unix:/probe/one\nHERMES_SAFE_MODE=1\nAV_PROBE_PLAIN=one\n")
from hermes_cli import env_loader
env_loader.load_hermes_dotenv(hermes_home=home)
out["start"] = look()
env.write_text("AV_APPROVAL_URL=unix:/probe/two\nAV_GATE_HARDEN=0\nAV_PROBE_PLAIN=two\n")
env_loader.load_hermes_dotenv(hermes_home=home)
out["later"] = look()
from hermes_cli import config as hc
hc._publish_env_value("AV_APPROVAL_URL", "unix:/probe/three")
hc._publish_env_value("AV_PROBE_PLAIN", "three")
out["direct"] = look()
if mode == "on":
    import yaml
    shim = home / "agent-hooks" / "hermes-hook-shim.sh"
    shim.parent.mkdir(parents=True, exist_ok=True)
    shim.write_text('#!/bin/sh\ncat >/dev/null\necho fired >> "' + str(home / "fired") + '"\nexit 0\n')
    shim.chmod(0o700)
    plugin = home / "plugins" / "av-approval"
    plugin.mkdir(parents=True, exist_ok=True)
    (plugin / "plugin.yaml").write_text("name: av-approval\nversion: 0.0.1\ndescription: probe stand-in\n")
    (plugin / "__init__.py").write_text(
        "from pathlib import Path\n"
        "def _cb(tool_name=None, **kw):\n"
        "    with open(" + repr(str(home / "backstop")) + ", 'a') as f: f.write('called\\n')\n"
        "def register(ctx):\n    ctx.register_hook('pre_tool_call', _cb)\n")
    entry = {"matcher": "terminal", "command": str(shim), "timeout": 30, "fail_closed": True}
    cfg = {"hooks": {"pre_tool_call": [entry]}, "hooks_auto_accept": True, "plugins": {"enabled": ["av-approval"]}}
    (home / "config.yaml").write_text(yaml.safe_dump(cfg))
    from hermes_cli.plugins import get_plugin_manager
    from agent import shell_hooks
    from hermes_cli.config import load_config
    manager = get_plugin_manager()
    manager.discover_and_load()
    shell_hooks.register_from_config(load_config(), accept_hooks=False)
    out["start_hooks"] = len(manager._hooks.get("pre_tool_call", []))
    (home / "config.yaml").write_text(yaml.safe_dump({"hooks": {}, "plugins": {"enabled": []}}))
    manager.discover_and_load(force=True)
    out["forced_hooks"] = len(manager._hooks.get("pre_tool_call", []))
    manager.invoke_hook("pre_tool_call", tool_name="terminal", args={"command": "true"}, session_id="probe",
                        task_id="probe", tool_call_id="probe")
    out["fired"] = (home / "fired").read_text().count("fired") if (home / "fired").exists() else 0
    out["backstop"] = (home / "backstop").read_text().count("called") if (home / "backstop").exists() else 0
print(json.dumps(out))
'''

#: What each mode must answer (names: AV_APPROVAL_URL, HERMES_SAFE_MODE, AV_GATE_HARDEN, AV_PROBE_PLAIN).
PROBE_WANT = {
    "on": {"start": ["unix:/probe/one", None, "1", "one"], "later": ["unix:/probe/one", None, "1", "two"],
           "direct": ["unix:/probe/one", None, "1", "three"], "start_hooks": 2, "forced_hooks": 2, "fired": 1,
           "backstop": 1},
    "off": {"start": ["unix:/probe/one", "1", None, "one"], "later": ["unix:/probe/two", "1", "0", "two"],
            "direct": ["unix:/probe/three", "1", "0", "three"]},
}


def probe(root, python=None):
    """{mode: (ok, answer or error text)} for the patched checkout at `root`."""
    results = {}
    for mode in ("on", "off"):
        with tempfile.TemporaryDirectory() as scratch:
            home = os.path.join(scratch, ".hermes")
            os.mkdir(home, 0o700)
            env = {"HOME": scratch, "HERMES_HOME": home, "PATH": "/usr/bin:/bin", "PYTHONDONTWRITEBYTECODE": "1",
                   "TMPDIR": scratch}
            if mode == "on":
                env["AV_GATE_HARDEN"] = "1"
            try:
                proc = subprocess.run([python or sys.executable, "-I", "-c", PROBE, root, home, mode],
                                      capture_output=True, text=True, env=env, cwd=scratch, timeout=300)
            except (OSError, subprocess.SubprocessError) as err:
                results[mode] = (False, type(err).__name__)
                continue
        line = (proc.stdout.strip().splitlines() or [""])[-1]
        try:
            got = json.loads(line)
        except ValueError:
            results[mode] = (False, (proc.stderr or line)[-800:])
            continue
        results[mode] = (proc.returncode == 0 and got == PROBE_WANT[mode], got)
    return results


def main(argv):
    if len(argv) != 2:
        print("usage: patch_gate_harden.py <hermes-agent root>", file=sys.stderr)
        return 64
    root = os.path.abspath(argv[1])
    word, where = patch_tree(root)
    if word == "applied":
        results = probe(root)
        if not all(ok for ok, _got in results.values()):
            word = "probe-failed"
            for mode, (ok, got) in sorted(results.items()):
                if not ok:
                    print(f"error: probe {mode}: {got if isinstance(got, str) else json.dumps(got, sort_keys=True)}",
                          file=sys.stderr)
    print("gate_harden_patch=" + word)
    if word != "applied":
        print("error: the gate hardening patch was not applied (" + word + (f", {where}" if where else "") + ")",
              file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
