"""Apply the Telegram conflict patch to the image's Hermes at build time (the Dockerfile runs this as root).

Usage: /usr/bin/python3 -I patch_telegram_conflict.py <adapter.py>

The Python port of install/hermes_runtime_patches.ts patchTelegramConflictSource: the same anchors, the same edit, the
same words, byte for byte (install/tests/telegram_conflict_patch.test.ts runs this file on every case the TS test holds
and compares). The image cannot run the TS: the Hermes base has no bun, and the build context is box-image/ alone.
Under AV_SLEEP_MODE at run time, Hermes's conflict restart then keeps the updates Telegram holds when the 409 was the
doorbell webhook; otherwise it behaves as upstream (docs/sleep-mode.md, "The Telegram conflict patch").

Prints one line, telegram_conflict_patch=<word>. Exit 0 only for `applied`: a build fails on anything else, so a
Hermes whose anchors moved (anchor-missing, anchor-twice), a base already patched (already-applied: a fresh image is
never pre-patched), a foreign patch, a missing file or a failed write never yields an image. The patched text must
compile before it is written (compile-failed otherwise). The file is replaced whole (a temp file beside it, then a
rename) and keeps its mode and owner. Standard library only.
"""

import os
import re
import sys

HELPER_NAME = "_av_conflict_drop_pending"

HANDLER_ANCHOR = "    async def _handle_polling_conflict(self, error: Exception) -> None:\n"

RESTART_ANCHOR = (
    "                await self._start_polling_once(app, drop_pending_updates=True, error_callback=self._polling_error_callback_ref)\n"
)

PATCHED_RESTART = (
    "                # agentvillage overlay patch (docs/sleep-mode.md): False only when sleep mode is on and the 409 was a webhook.\n"
    + "                await self._start_polling_once(app, drop_pending_updates=await self." + HELPER_NAME
    + "(), error_callback=self._polling_error_callback_ref)\n"
)

HELPER = '''    async def _av_conflict_drop_pending(self) -> bool:
        """agentvillage overlay patch (box-image/patch_telegram_conflict.py, install/hermes_runtime_patches.ts), not upstream.

        drop_pending_updates for the conflict restart. Upstream passes True: it ends a competing getUpdates session
        (#75017) and discards every update Telegram holds. On a sleeping box (AV_SLEEP_MODE) the 409 can be the
        control plane's doorbell webhook instead: when getWebhookInfo shows a URL, the webhook is deleted with the
        pending updates kept and the restart keeps them too (False). Sleep mode off, no webhook, or any error: True."""
        if str(os.environ.get("AV_SLEEP_MODE") or "").strip().lower() not in ("1", "true", "yes", "on"):
            return True
        try:
            get_webhook_info = getattr(self._bot, "get_webhook_info", None) if self._bot else None
            if not callable(get_webhook_info):
                return True
            info = await _await_with_thread_deadline(
                get_webhook_info(), timeout=10.0, label="telegram-av-webhook-info", dump_on_blocked_loop=False)
            if not str(getattr(info, "url", "") or "").strip():
                return True
            if not await self._delete_webhook_best_effort():
                return True
        except Exception as err:
            logger.warning(
                "[%s] agentvillage: webhook check after a polling conflict failed; restarting as upstream "
                "(pending updates dropped): %s", self.name, _redact_telegram_error_text(err))
            return True
        logger.warning(
            "[%s] agentvillage: the polling conflict was a webhook; deleted it, restarting with pending updates kept",
            self.name)
        return False

'''

_METHOD_HEAD = re.compile(r"^ {4}(?:async )?def ", re.M)


def patch_source(source):
    """(new source, word): all or nothing, as patchTelegramConflictSource."""
    if HELPER_NAME in source:
        exact = (source.count(HELPER) == 1 and source.count(PATCHED_RESTART) == 1
                 and source.count(HELPER_NAME) == 2 and source.count(HELPER + HANDLER_ANCHOR) == 1)
        return source, ("already-applied" if exact else "foreign-patch")
    heads = source.count(HANDLER_ANCHOR)
    restarts = source.count(RESTART_ANCHOR)
    if heads > 1 or restarts > 1:
        return source, "anchor-twice"
    if heads == 0 or restarts == 0:
        return source, "anchor-missing"
    head = source.find(HANDLER_ANCHOR)
    restart = source.find(RESTART_ANCHOR)
    if restart < head:
        return source, "anchor-missing"
    between = source[head + len(HANDLER_ANCHOR):restart]
    if _METHOD_HEAD.search(between):
        return source, "anchor-missing"
    patched = (source[:head] + HELPER + HANDLER_ANCHOR + between + PATCHED_RESTART
               + source[restart + len(RESTART_ANCHOR):])
    return patched, "applied"


def patch_file(path):
    """The word for the file at `path`; writes only for `applied`."""
    if not os.path.isfile(path):
        return "adapter-not-found"
    path = os.path.realpath(path)
    try:
        with open(path, encoding="utf-8", newline="") as handle:
            source = handle.read()
    except (OSError, UnicodeDecodeError):
        return "write-failed"
    patched, word = patch_source(source)
    if word != "applied":
        return word
    try:
        compile(patched, path, "exec", dont_inherit=True)
    except (SyntaxError, ValueError):
        return "compile-failed"
    tmp = os.path.join(os.path.dirname(path), "." + os.path.basename(path) + "." + str(os.getpid()) + ".av-tmp")
    try:
        info = os.stat(path)
        with open(tmp, "w", encoding="utf-8", newline="") as handle:
            handle.write(patched)
        os.chmod(tmp, info.st_mode & 0o7777)
        if os.geteuid() == 0:
            os.chown(tmp, info.st_uid, info.st_gid)
        os.replace(tmp, path)
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        return "write-failed"
    return "applied"


def main(argv):
    if len(argv) != 2:
        print("usage: patch_telegram_conflict.py <adapter.py>", file=sys.stderr)
        return 64
    word = patch_file(argv[1])
    print("telegram_conflict_patch=" + word)
    if word != "applied":
        print("error: the Telegram conflict patch was not applied (" + word + "); see docs/sleep-mode.md",
              file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
