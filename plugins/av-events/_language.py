"""The language of a box's own fixed words, for Python: Japanese for a resident whose language is Japanese, else English.

The one Python reader of `preferences.language` in `$HERMES_HOME/av-profile.json`, with the rule of the TypeScript one
(`skills/agent-profile/scripts/profile.ts` `fixedWordsLanguage`): "ja" when the primary subtag is `ja` in any case
(`ja`, `ja-JP`), else None: no file, a file or a tag the reader refuses, or any other language. As there, one preference
the rule refuses drops them all. The value is this module's own: no text of the file is returned, kept or logged.
`install/tests/language_python.test.ts` feeds both readers one list of files.

av-events uses it directly and av-display loads it by path (as `_box_names`). Read at each use, so a change of language
holds from the next message. Standard library only; nothing here raises, and a file that is not a regular one is never
waited for.
"""

from __future__ import annotations

import json
import os
import re
import stat
from typing import Any, Optional

JAPANESE = "ja"
#: profile.ts PROFILE_FILE, MAX_BYTES, LIMITS.language, LANGUAGE_RE, TONES and BREVITIES.
PROFILE_FILE = "av-profile.json"
MAX_BYTES = 16 * 1024
LANGUAGE_MAX = 12
LANGUAGE = re.compile(r"[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*")
CHOICES = {"tone": ("warm", "direct", "playful"), "brevity": ("short", "normal")}


def hermes_home() -> str:
    """`$HERMES_HOME`, else `~/.hermes` (as av-events' `_core.hermes_home`)."""
    return os.environ.get("HERMES_HOME") or os.path.expanduser("~/.hermes")


def _no_constant(value: str) -> Any:
    raise ValueError(value)


def _read(path: str) -> bytes:
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NONBLOCK", 0))
    with os.fdopen(fd, "rb") as handle:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError("not a regular file")
        return handle.read(MAX_BYTES + 1)


def _tag(preferences: Any) -> Optional[str]:
    """The language tag of `preferences` when every preference in it passes the rule (profile.ts preferencesOf)."""
    if not isinstance(preferences, dict):
        return None
    tag = None
    for key, value in preferences.items():
        if key == "language" and isinstance(value, str) and len(value) <= LANGUAGE_MAX and LANGUAGE.fullmatch(value):
            tag = value
        elif not (isinstance(value, str) and value in CHOICES.get(key, ())):
            return None
    return tag


def fixed_words_language(home: Optional[str] = None) -> Optional[str]:
    """`JAPANESE`, or None for English (profile.ts fixedWordsLanguage). Never raises, logs nothing."""
    try:
        raw = _read(os.path.join(home if home is not None else hermes_home(), PROFILE_FILE))
        if len(raw) > MAX_BYTES:
            return None
        # JSON as JavaScript reads it: invalid UTF-8 becomes U+FFFD, NaN is no JSON, and every number is a double.
        profile = json.loads(raw.decode("utf-8", errors="replace"), parse_constant=_no_constant, parse_int=float)
        if not isinstance(profile, dict) or isinstance(profile.get("version"), bool) or profile.get("version") != 1:
            return None
        tag = _tag(profile.get("preferences"))
        return JAPANESE if tag is not None and tag.split("-")[0].lower() == JAPANESE else None
    except Exception:  # noqa: BLE001 - missing, unreadable or not the file: English
        return None


__all__ = ["JAPANESE", "PROFILE_FILE", "fixed_words_language"]
