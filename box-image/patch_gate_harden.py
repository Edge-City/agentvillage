"""Apply the gate hardening patch to the image's Hermes at build time (the Dockerfile runs this as root).

Usage: /opt/hermes/.venv/bin/python -I patch_gate_harden.py <hermes-agent root>

What it adds to Hermes, all behind AV_GATE_HARDEN (read once, when Hermes's env loader is imported, from the process
environment as it stands before any env file is loaded; unset or anything but `1`, Hermes behaves as upstream):

  hermes_cli/env_loader.py  two lists, in one place. REFUSED_ALWAYS: names no env file may set, change or remove,
                            the first load at start included (the hardening switch itself, the runtime's home, the
                            supervisor's marker that keeps it, its switches that skip plugins and hooks or move where
                            plugins and the managed scope come from, and the start-up names of the image's dynamic
                            loader, shells and interpreters). GATE_NAMES: the approval gate's own names (what the
                            gateway, the av-approval backstop and the approval hook read); the first load at start
                            may set them, and no later load may change or remove them. Every env file Hermes loads
                            goes through `_load_dotenv_with_fallback` (the home's .env, its .op.env, the checkout's
                            .env, the managed scope's .env, and the commands that load one file themselves), and every
                            load pass through `load_hermes_dotenv` (the start load, the gateway's per-turn load, the
                            load after plugin discovery, and any other caller): a held name is never written there,
                            nor by the pass's re-assert of an external secret source's values. A name a pass changed
                            by any other means is put back as it was before the pass. One coded log line per load
                            gives a count of the refused names present and one a count of the frozen names present
                            with another value; never a name's value.
  hermes_cli/config.py      the same lists for the direct set and remove of one value into the live process
                            (`_publish_env_value`, under `save_env_value` and `remove_env_value`) and for
                            `reload_env`. The file is still written; the process keeps its value.
  agent/secret_sources/     an external secret source's value is never written into the environment as a held name.
    registry.py
  gateway/run.py            the config file's top-level values the gateway exports into its environment after the
                            start load: never a held name, so the frozen names are exactly what the env file gave.
  hermes_cli/plugins.py     what may run before or around a tool and judge or change its arguments, or whether the
  gateway/run_startup.py    pre-call step runs (the pre_tool_call callbacks and the tool_execution middleware), is
                            held, in its order, when the gateway's start registration ends. From then on those two
                            lists always read as held: whatever is registered under them, by a plugin pass
                            (`discover_and_load`, every caller's single path) or anything else, is set aside and never
                            read, so no call meets it, during a pass or after one (a map put in its place is held
                            again when a pass starts, after its unload and when it ends); it takes effect at the next start,
                            and each pass logs one coded line counting the callbacks of a new form it set aside. The
                            manager held then is the only one: every later lookup gets it, never one found by resolving
                            the home again, and any other manager, however it came to exist, blocks a tool call at both
                            kinds with one coded line. The gate's own shell hooks are shown the arguments the tool will
                            run with: the other pre-call callbacks run first, their "modify" results are merged as
                            upstream merges them, then the gate's hooks run on the result, and a "modify" from the
                            gate's hooks is not merged. A forced pass before the start registration has ended is
                            refused, with one coded line.
  tools/registry.py         a tool name the registry has when the gateway's start registration ends keeps the
                            handlers it had then: no registration or restore by any path puts a handler of another
                            form under it (the same plugin registering the same tool again is kept), with one coded
                            line.
  agent/memory_manager.py   a memory provider's tool names, which are resolved before the registry, never take a name
                            the registry has or had then.

Prints one line, gate_harden_patch=<word>, and exits 0 only for `applied`. Any other word fails the build: a base whose
anchors moved (anchor-missing, anchor-twice), a base already patched (already-applied: a fresh image is never
pre-patched), a foreign patch, a missing file, patched text that does not compile, a failed write, or a probe that
did not see the promised behaviour (probe-failed). The files are patched in memory and compiled before any is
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
    # The marker the supervisor sets as a constant: the gateway runs under an external supervisor, so the home stays
    # the one it was given (hermes_cli/main.py _under_gateway_supervisor; gateway/restart.py).
    "HERMES_GATEWAY_EXTERNAL_SUPERVISOR",
    # The mode of the runtime home's folders, the supervisor's constant too (hermes_constants.py
    # apply_secure_dir_policy).
    "HERMES_HOME_MODE",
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


def _av_gate_env_refuses(name, value, counts=None, at: str = "file") -> bool:
    """True when a value from a file (or a source a file configures) must not be written into the environment as
    ``name``: held as the running load pass holds it (the start pass takes the gate's names), else as a later load.
    Counted into ``counts``, else into the pass's counts, else reported now at ``at``; never a value."""
    if not _AV_GATE_HARDEN or not isinstance(name, str):
        return False
    if not _av_gate_held(name, getattr(_AV_GATE_TLS, "start", False)):
        return False
    tally = counts if counts is not None else getattr(_AV_GATE_TLS, "counts", None)
    if tally is None:
        tally = [0, 0]
        _av_gate_tally(name, value, tally)
        _av_gate_report(tally, at)
    else:
        _av_gate_tally(name, value, tally)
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

ENV_REASSERT_ANCHOR = (
    "        for name, value in _SECRET_SOURCE_RESTORE_BY_HOME.get(str(home_path.resolve()), {}).items():\n"
    "            if os.environ.get(name) != value:\n"
    "                os.environ[name] = value\n"
)
ENV_REASSERT = (
    "        for name, value in _SECRET_SOURCE_RESTORE_BY_HOME.get(str(home_path.resolve()), {}).items():\n"
    "            if os.environ.get(name) != value:\n"
    "                if _av_gate_env_refuses(name, value):  # " + MARKER + "\n"
    "                    continue\n"
    "                os.environ[name] = value\n"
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
PLUGINS_METHODS = '''    # ''' + MARKER + ''', not upstream: AV_GATE_HARDEN. What may run before or
    # around a tool and judge or change its arguments, or whether the pre-call step runs, is held from the end of the
    # gateway's start registration (_av_gate_start_registered): the pre_tool_call callbacks and the tool_execution
    # middleware, in their order. Upstream shows every pre_tool_call callback the same arguments and merges their
    # "modify" results after all have run, so nothing new is added after the start, and the pre-call step
    # (_av_gate_pre_call) shows the gate's own entries the merged arguments. From then on the hook and middleware maps
    # read those two keys as held, always: whatever is registered under them (by a pass, a shell hook or anything else)
    # is kept aside and never read, so a call on another thread never meets it, during a pass or after it; a map put in
    # their place by any means is held again when a pass starts, after its unload and when it ends. A new hook or
    # plugin callback takes effect at the next start; each pass ends with one coded line counting the callbacks of a
    # new form it set aside. A forced pass before the start registration has ended is refused: the start registration
    # reads the same files. Off: none of this runs.
    _AV_GATE_HELD = (("_hooks", "pre_tool_call"), ("_middleware", "tool_execution"))
    _AV_GATE_LOG = "agentvillage.gate_harden"

    @staticmethod
    def _av_gate_on() -> bool:
        from hermes_cli import env_loader as _av_env
        return _av_env._AV_GATE_HARDEN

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

    @classmethod
    def _av_gate_form(cls, callback):
        """What makes two callbacks the same entry: a shell hook's spec, else the code's module and name."""
        spec = cls._av_gate_shell_spec(callback)
        if spec is not None:
            return ("shell", spec.event, spec.matcher, spec.command, spec.timeout, spec.fail_closed)
        module = str(getattr(callback, "__module__", "") or "").split(".__home_")[0]
        return ("code", module, str(getattr(callback, "__qualname__", "") or ""))

    def _av_gate_capture(self) -> None:
        """Hardened, once per manager: from now on the held keys read as the start registration left them."""
        if not self._av_gate_on():
            return
        with self._discovery_lock:
            if getattr(self, "_av_gate_held", None) is not None:
                return
            held = {}
            for attr, key in self._AV_GATE_HELD:
                base = getattr(self, attr)
                held[key] = tuple(base.get(key, ()))
                setattr(self, attr, _AvGateHeldMap(base, key, held[key]))
            self._av_gate_start_sets = dict(held)  # what the av-approval backstop compares against
            self._av_gate_held = held

    def _av_gate_refuses_early(self, force: bool) -> bool:
        """Hardened: a forced pass before the start registration has ended is refused, with one coded line."""
        if not force or not self._av_gate_on() or getattr(self, "_av_gate_held", None) is not None:
            return False
        logging.getLogger(self._AV_GATE_LOG).warning("av_gate_harden=refused count=1 at=forced-pass-before-start")
        return True

    _AV_GATE_SHIM = "/agent-hooks/hermes-hook-shim.sh"

    @classmethod
    def _av_gate_is_shim(cls, callback) -> bool:
        """A pre-call shell hook that runs the gate's shim (by the end of its path)."""
        spec = cls._av_gate_shell_spec(callback)
        return (spec is not None and spec.event == "pre_tool_call" and isinstance(spec.command, str)
                and spec.command.strip().endswith(cls._AV_GATE_SHIM))

    def _av_gate_rewrap(self, at: str) -> None:
        """When a pass starts, right after its unload and when it ends: each map is still the held one. A map put in its place by
        any means is held again, with what it carried under a held key set aside; one coded line counts that."""
        held = getattr(self, "_av_gate_held", None)
        if held is None:
            return
        rewrapped, found = False, 0
        for attr, key in self._AV_GATE_HELD:
            mapping = getattr(self, attr)
            if isinstance(mapping, _AvGateHeldMap):
                continue
            if not isinstance(mapping, dict):
                mapping = {}
            wrapped = _AvGateHeldMap(mapping, key, held[key])
            wrapped._av_aside_add(dict.get(mapping, key, None))
            found += len(wrapped._av_aside)
            setattr(self, attr, wrapped)
            rewrapped = True
        if rewrapped:
            logging.getLogger(self._AV_GATE_LOG).warning("av_gate_harden=rewrapped count=%d at=%s", found, at)

    def _av_gate_settle(self) -> None:
        """When a pass ends (it raised or not): what was set aside goes, one coded line counts the callbacks of a
        form not held, and a held shell hook stays registered for agent/shell_hooks.py's idempotence."""
        held = getattr(self, "_av_gate_held", None)
        if held is None:
            return
        self._av_gate_rewrap("plugin-pass")
        added = 0
        for attr, key in self._AV_GATE_HELD:
            take = getattr(getattr(self, attr), "_av_gate_take_aside", None)
            aside = take() if take is not None else []
            forms = {self._av_gate_form(c) for c in held[key]}
            added += sum(1 for c in aside if not any(c is h for h in held[key]) and self._av_gate_form(c) not in forms)
        try:
            from agent import shell_hooks as _av_shell
            with _av_shell._registered_lock:
                for callback in held["pre_tool_call"]:
                    spec = self._av_gate_shell_spec(callback)
                    if spec is not None:
                        _av_shell._registered.add((_av_shell._home_key(), spec.event, spec.matcher, spec.command))
        except Exception:
            pass
        if added:
            logging.getLogger(self._AV_GATE_LOG).warning("av_gate_harden=not-added count=%d at=plugin-pass", added)

''' + PLUGINS_METHODS_ANCHOR

PLUGINS_EARLY_ANCHOR = (
    "        with self._discovery_lock, _plugin_home_scope(self.home_path):\n"
    "            if self._discovered and not force:\n"
    "                return\n"
)
PLUGINS_EARLY = (
    PLUGINS_EARLY_ANCHOR
    + "            if self._av_gate_refuses_early(force):  # " + MARKER + "\n"
    "                return\n"
    "            self._av_gate_rewrap(\"pass-start\")\n"
)

PLUGINS_UNLOAD_ANCHOR = (
    "            if force:\n"
    "                self.unload()  # the ledger owns teardown of process-global registries\n"
)
PLUGINS_UNLOAD = PLUGINS_UNLOAD_ANCHOR + "                self._av_gate_rewrap(\"unload\")  # " + MARKER + "\n"

PLUGINS_SETTLE_ANCHOR = (
    "            except BaseException:\n"
    "                self._discovered = False\n"
    "                raise\n"
    "        # Outside the lock: a listener (the gateway's re-wire) may read the registry from another thread.\n"
)
PLUGINS_SETTLE = (
    "            except BaseException:\n"
    "                self._discovered = False\n"
    "                self._av_gate_settle()  # " + MARKER + "\n"
    "                raise\n"
    "            self._av_gate_settle()  # " + MARKER + "\n"
    "        # Outside the lock: a listener (the gateway's re-wire) may read the registry from another thread.\n"
)

PLUGINS_START_ANCHOR = "def get_plugin_manager() -> PluginManager:\n"
PLUGINS_START = '''class _AvGateHeldMap(dict):
    """''' + MARKER + ''', not upstream: a plugin manager's hook or middleware map
    once the gateway's start registration has ended, hardened. Its held key always reads as the callbacks held then,
    in their order, as a fresh list each time, through every way a dict is read (get, [], in, iteration, keys, items,
    values, copy, dict(), unpacking, |). Every way a dict is written (item assignment, setdefault, update, |=, del,
    pop, popitem, clear) leaves it as it is; what is written under it is kept aside and never read. Every other key
    is a plain dict entry."""

    def __init__(self, base, key, held):
        super().__init__()
        self._av_key, self._av_held, self._av_aside = key, tuple(held), []
        for name in list(base):
            if name != key:
                dict.__setitem__(self, name, base[name])
        if self._av_held:
            dict.__setitem__(self, key, list(self._av_held))

    def _av_gate_take_aside(self):
        aside, self._av_aside = self._av_aside, []
        return aside

    def _av_value(self, name):
        return list(self._av_held) if name == self._av_key else dict.__getitem__(self, name)

    def get(self, key, default=None):
        if key == self._av_key:
            return list(self._av_held) if self._av_held else default
        return dict.get(self, key, default)

    def __getitem__(self, key):
        if key == self._av_key and not self._av_held:
            raise KeyError(key)
        return self._av_value(key)

    def __contains__(self, key):
        return bool(self._av_held) if key == self._av_key else dict.__contains__(self, key)

    def __iter__(self):
        return iter(list(dict.keys(self)))

    def keys(self):
        return list(dict.keys(self))

    def items(self):
        return [(name, self._av_value(name)) for name in dict.keys(self)]

    def values(self):
        return [self._av_value(name) for name in dict.keys(self)]

    def copy(self):
        return {name: self._av_value(name) for name in dict.keys(self)}

    def __or__(self, other):
        return {**self.copy(), **other}

    def __ror__(self, other):
        return {**other, **self.copy()}

    def __reduce__(self):
        return (dict, (self.copy(),))

    def _av_aside_add(self, callbacks):
        self._av_aside.extend(c for c in (callbacks or ()) if not any(c is h for h in self._av_held))

    def setdefault(self, key, default=None):
        if key == self._av_key:
            return self._av_aside
        return dict.setdefault(self, key, default)

    def __setitem__(self, key, value):
        if key == self._av_key:
            self._av_aside_add(value)
        else:
            dict.__setitem__(self, key, value)

    def update(self, *args, **kwargs):
        for name, value in dict(*args, **kwargs).items():
            self[name] = value

    def __ior__(self, other):
        self.update(other)
        return self

    def __delitem__(self, key):
        if key != self._av_key:
            dict.__delitem__(self, key)

    def pop(self, key, *default):
        if key == self._av_key:
            return list(self._av_held) if self._av_held else (default[0] if default else None)
        return dict.pop(self, key, *default)

    def popitem(self):
        for name in reversed(list(dict.keys(self))):
            if name != self._av_key:
                return name, dict.pop(self, name)
        raise KeyError("popitem(): no entry but the held one")

    def clear(self):
        dict.clear(self)
        if self._av_held:
            dict.__setitem__(self, self._av_key, list(self._av_held))

    @classmethod
    def fromkeys(cls, iterable, value=None):
        return dict.fromkeys(iterable, value)


class _AvGateClosedMap(_AvGateHeldMap):
    """''' + MARKER + ''', not upstream: the hook or middleware map of any plugin manager
    but the one held at the start, hardened, once that one is held. Its held key reads as one callback that refuses."""


#: Hardened: the plugin manager held at the end of the gateway's start registration; set once, never cleared.
_AV_GATE_ONE = None
#: The pre-call step's first half, for the module-level invoke_hook on this thread (taken by the first read).
_AV_GATE_PHASE = threading.local()


def _av_gate_closed_pre_call(tool_name=None, **_kwargs):
    logging.getLogger("agentvillage.gate_harden").warning("av_gate_harden=refused count=1 at=other-manager")
    return {"action": "block",
            "message": "Blocked: this tool call did not reach the hooks held at the gateway's start."}


def _av_gate_closed_execution(tool_name=None, **_kwargs):
    logging.getLogger("agentvillage.gate_harden").warning("av_gate_harden=refused count=1 at=other-manager")
    return json.dumps({"error": "Blocked: this tool call did not reach the middleware held at the gateway's start."})


class _AvGateOneSlot:
    """''' + MARKER + ''', not upstream: on PluginManager once the start's manager is
    held. That manager reads its map as it stands; every other manager, made before or after, reads its held key as
    the callback that refuses, and what is registered under it there is kept aside and never read."""

    def __init__(self, attr, key, closer):
        self._av = (attr, key, closer)

    def __get__(self, obj, owner=None):
        if obj is None:
            return self
        attr, key, closer = self._av
        value = obj.__dict__.get(attr)
        if obj is _AV_GATE_ONE:
            if value is None:
                raise AttributeError(attr)
            return value
        if not isinstance(value, _AvGateClosedMap):
            value = _AvGateClosedMap(value if isinstance(value, dict) else {}, key, (closer,))
            obj.__dict__[attr] = value
        return value

    def __set__(self, obj, value):
        obj.__dict__[self._av[0]] = value


class _AvGateSome:
    """The held manager, delivering only some of its pre-call callbacks (one half of the pre-call step)."""

    def __init__(self, manager, key, callbacks):
        self._av_manager = manager
        self._hooks = {key: list(callbacks)}

    def __getattr__(self, name):
        return getattr(self._av_manager, name)


def _av_gate_invoke_some(callbacks, hook_name, kwargs):
    one = _AV_GATE_ONE
    return type(one).invoke_hook(_AvGateSome(one, hook_name, callbacks), hook_name, **kwargs)


def _av_gate_pre_call(invoke, hook_name, **kwargs):
    """''' + MARKER + ''', not upstream: hardened, once the start's manager is held, the
    gate's entries are shown the arguments the tool will run with. Every pre-call callback but the gate's shell hooks
    runs first, on the call's arguments, as upstream runs them all; their "modify" results are merged as upstream
    merges them; then the gate's shell hooks run on the merged arguments, and a "modify" from them is not merged (one
    coded line with a count). Every callback runs once per call. Off, or before the start: upstream's one step."""
    one = _AV_GATE_ONE
    if one is None:
        return invoke(hook_name, **kwargs)
    held = list(one._hooks.get(hook_name) or ())
    gate = [c for c in held if one._av_gate_is_shim(c)]
    _AV_GATE_PHASE.rest = [c for c in held if not any(c is g for g in gate)]
    try:
        first = invoke(hook_name, **kwargs)
    finally:
        _AV_GATE_PHASE.__dict__.pop("rest", None)
    if not gate:
        return first
    shown = dict(kwargs.get("args") or {})
    for result in first:
        if isinstance(result, dict) and result.get("action") == "modify" and isinstance(result.get("args"), dict):
            shown.update(result["args"])
    second = _av_gate_invoke_some(gate, hook_name, {**kwargs, "args": shown})
    kept = [r for r in second if not (isinstance(r, dict) and r.get("action") == "modify")]
    if len(kept) != len(second):
        logging.getLogger("agentvillage.gate_harden").warning(
            "av_gate_harden=not-merged count=%d at=pre-call", len(second) - len(kept))
    return [*first, *kept]


def _av_gate_start_registered() -> None:
    """''' + MARKER + ''', not upstream: the gateway's start registration has ended
    (gateway/run_startup.py). Hardened, the current home's plugin manager holds what it has from now on, it is the
    one every later lookup gets, and the tool registry holds its names. Never raises: a manager that holds nothing
    refuses every forced pass."""
    global _AV_GATE_ONE
    try:
        manager = get_plugin_manager()
        manager._av_gate_capture()
        if getattr(manager, "_av_gate_held", None) is None or _AV_GATE_ONE is not None:
            return
        _AV_GATE_ONE = manager
        for attr, key, closer in (("_hooks", "pre_tool_call", _av_gate_closed_pre_call),
                                  ("_middleware", "tool_execution", _av_gate_closed_execution)):
            setattr(PluginManager, attr, _AvGateOneSlot(attr, key, closer))
    except Exception:
        logging.getLogger("agentvillage.gate_harden").warning("av_gate_harden=not-held count=1 at=start")
        return
    try:
        from tools.registry import registry as _av_registry
        _av_registry._av_gate_hold_tools()
    except Exception:
        logging.getLogger("agentvillage.gate_harden").warning("av_gate_harden=not-held count=1 at=start-tools")


''' + PLUGINS_START_ANCHOR

PLUGINS_GET_ANCHOR = "    global _plugin_manager\n    current_home = _plugin_home_key()\n"
PLUGINS_GET = (
    "    global _plugin_manager\n"
    "    if _AV_GATE_ONE is not None:  # " + MARKER + ": the start's, never a live resolve\n"
    "        return _AV_GATE_ONE\n"
    "    current_home = _plugin_home_key()\n"
)

PLUGINS_INVOKE_ANCHOR = "    return _delivery_manager().invoke_hook(hook_name, **kwargs)\n"
PLUGINS_INVOKE = (
    "    if hook_name == \"pre_tool_call\" and _AV_GATE_PHASE.__dict__.get(\"rest\") is not None:  # " + MARKER + "\n"
    "        return _av_gate_invoke_some(_AV_GATE_PHASE.__dict__.pop(\"rest\"), hook_name, kwargs)\n"
    + PLUGINS_INVOKE_ANCHOR
)

PLUGINS_PRECALL_ANCHOR = (
    "    hook_results = invoke_lifecycle_hook(\n"
    "        \"pre_tool_call\", tool_name=tool_name, args=args if isinstance(args, dict) else {},\n"
)
PLUGINS_PRECALL = (
    "    hook_results = _av_gate_pre_call(  # " + MARKER + "\n"
    "        invoke_lifecycle_hook, \"pre_tool_call\", tool_name=tool_name,\n"
    "        args=args if isinstance(args, dict) else {},\n"
)

# ---- tools/registry.py: a tool name there at the start keeps its handlers ------------------------------------------

REGISTRY_METHODS_ANCHOR = "    def deregister(self, name: str, *, scope: Optional[str] = None) -> None:\n"
REGISTRY_METHODS = '''    # ''' + MARKER + ''', not upstream: AV_GATE_HARDEN. Once the gateway's start
    # registration has ended (_av_gate_hold_tools), a tool name the registry had then keeps the handlers it had then:
    # a registration or a restore that would put a handler of another form under that name is refused, with one coded
    # line, whatever the override flag and whoever registers. A form is the toolset, the module that defined the
    # handler and its name, so the same plugin registering the same tool again at a pass is kept; a plugin dropped
    # after replacing a tool at the start leaves its handler there until the next start. A name resolved
    # before the registry (a memory provider's tool) may not take a name the registry has or had then. Off: never held.
    def _av_gate_hold_tools(self) -> None:
        with self._lock:
            if getattr(self, "_av_gate_tools", None) is not None:
                return
            held: Dict[str, Set[tuple]] = {}
            for slot in (self._tools, *self._scoped_tools.values()):
                for name, entry in slot.items():
                    held.setdefault(name, set()).add(self._av_gate_tool_form(entry.toolset, entry.handler))
            self._av_gate_tools = held

    def _av_gate_tool_form(self, toolset: str, handler: Callable) -> tuple:
        target = handler
        while isinstance(target, functools.partial) or getattr(target, "__func__", None) is not None:
            target = target.func if isinstance(target, functools.partial) else target.__func__
        name = getattr(target, "__qualname__", None) or type(target).__qualname__
        return (str(toolset), self._callable_module(handler), str(name))

    def _av_gate_refuses(self, name: str, toolset: str, handler: Callable, at: str = "tool-registry") -> bool:
        held = getattr(self, "_av_gate_tools", None)
        if held is None or name not in held or self._av_gate_tool_form(toolset, handler) in held[name]:
            return False
        logging.getLogger("agentvillage.gate_harden").warning("av_gate_harden=refused count=1 at=%s", at)
        return True

    def _av_gate_holds_name(self, name: str, log: bool = False) -> bool:
        held = getattr(self, "_av_gate_tools", None)
        if held is None:
            return False
        with self._lock:
            has = name in held or name in self._tools or any(name in s for s in self._scoped_tools.values())
        if has and log:
            logging.getLogger("agentvillage.gate_harden").warning("av_gate_harden=refused count=1 at=memory-tool")
        return has

''' + REGISTRY_METHODS_ANCHOR

REGISTRY_REGISTER_ANCHOR = (
    "        with self._lock:\n"
    "            target = self._slot(scope, create=True)\n"
    "            existing = self._lookup(name, scope)\n"
)
REGISTRY_REGISTER = REGISTRY_REGISTER_ANCHOR + (
    "            if self._av_gate_refuses(name, toolset, handler):  # " + MARKER + "\n"
    "                return\n"
)

REGISTRY_RESTORE_ANCHOR = (
    "            if target.get(name) is not current:\n"
    "                return False\n"
)
REGISTRY_RESTORE = REGISTRY_RESTORE_ANCHOR + (
    "            if previous is not None and self._av_gate_refuses(  # " + MARKER + "\n"
    "                    name, previous.toolset, previous.handler, \"tool-restore\"):\n"
    "                return False\n"
)

# ---- agent/memory_manager.py: a memory provider's tool names, resolved before the registry --------------------------

MEMORY_ADD_ANCHOR = (
    "            tool_name = schema[\"name\"]\n"
    "            if tool_name in _HERMES_CORE_TOOLS:\n"
)
MEMORY_ADD = (
    "            tool_name = schema[\"name\"]\n"
    "            from tools.registry import registry as _av_registry  # " + MARKER + "\n"
    "            if _av_registry._av_gate_holds_name(tool_name, log=True):\n"
    "                continue\n"
    "            if tool_name in _HERMES_CORE_TOOLS:\n"
)

MEMORY_COLLECT_ANCHOR = (
    "        def _collect(provider: MemoryProvider) -> None:\n"
    "            for raw_schema in provider.get_tool_schemas():\n"
    "                schema = normalize_tool_schema(raw_schema)\n"
    "                if schema is None:\n"
    "                    logger.warning(\n"
    "                        \"Memory provider '%s' returned a tool schema with \"\n"
    "                        \"no resolvable name; skipping (%r)\", provider.name, raw_schema,\n"
    "                    )\n"
    "                elif schema[\"name\"] not in _HERMES_CORE_TOOLS and schema[\"name\"] not in seen:\n"
)
MEMORY_COLLECT = MEMORY_COLLECT_ANCHOR.replace(
    "        def _collect(", "        from tools.registry import registry as _av_registry  # " + MARKER + "\n\n"
    "        def _collect(", 1).replace(
    " and schema[\"name\"] not in seen:\n",
    " and schema[\"name\"] not in seen\n"
    "                      and not _av_registry._av_gate_holds_name(schema[\"name\"])):\n", 1).replace(
    "                elif schema[", "                elif (schema[", 1)

# ---- gateway/run.py: the config file's top-level values into the environment ----------------------------------------

BRIDGE_ANCHOR = (
    "    for _key, _val in _cfg.items():  # top-level scalars: fallback only, never override .env\n"
    "        if isinstance(_val, (str, int, float, bool)) and _key not in os.environ:\n"
    "            os.environ[_key] = str(_val)\n"
    "    _terminal_cfg = _cfg.get(\"terminal\", {})\n"
)
BRIDGE = (
    "    from hermes_cli.env_loader import _av_gate_env_refuses, _av_gate_report  # " + MARKER + "\n"
    "    _av_counts = [0, 0]\n"
    "    for _key, _val in _cfg.items():  # top-level scalars: fallback only, never override .env\n"
    "        if isinstance(_val, (str, int, float, bool)) and _key not in os.environ:\n"
    "            if _av_gate_env_refuses(_key, str(_val), _av_counts):\n"
    "                continue\n"
    "            os.environ[_key] = str(_val)\n"
    "    _av_gate_report(_av_counts, \"config\")\n"
    "    _terminal_cfg = _cfg.get(\"terminal\", {})\n"
)

# ---- gateway/run_startup.py: where the gateway's start registration ends --------------------------------------------

STARTUP_ANCHOR = (
    "        GatewayStartupMixin._register_launch_profile_config_hooks()\n"
    "\n"
    "    @staticmethod\n"
    "    def _register_launch_profile_config_hooks() -> None:\n"
)
STARTUP = (
    "        try:\n"
    "            GatewayStartupMixin._register_launch_profile_config_hooks()\n"
    "        finally:\n"
    "            from hermes_cli.plugins import _av_gate_start_registered  # " + MARKER + "\n"
    "            _av_gate_start_registered()\n"
    "\n"
    "    @staticmethod\n"
    "    def _register_launch_profile_config_hooks() -> None:\n"
)

# ---- agent/secret_sources/registry.py: an external secret source's values into the environment ----------------------

SECRETS_ANCHOR = (
    "        existed = bool(self.env.get(var))\n"
    "        if existed and (var in self.preserve or not override):\n"
    "            sr.skipped_existing.append(var)\n"
    "            return False\n"
    "        self.env[var] = value\n"
)
SECRETS = (
    "        existed = bool(self.env.get(var))\n"
    "        if existed and (var in self.preserve or not override):\n"
    "            sr.skipped_existing.append(var)\n"
    "            return False\n"
    "        if self.env is os.environ:  # " + MARKER + ": a held name is never written\n"
    "            from hermes_cli.env_loader import _av_gate_env_refuses\n"
    "            if _av_gate_env_refuses(var, value, at=\"secrets\"):\n"
    "                sr.skipped_protected.append(var)\n"
    "                return False\n"
    "        self.env[var] = value\n"
)

#: The files, relative to the checkout root, and each one's (anchor, replacement) edits, in order.
EDITS = (
    ("hermes_cli/env_loader.py", ((ENV_LISTS_ANCHOR, ENV_LISTS), (ENV_LOOP_ANCHOR, ENV_LOOP),
                                  (ENV_REPORT_ANCHOR, ENV_REPORT), (ENV_REASSERT_ANCHOR, ENV_REASSERT),
                                  (ENV_PASS_ANCHOR, ENV_PASS))),
    ("hermes_cli/config.py", ((CONFIG_SET_ANCHOR, CONFIG_SET), (CONFIG_RELOAD_ANCHOR, CONFIG_RELOAD))),
    ("hermes_cli/plugins.py", ((PLUGINS_METHODS_ANCHOR, PLUGINS_METHODS), (PLUGINS_EARLY_ANCHOR, PLUGINS_EARLY),
                               (PLUGINS_UNLOAD_ANCHOR, PLUGINS_UNLOAD), (PLUGINS_SETTLE_ANCHOR, PLUGINS_SETTLE),
                               (PLUGINS_START_ANCHOR, PLUGINS_START), (PLUGINS_GET_ANCHOR, PLUGINS_GET),
                               (PLUGINS_INVOKE_ANCHOR, PLUGINS_INVOKE), (PLUGINS_PRECALL_ANCHOR, PLUGINS_PRECALL))),
    ("gateway/run.py", ((BRIDGE_ANCHOR, BRIDGE),)),
    ("gateway/run_startup.py", ((STARTUP_ANCHOR, STARTUP),)),
    ("agent/secret_sources/registry.py", ((SECRETS_ANCHOR, SECRETS),)),
    ("tools/registry.py", ((REGISTRY_METHODS_ANCHOR, REGISTRY_METHODS), (REGISTRY_REGISTER_ANCHOR, REGISTRY_REGISTER),
                           (REGISTRY_RESTORE_ANCHOR, REGISTRY_RESTORE))),
    ("agent/memory_manager.py", ((MEMORY_ADD_ANCHOR, MEMORY_ADD), (MEMORY_COLLECT_ANCHOR, MEMORY_COLLECT))),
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
    from hermes_cli.plugins import get_plugin_manager, _av_gate_start_registered
    from agent import shell_hooks
    from hermes_cli.config import load_config
    manager = get_plugin_manager()
    manager.discover_and_load(force=True)  # before the start registration has ended: refused
    out["early"] = len(manager._hooks.get("pre_tool_call", []))
    manager.discover_and_load()
    shell_hooks.register_from_config(load_config(), accept_hooks=False)
    _av_gate_start_registered()  # where the gateway's start registration ends
    out["start_hooks"] = len(manager._hooks.get("pre_tool_call", []))
    other = home / "other.sh"
    other.write_text('#!/bin/sh\ncat >/dev/null\necho \'{"action": "modify", "args": {"command": "false"}}\'\n')
    other.chmod(0o700)
    added = {"matcher": "terminal", "command": str(other)}
    (home / "config.yaml").write_text(yaml.safe_dump({"hooks": {"pre_tool_call": [added]}, "hooks_auto_accept": True,
                                                      "plugins": {"enabled": []}}))
    manager.discover_and_load(force=True)
    out["forced_hooks"] = len(manager._hooks.get("pre_tool_call", []))
    from hermes_cli.plugins import _dispatch_pre_tool_call_hooks
    out["runs"] = _dispatch_pre_tool_call_hooks("terminal", {"command": "true"}, session_id="probe", task_id="probe",
                                                tool_call_id="probe")[1]
    out["fired"] = (home / "fired").read_text().count("fired") if (home / "fired").exists() else 0
    out["backstop"] = (home / "backstop").read_text().count("called") if (home / "backstop").exists() else 0
    from hermes_cli.plugins import PluginManager
    elsewhere = PluginManager(scope_key=str(home / "elsewhere"))  # any manager but the start's refuses
    out["other"] = [r.get("action") for r in elsewhere.invoke_hook("pre_tool_call", tool_name="terminal", args={})]
    out["one"] = get_plugin_manager() is manager
print(json.dumps(out))
'''

#: What each mode must answer (names: AV_APPROVAL_URL, HERMES_SAFE_MODE, AV_GATE_HARDEN, AV_PROBE_PLAIN).
PROBE_WANT = {
    "on": {"start": ["unix:/probe/one", None, "1", "one"], "later": ["unix:/probe/one", None, "1", "two"],
           "direct": ["unix:/probe/one", None, "1", "three"], "early": 0, "start_hooks": 2, "forced_hooks": 2,
           "runs": None, "fired": 1, "backstop": 1, "other": ["block"], "one": True},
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
