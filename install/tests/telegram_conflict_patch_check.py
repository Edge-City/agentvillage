"""The Telegram conflict patch's logic, run on a fake bot (install/tests/telegram_conflict_patch.test.ts runs this).

Usage: python3 -I telegram_conflict_patch_check.py <upstream excerpt> <patched excerpt>

Both files are the Hermes adapter excerpt (fixtures/hermes_telegram_adapter.v2026.9.24.py.fixture), before and after
install/hermes_runtime_patches.ts patched it. Each is executed with stand-ins for the adapter module's globals, and
the real `_handle_polling_conflict` is driven once per scenario on a fake adapter and bot, with the retry sleep made
instant. The fake bot records any getWebhookInfo or deleteWebhook call: the handler itself makes none
(python-telegram-bot deletes a webhook inside the restart, which is faked here). Prints one JSON object (scenario ->
what the restart was given and which bot calls were made) and exits 0 when every rule holds, 1 with the failures
listed otherwise. Standard library only (run with -I).
"""

import asyncio
import json
import logging
import os
import sys

logging.disable(logging.CRITICAL)


class Conflict(Exception):
    """telegram.error.Conflict's name: what the adapter's classifier keys on."""


class _FastAsyncio:
    """`asyncio` for the excerpt: the retry delay is recorded, not slept."""

    def __init__(self, trace):
        self._trace = trace

    def __getattr__(self, name):
        return getattr(asyncio, name)

    async def sleep(self, delay, *args, **kwargs):
        self._trace.append(("sleep", delay))


class _PollingLifecycleAbort(RuntimeError):
    pass


async def _await_with_thread_deadline(awaitable, timeout, **_kwargs):
    # The real helper bounds by wall time; here the bound is short so a hanging call ends the scenario quickly.
    return await asyncio.wait_for(awaitable, min(float(timeout), 0.2))


def load_adapter(path, trace):
    namespace = {
        "__name__": "excerpt",
        "asyncio": _FastAsyncio(trace),
        "os": os,
        "logger": logging.getLogger("excerpt"),
        "BasePlatformAdapter": object,
        "_await_with_thread_deadline": _await_with_thread_deadline,
        "_redact_telegram_error_text": str,
        "_PollingLifecycleAbort": _PollingLifecycleAbort,
        "_UPDATER_START_TIMEOUT": 30.0,
    }
    with open(path, encoding="utf-8") as handle:
        exec(compile(handle.read(), path, "exec"), namespace)
    return namespace["TelegramAdapter"]


class WebhookInfo:
    def __init__(self, url):
        self.url = url


class FakeBot:
    """`info`: "set" (a webhook URL), "none" (empty URL), "raise", "hang". `delete`: "ok", "raise", "network"."""

    def __init__(self, trace, info, delete="ok"):
        self._trace, self._info, self._delete = trace, info, delete

    async def get_webhook_info(self):
        self._trace.append(("get_webhook_info",))
        if self._info == "raise":
            raise RuntimeError("Bad Gateway")
        if self._info == "hang":
            await asyncio.sleep(30)
        return WebhookInfo("https://cp.example/nap-receiver/bell/abc" if self._info == "set" else "")

    async def delete_webhook(self, *, drop_pending_updates):
        self._trace.append(("delete_webhook", drop_pending_updates))
        if self._delete == "raise":
            raise RuntimeError("Unauthorized")
        if self._delete == "network":
            raise OSError("connection reset")
        return True


def make_fake(adapter_class, trace, bot):
    class Fake(adapter_class):
        def __init__(self):
            self.name = "telegram"
            self._bot = bot
            self._app = object()
            self._teardown_started = False
            self.has_fatal_error = False
            self.fatal_error_code = None
            self._polling_conflict_count = 0
            self._polling_generation = 0
            self._polling_conflict_recovery_generation = None
            self._polling_error_callback_ref = None
            self._send_path_degraded = False

        async def _stop_updater_or_go_fatal(self, app, reason):
            trace.append(("stop_updater", reason))
            return True

        async def _drain_polling_connections(self):
            trace.append(("drain",))

        async def _start_polling_once(self, app, *, drop_pending_updates, error_callback):
            trace.append(("start_polling", drop_pending_updates))
            return (1, None)

        def _restart_polling_in_task(self, coro):
            coro.close()
            trace.append(("restart_in_task",))

        def _set_fatal_error(self, *args, **kwargs):
            trace.append(("fatal",))

        def _looks_like_network_error(self, error):
            return isinstance(error, OSError)

    return Fake()


def run(path, sleep_value, info, delete="ok"):
    trace = []
    if sleep_value is None:
        os.environ.pop("AV_SLEEP_MODE", None)
    else:
        os.environ["AV_SLEEP_MODE"] = sleep_value
    adapter = make_fake(load_adapter(path, trace), trace, FakeBot(trace, info, delete))
    asyncio.run(adapter._handle_polling_conflict(Conflict("Conflict: can't use getUpdates method while webhook is active")))
    starts = [step[1] for step in trace if step[0] == "start_polling"]
    bot_calls = [list(step) for step in trace if step[0] in ("get_webhook_info", "delete_webhook")]
    return {"starts": starts, "bot": bot_calls, "trace": [list(step) for step in trace]}


def main(argv):
    upstream, patched = argv[1], argv[2]
    results = {}
    failures = []

    def check(name, got, want_starts, want_bot):
        results[name] = got
        if got["starts"] != want_starts or got["bot"] != want_bot:
            failures.append(f"{name}: starts {got['starts']} bot {got['bot']}; want {want_starts} {want_bot}")

    # Rule 1: sleep mode on -> the restart keeps the queue (False), webhook set or not, and no bot call is made here
    # (PTB's own bootstrap deletes a webhook at the restart; upstream PR #150983).
    for value in ("1", " TRUE ", "on", "yes"):
        for info in ("set", "none"):
            check(f"sleep-on-{value.strip().lower()}-webhook-{info}", run(patched, value, info), [False], [])
    # Rule 2: sleep mode off -> True and no bot call, with the same steps as the pinned upstream handler.
    for label, value in (("unset", None), ("blank", ""), ("zero", "0"), ("false", "false"), ("word", "sleep")):
        name = f"sleep-off-{label}"
        check(name, run(patched, value, "set"), [True], [])
        reference = run(upstream, value, "set")
        results[f"upstream-{label}"] = reference
        if results[name]["trace"] != reference["trace"]:
            failures.append(f"{name}: trace {results[name]['trace']} differs from upstream {reference['trace']}")
    # Control: the unpatched handler drops the queue under sleep mode too (what the patch fixes).
    check("upstream-sleep-on", run(upstream, "1", "set"), [True], [])

    print(json.dumps({"ok": not failures, "failures": failures, "results": results}))
    return 0 if not failures else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
