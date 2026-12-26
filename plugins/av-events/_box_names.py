"""The box's names for Python: the community's name and the agent's default name, as the installer recorded them.

The one Python reader of `community_name` / `agent_name` in `$HERMES_HOME/av-events/install-status.json`, the same
file, the same keys and the same check as the TypeScript reader (`skills/agent-profile/scripts/box-community.ts`
`recordedNames`, `nameProblem`). The installer writes the file afresh on every install and sets each key only when it
was given `--community-name` / `--agent-name`. A missing or unreadable file, a value that is not a string, or a string
the check refuses is today's words, "Agent Village" and "Edge". `install/tests/box_names_python.test.ts` feeds both
readers one vector list.

Every Python plugin that names the community or the agent's default name reads it here: av-events directly, the
other plugins through `load(...)` below, by path from their own directory (Hermes loads each plugin as its own
package). Standard library only; nothing here raises.

Letters, marks and numbers are Unicode's general categories L*, M* and N* (`unicodedata`), which is what the
TypeScript reader's `\p{L}`, `\p{M}` and `\p{N}` test. A character newer than this Python's Unicode table is
unassigned here, so such a name gives today's words in Python while TypeScript accepts it: stricter, never looser.
"""

from __future__ import annotations

import json
import os
import re
import unicodedata
from typing import Any, Optional, Tuple

DEFAULT_COMMUNITY_NAME = "Agent Village"
DEFAULT_AGENT_NAME = "Edge"
#: What the platform itself is called, where a text means the platform and not the community (`platform_name`;
#: box-community.ts DEFAULT_PLATFORM_NAME, OWN_COMMUNITY_PLATFORM_NAME). Neither is ever a community's name.
DEFAULT_PLATFORM_NAME = "Agent Village"
OWN_COMMUNITY_PLATFORM_NAME = "Convene"
#: Characters (code points) a name has at most, after its outer spaces are trimmed (box-community.ts NAME_MAX).
NAME_MAX = 60
#: The installer's status file, relative to `$HERMES_HOME` (box-community.ts INSTALL_STATUS_FILE).
INSTALL_STATUS_FILE = os.path.join("av-events", "install-status.json")

#: The five punctuation marks a name may hold besides letters, marks, numbers and the space (box-community.ts ALLOWED).
PUNCTUATION = frozenset("-'’.·&")

#: What JavaScript's String.prototype.trim removes (ECMAScript WhiteSpace and LineTerminator), so the outer-space
#: check below refuses exactly what `name !== name.trim()` refuses.
_JS_SPACE = frozenset(
    "\t\n\u000b\u000c\r              "
    "    　﻿"
)


def hermes_home() -> str:
    """`$HERMES_HOME`, else `~/.hermes` (as av-events' `_core.hermes_home`)."""
    return os.environ.get("HERMES_HOME") or os.path.expanduser("~/.hermes")


def _letter_or_number(ch: str) -> bool:
    return unicodedata.category(ch)[0] in ("L", "N")


def _allowed(ch: str) -> bool:
    return unicodedata.category(ch)[0] in ("L", "M", "N") or ch == " " or ch in PUNCTUATION


def trim_name(raw: str) -> str:
    """`raw` with its outer spaces (U+0020 only) trimmed (box-community.ts trimName)."""
    return raw.strip(" ")


def name_problem(name: Any) -> Optional[str]:
    """Why `name` is not a name a box may be given, or None when it is (box-community.ts nameProblem, exactly)."""
    if not isinstance(name, str):
        return "not_text"
    if name and (name[0] in _JS_SPACE or name[-1] in _JS_SPACE):
        return "outer_space"
    if len(name) == 0:
        return "empty"
    if len(name) > NAME_MAX:
        return "too_long"
    if not _letter_or_number(name[0]):
        return "first_character"
    if not all(_allowed(ch) for ch in name):
        return "character"
    if "  " in name:
        return "double_space"
    return None


def _no_constant(value: str) -> Any:
    raise ValueError(value)


