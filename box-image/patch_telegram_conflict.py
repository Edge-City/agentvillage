"""Apply the Telegram conflict patch to the image's Hermes at build time (the Dockerfile runs this as root).

Usage: /usr/bin/python3 -I patch_telegram_conflict.py <adapter.py>

The Python port of install/hermes_runtime_patches.ts patchTelegramConflictSource: the same anchors, the same edit, the
same words, byte for byte (install/tests/telegram_conflict_patch.test.ts runs this file on every case the TS test holds
and compares). The image cannot run the TS here: the Hermes base has no bun, and the build installs Bun later.

The patch is upstream's own fix carried early (NousResearch/hermes-agent issue #143871, PR #150983, merge commit
369e7d66e9a4d99979efbc4519bc48ee24921526, first released in v0.23.1): Hermes's conflict restart passes
drop_pending_updates=False, so the updates Telegram holds survive a 409 (python-telegram-bot 22.8 deletes any webhook
at that restart either way). Here only under AV_SLEEP_MODE at run time; off, the restart passes True as the pinned
Hermes does (docs/sleep-mode.md, "The Telegram conflict patch").

Prints one line, telegram_conflict_patch=<word>. Exit 0 only for `applied`, or `upstream-fixed` (the base Hermes has
the fix already: nothing to do, and the patch can be deleted). A build fails on anything else, so a Hermes whose
anchors moved (anchor-missing, anchor-twice), a base already patched (already-applied, or #650's form, rewritten: a
fresh image is never pre-patched), a foreign patch, a missing file or a failed write never yields an image. The
patched text must compile before it is written (compile-failed otherwise). The file is replaced whole (a temp file
beside it, then a rename) and keeps its mode and owner. Standard library only.
"""

import os
import re
import sys

#: In every line this overlay writes into adapter.py, this one's and #650's: what marks a file as ours.
PATCH_MARKER = "agentvillage overlay patch"

HANDLER_ANCHOR = "    async def _handle_polling_conflict(self, error: Exception) -> None:\n"

#: The conflict restart before the fix (adapter.py:2490 at v2026.9.24).
RESTART_ANCHOR = (
    "                await self._start_polling_once(app, drop_pending_updates=True, error_callback=self._polling_error_callback_ref)\n"
)

#: The same restart after upstream's fix (adapter.py:2299 at v0.23.1).
UPSTREAM_FIXED_RESTART = (
    "                await self._start_polling_once(app, drop_pending_updates=False, error_callback=self._polling_error_callback_ref)\n"
)

PATCHED_RESTART = (
    "                # " + PATCH_MARKER + " (docs/sleep-mode.md): upstream's fix carried early, NousResearch/hermes-agent\n"
    "                # PR #150983 (merge commit 369e7d66e9a4d99979efbc4519bc48ee24921526, first in v0.23.1): keep Telegram's\n"
    "                # queue on a conflict restart (PTB deletes a webhook either way). Only under AV_SLEEP_MODE; off, True.\n"
    "                await self._start_polling_once(app, drop_pending_updates=str(os.environ.get(\"AV_SLEEP_MODE\") or \"\").strip().lower() not in (\"1\", \"true\", \"yes\", \"on\"), error_callback=self._polling_error_callback_ref)\n"
)

#: #650's form (a getWebhookInfo check, then an explicit delete): recognised exactly and rewritten to the form above.
OV650_HELPER_NAME = "_av_conflict_drop_pending"

OV650_PATCHED_RESTART = (
    "                # agentvillage overlay patch (docs/sleep-mode.md): False only when sleep mode is on and the 409 was a webhook.\n"
    + "                await self._start_polling_once(app, drop_pending_updates=await self." + OV650_HELPER_NAME
    + "(), error_callback=self._polling_error_callback_ref)\n"
)

OV650_HELPER = '''    async def _av_conflict_drop_pending(self) -> bool:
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


def _handler_body(source):
    start = source.find(HANDLER_ANCHOR) + len(HANDLER_ANCHOR)
    rest = source[start:]
    found = _METHOD_HEAD.search(rest)
    return rest[:found.start()] if found else rest


def patch_source(source):
    """(new source, word): all or nothing, as patchTelegramConflictSource."""
    heads = source.count(HANDLER_ANCHOR)
    restarts = source.count(RESTART_ANCHOR)
    if PATCH_MARKER in source or OV650_HELPER_NAME in source:
        if heads != 1 or restarts != 0:
            return source, "foreign-patch"
        body = _handler_body(source)
        if (source.count(PATCH_MARKER) == 1 and source.count(PATCHED_RESTART) == 1
                and body.count(PATCHED_RESTART) == 1 and OV650_HELPER_NAME not in source):
            return source, "already-applied"
        if (source.count(PATCH_MARKER) == 2 and source.count(OV650_HELPER_NAME) == 2
                and source.count(OV650_HELPER + HANDLER_ANCHOR) == 1 and source.count(OV650_PATCHED_RESTART) == 1
                and body.count(OV650_PATCHED_RESTART) == 1):
            rewritten = (source.replace(OV650_HELPER + HANDLER_ANCHOR, HANDLER_ANCHOR, 1)
                         .replace(OV650_PATCHED_RESTART, PATCHED_RESTART, 1))
            return rewritten, "rewritten"
        return source, "foreign-patch"
    if heads > 1 or restarts > 1:
        return source, "anchor-twice"
    if heads == 0:
        return source, "anchor-missing"
    body = _handler_body(source)
    if restarts == 0:
        return source, ("upstream-fixed" if body.count(UPSTREAM_FIXED_RESTART) == 1 else "anchor-missing")
    if body.count(RESTART_ANCHOR) != 1:
        return source, "anchor-missing"
    return source.replace(RESTART_ANCHOR, PATCHED_RESTART, 1), "applied"


def patch_file(path):
    """The word for the file at `path`; writes only for `applied` and `rewritten`."""
    if not os.path.isfile(path):
        return "adapter-not-found"
    path = os.path.realpath(path)
    try:
        with open(path, encoding="utf-8", newline="") as handle:
            source = handle.read()
    except (OSError, UnicodeDecodeError):
        return "write-failed"
    patched, word = patch_source(source)
    if word not in ("applied", "rewritten"):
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
    return word


#: The words a build accepts: patched now, or a Hermes with upstream's fix (nothing to patch).
BUILD_OK = ("applied", "upstream-fixed")


def main(argv):
    if len(argv) != 2:
        print("usage: patch_telegram_conflict.py <adapter.py>", file=sys.stderr)
        return 64
    word = patch_file(argv[1])
    print("telegram_conflict_patch=" + word)
    if word == "upstream-fixed":
        print("note: this Hermes has upstream's fix (PR #150983); the patch is no longer needed", file=sys.stderr)
    if word not in BUILD_OK:
        print("error: the Telegram conflict patch was not applied (" + word + "); see docs/sleep-mode.md",
              file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
