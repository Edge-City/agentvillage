"""Apply the Telegram sends patch to the image's Hermes at build time (the Dockerfile runs this as root).

Usage: /usr/bin/python3 -I patch_telegram_sends.py <send_message_senders.py>

The Python port of install/hermes_runtime_patches.ts patchTelegramSendsSource: the same anchor, the same edit, the
same words, byte for byte (install/tests/telegram_relay_pilot.test.ts runs this file on every case the TS test holds
and compares). The image cannot run the TS here: the Hermes base has no bun, and the build installs Bun later.

The patch (docs/telegram-relay-pilot.md): Hermes's standalone Telegram sends (the send_message tool and scheduled
deliveries, tools/send_message_senders.py `_telegram_bot`) build their Bot with Telegram's own address, while the
gateway honours platforms.telegram.extra.base_url and base_file_url. The patch gives those sends the gateway's
address; with none configured (every box but a relay pilot one) the Bot is upstream's, so the image patches always.

Prints one line, telegram_sends_patch=<word>. Exit 0 only for `applied`: a build fails on anything else, so a Hermes
whose anchor moved (anchor-missing, anchor-twice), a base already patched (already-applied: a fresh image is never
pre-patched), a foreign patch, a missing file or a failed write never yields an image. The patched text must compile
before it is written (compile-failed otherwise). The file is replaced whole (a temp file beside it, then a rename)
and keeps its mode and owner. Standard library only.
"""

import os
import sys

#: Written once, on the one line the patch adds inside `_telegram_bot`: what marks the file as patched.
SENDS_PATCH_MARKER = "agentvillage overlay patch: Telegram sends at the gateway's Bot API address"

SENDS_HELPER_NAME = "_av_bot_at_gateway_address"

#: `_telegram_bot`'s head (tools/send_message_senders.py:107-110 at v2026.9.24). Exactly once.
SENDS_ANCHOR = (
    "def _telegram_bot(token):\n"
    "    \"\"\"Bot honouring TELEGRAM_PROXY (standalone sends time out where api.telegram.org is\n"
    "    blocked); falls back to a direct connection.\"\"\"\n"
    "    from telegram import Bot\n"
)

SENDS_HELPER = (
    "def " + SENDS_HELPER_NAME + "(bot_class, token):\n"
    "    \"\"\"agentvillage overlay (install/hermes_runtime_patches.ts, box-image/patch_telegram_sends.py), not upstream.\n"
    "\n"
    "    The Bot class at the Bot API address the gateway uses (platforms.telegram.extra.base_url and base_file_url,\n"
    "    read as the gateway reads them), so a standalone send reaches the same Bot API as the gateway. No address set,\n"
    "    or the config unreadable with a token of BotFather's form: the class unchanged (Telegram's own address), as\n"
    "    upstream. Unreadable with any other token (a relay's): the send is refused, never made at Telegram's own.\"\"\"\n"
    "    try:\n"
    "        from gateway.config import Platform, load_gateway_config\n"
    "        pconfig = load_gateway_config().platforms.get(Platform.TELEGRAM)\n"
    "        extra = dict(getattr(pconfig, \"extra\", None) or {})\n"
    "    except Exception as err:\n"
    "        if not re.fullmatch(r\"\\d{8,}:[A-Za-z0-9_-]{30,}\", str(token or \"\")):\n"
    "            raise RuntimeError(\"agentvillage: the gateway's Telegram Bot API address could not be read; \"\n"
    "                               \"a token that is not BotFather's is never sent to Telegram's own address\") from None\n"
    "        logger.warning(\"send_message: agentvillage: the gateway's Telegram Bot API address could not be read (%s); \"\n"
    "                       \"sending at Telegram's own\", type(err).__name__)\n"
    "        return bot_class\n"
    "    base_url = extra.get(\"base_url\")\n"
    "    if not base_url:\n"
    "        return bot_class\n"
    "    import functools\n"
    "    return functools.partial(bot_class, base_url=base_url, base_file_url=extra.get(\"base_file_url\", base_url))\n"
    "\n"
    "\n"
)

PATCHED_SENDS = SENDS_HELPER + SENDS_ANCHOR + "    Bot = " + SENDS_HELPER_NAME + "(Bot, token)  # " + SENDS_PATCH_MARKER + "\n"


def patch_source(source):
    """(new source, word): all or nothing, as patchTelegramSendsSource."""
    if SENDS_PATCH_MARKER in source or SENDS_HELPER_NAME in source:
        if (source.count(PATCHED_SENDS) == 1 and source.count(SENDS_PATCH_MARKER) == 1
                and source.count(SENDS_HELPER_NAME) == 2 and source.count(SENDS_ANCHOR) == 1):
            return source, "already-applied"
        return source, "foreign-patch"
    heads = source.count(SENDS_ANCHOR)
    if heads > 1:
        return source, "anchor-twice"
    if heads == 0:
        return source, "anchor-missing"
    return source.replace(SENDS_ANCHOR, PATCHED_SENDS, 1), "applied"


def patch_file(path):
    """The word for the file at `path`; writes only for `applied`."""
    if not os.path.isfile(path):
        return "senders-not-found"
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
    return word


def main(argv):
    if len(argv) != 2:
        print("usage: patch_telegram_sends.py <send_message_senders.py>", file=sys.stderr)
        return 64
    word = patch_file(argv[1])
    print("telegram_sends_patch=" + word)
    if word != "applied":
        print("error: the Telegram sends patch was not applied (" + word + "); see docs/telegram-relay-pilot.md",
              file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