def _status(home: Optional[str]) -> dict:
    """The installer's status file. Raises: no file (FileNotFoundError), unreadable, or not a JSON object."""
    path = os.path.join(home if home is not None else hermes_home(), INSTALL_STATUS_FILE)
    with open(path, "rb") as handle:
        raw = handle.read()
    # JSON as JavaScript reads it: invalid UTF-8 becomes U+FFFD, and NaN or Infinity is no JSON.
    parsed = json.loads(raw.decode("utf-8", errors="replace"), parse_constant=_no_constant)
    if not isinstance(parsed, dict):
        raise ValueError("not an object")
    return parsed


def _clean(value: Any) -> Optional[str]:
    return value if isinstance(value, str) and name_problem(value) is None and trim_name(value) == value else None


def recorded_names(home: Optional[str] = None) -> Tuple[Optional[str], Optional[str]]:
    """(community, agent) the last install recorded, each only when it is a string that passes the check unchanged,
    else None. Never raises (box-community.ts recordedNames)."""
    try:
        status = _status(home)
    except Exception:  # noqa: BLE001 - missing or unreadable: today's words
        status = {}
    return _clean(status.get("community_name")), _clean(status.get("agent_name"))


def community_unknown(home: Optional[str] = None) -> bool:
    """True when the status file is there and does not say whose box this is: it cannot be read, is not a JSON object,
    or holds a community name the check refuses. No file, or one with no community name, is the default community's
    box: False. For a reader that must not take the first for the second. Never raises (box-community.ts
    communityUnknown)."""
    try:
        status = _status(home)
    except FileNotFoundError:
        return False
    except Exception:  # noqa: BLE001 - there, and not readable
        return True
    return "community_name" in status and _clean(status["community_name"]) is None


def skills_left_out(home: Optional[str] = None) -> frozenset:
    """The shared skills the last install left out because this box's own community does not have what they need
    (`skills_left_out`, install/community_skills.ts). No field, no file or a list that is not names: none. Never raises
    (box-community.ts skillsLeftOut)."""
    try:
        names = _status(home).get("skills_left_out")
    except Exception:  # noqa: BLE001 - missing or unreadable: none
        return frozenset()
    return frozenset(names) if isinstance(names, list) and all(isinstance(name, str) for name in names) else frozenset()


def community_name(home: Optional[str] = None) -> str:
    """The community's name for this box: the recorded one, else "Agent Village". Never raises."""
    return recorded_names(home)[0] or DEFAULT_COMMUNITY_NAME


def platform_name(home: Optional[str] = None) -> str:
    """The platform's name for this box, decided from its community's name alone: "Agent Village" when that is the
    default (no name recorded, a refused one, or the default's own), else "Convene". Never raises (box-community.ts
    platformName)."""
    return DEFAULT_PLATFORM_NAME if community_name(home) == DEFAULT_COMMUNITY_NAME else OWN_COMMUNITY_PLATFORM_NAME


_PLATFORM = re.compile(r"\bAgent ?Village\b", re.ASCII)


def platform_words(text: str, home: Optional[str] = None) -> str:
    """`text`, one of this repository's own sentences, with the platform called by this box's name for it. A box with
    the default community's name: `text` unchanged. Never for a text that came from anywhere else. Never raises
    (box-community.ts platformWords)."""
    name = platform_name(home)
    return text if name == DEFAULT_PLATFORM_NAME else _PLATFORM.sub(lambda _match: name, text)


def default_agent_name(home: Optional[str] = None) -> str:
    """The agent's default name for this box, else "Edge". Never raises."""
    return recorded_names(home)[1] or DEFAULT_AGENT_NAME


__all__ = [
    "DEFAULT_AGENT_NAME", "DEFAULT_COMMUNITY_NAME", "DEFAULT_PLATFORM_NAME", "INSTALL_STATUS_FILE", "NAME_MAX",
    "OWN_COMMUNITY_PLATFORM_NAME", "community_name", "community_unknown", "default_agent_name", "hermes_home",
    "name_problem", "platform_name", "platform_words", "recorded_names", "trim_name",
]
