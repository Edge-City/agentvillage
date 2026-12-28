"""Agent Village event collector — pure-stdlib core.

Everything in this module is independent of Hermes: env resolution, the uuid v7
generator, canonical hashing, the secret sanitizer, the on-disk buffer and its
background flusher, and the session bookkeeping that turns hook callbacks into
envelope-v1 events.

`__init__.py` holds `register(ctx)` and the hook adapters. Keeping the two apart
lets the test suite drive the collector with a fake `ctx` and without importing
Hermes.

Python 3.11, standard library only. See README.md for the contract.
"""

from __future__ import annotations

import codecs
import errno
import hashlib
import json
import logging
import os
import re
import secrets
import threading
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone
from typing import Any, Optional

try:  # POSIX only; without it, orphan detection falls back to pid liveness and age.
    import fcntl
except ImportError:  # pragma: no cover - Windows
    fcntl = None  # type: ignore[assignment]

# --------------------------------------------------------------------------
# Constants
# --------------------------------------------------------------------------

SCHEMA_VERSION = 1

#: Event types sent at a later `schema_version` than `SCHEMA_VERSION`. Under
#: contract-v1 a producer change after the contract tag is a new version of
#: the type, registered at ingest beside the old one, so the door can tell the
#: two producers apart and hold the new one to the new rule (the same way the
#: control plane moved `tenant.created` / `tenant.live` to 2).
#:
#: DATA-308: version 2 of `tool.call` and `action.receipted` carries the
#: EdgeOS participant record id in the receipt as its keyed hash in every
#: capture mode, never the raw UUID (ingest refuses a UUID there at 2, and
#: still accepts one at 1 from a sandbox on an older overlay).
SCHEMA_VERSIONS = {
    "tool.call": 2,
    "action.receipted": 2,
}

#: The plugin's own version: `__init__.__version__` and `plugin.yaml` carry the
#: same string (a test holds them together). Lives here so `_backup` can write
#: it into a snapshot manifest without importing the package `__init__`.
PLUGIN_VERSION = "0.1.0"

#: Everything this plugin observes is the agent describing its own behaviour.
#: The ingest server downgrades anything higher anyway (spec scenario 4).
EVIDENCE_CLASS = "agent_report"

#: Per-hook wall-clock budget. Overruns are counted, never enforced: aborting a
#: hook halfway is worse for the agent than a slow one.
HOOK_BUDGET_MS = 50.0

#: Failures in one session before the plugin disables itself *for that session*.
MAX_SESSION_FAILURES = 10

#: Failures across the whole process, regardless of session, before the plugin
#: gives up entirely. A gateway process interleaves many sessions (subagents,
#: cron), so a per-session breaker alone can be outrun by churn: every failure
#: lands on a fresh id and no single session ever reaches ten.
MAX_PROCESS_FAILURES = 50

#: Upper bound on tracked sessions. Finished sessions are evicted on end; this
#: is the backstop for the ones that never report an end.
MAX_TRACKED_SESSIONS = 256

#: How stale the resolved config may get when no new session appears. The kill
#: switches are read at session boundaries; this bounds the long-lived-session
#: case without putting an env sweep on the hot path.
CONFIG_TTL_S = 60.0

#: Files the flusher will attempt in one pass, so a large backlog cannot turn a
#: single tick into a long blocking walk.
MAX_FILES_PER_TICK = 5

#: Buffer flush triggers.
FLUSH_INTERVAL_S = 10.0
FLUSH_MAX_EVENTS = 50

#: Flusher wake-up period. Shorter than FLUSH_INTERVAL_S so the 10 s deadline is
#: honoured rather than rounded up.
TICK_INTERVAL_S = 1.0

#: Total age a buffer file may reach before it is dropped (spec §7.1).
MAX_BUFFER_AGE_S = 72 * 60 * 60

#: Exponential backoff for a file that will not send.
BACKOFF_BASE_S = 2.0
BACKOFF_MAX_S = 300.0

HTTP_TIMEOUT_S = 10.0

#: A dead process's `current-<pid>.jsonl` with no owner lock to probe (a writer
#: from before DATA-94, or a platform without `fcntl`) is adopted once its pid
#: is gone, or once it is this old whatever its pid says: a live writer rotates
#: its current file within `FLUSH_INTERVAL_S` of the first event in it, so one
#: untouched for five minutes has nobody behind it. Covers a pid reused by an
#: unrelated process after a container restart.
ORPHAN_STALE_S = 300.0

#: A new buffer whose own lock is held (another process probing it, for
#: microseconds) tries again this many times, this far apart, before it
#: settles for running without one. At most ~30 ms, once per process.
OWNER_LOCK_HELD_RETRIES = 3
OWNER_LOCK_RETRY_S = 0.01

#: Total seconds the atexit flush may spend before giving up. The process is on
#: its way out; the buffer survives on disk either way.
EXIT_FLUSH_BUDGET_S = 5.0

CAPTURE_MODES = ("metadata", "sanitized", "full")
DEFAULT_CAPTURE = "sanitized"

#: Spellings of "off" accepted for `AV_EVENTS_ENABLED`, compared case-folded
#: and stripped. An operator flipping a kill switch under pressure should not
#: have to remember which word this particular plugin wanted.
DISABLED_VALUES = frozenset({"0", "false", "no", "off"})

#: Everything the buffer writes is per-tenant telemetry sitting in the agent's
#: home directory: owner-only.
DIR_MODE = 0o700
FILE_MODE = 0o600

#: HTTP statuses worth trying again. Everything else 4xx means this batch will
#: never be accepted, so retrying it forever only delays the batches behind it.
RETRYABLE_STATUSES = frozenset({408, 425, 429})

#: HTTP statuses that refuse the *token*, not the batch: 401 only. A process
#: started before a token rotation (`hermes dashboard` outlives a
#: gateway-only restart) holds a revoked token while the gateway beside it
#: holds the new one; the batch is fine and must stay queued for the process
#: that can send it. The 72-hour age limit still bounds a token that is
#: really gone. 403 is not here: ingest answers 403 for `tenant_mismatch`,
#: `source_mismatch` and `token_class_forbidden`, verdicts on the batch, and a
#: batch like that left queued would sit at the head of the queue for 72 h.
AUTH_STATUSES = frozenset({401})

#: How long a process whose token ingest refused waits before re-reading its
#: config and trying again.
AUTH_BACKOFF_S = 600.0

#: uuid5 namespace for Agent Village derived ids (spec §4.3). Producer events
#: get uuid v7; the one derived id this plugin mints is `cron.run`'s
#: (`cron_run_event_id`). `agentvillage-data/src/ids.ts` pins the same value.
NS_AV = uuid.UUID("6d1f2d4e-6a6b-5c29-9b3a-0f0f9b1d4a11")


# --------------------------------------------------------------------------
# Environment
# --------------------------------------------------------------------------


def hermes_home() -> str:
    return os.environ.get("HERMES_HOME") or os.path.expanduser("~/.hermes")


_DOTENV_LOCK = threading.Lock()
#: (path, mtime_ns) -> parsed mapping. Hermes memoises `$HERMES_HOME/.env` on
#: its mtime for the same reason: config resolution sits on the hot path and a
#: miss would otherwise cost one file open per missing variable per hook.
_DOTENV_CACHE: dict[tuple[str, int], dict[Optional[str], Optional[str]]] = {}
#: A line `_read_dotenv` could not read is logged here. Its own logger: a script that loads this module and
#: sets up no logging prints nothing, while the gateway's log gets the line.
_dotenv_logger = logging.getLogger("av-events.dotenv")
if not _dotenv_logger.handlers:
    _dotenv_logger.addHandler(logging.NullHandler())
#: The names that log line may show: a variable's usual shape, so no piece of a value is ever taken for one.
_LOGGED_NAME = re.compile(r"(?:export\s+)?([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)")


def _read_dotenv() -> dict[Optional[str], Optional[str]]:
    """The assignments in `$HERMES_HOME/.env`, the last one of a name winning.

    A line that is not UTF-8 is passed over and logged once per file version, by its number and, when it can be
    read, its variable's name; never a value. The name it assigns maps to None, so an older value of it is not
    used; None as the name stands for such a line whose name cannot be read either.
    """
    path = os.path.join(hermes_home(), ".env")
    try:
        mtime = os.stat(path).st_mtime_ns
    except OSError:
        return {}
    key = (path, mtime)
    with _DOTENV_LOCK:
        cached = _DOTENV_CACHE.get(key)
    if cached is not None:
        return cached
    parsed: dict[Optional[str], Optional[str]] = {}
    try:
        with open(path, "rb") as handle:
            data = handle.read()
    except OSError:
        return {}
    for number, raw in enumerate(data.removeprefix(codecs.BOM_UTF8).splitlines(), 1):
        try:
            line = raw.decode("utf-8").strip()
        except UnicodeDecodeError:
            if raw.lstrip().startswith(b"#"):
                continue
            try:
                unread = raw.partition(b"=")[0].decode("utf-8").strip()
            except UnicodeDecodeError:
                unread = None
            parsed[unread] = None
            shown = _LOGGED_NAME.fullmatch(unread or "")
            _dotenv_logger.warning("av-events: .env line %d%s is not UTF-8 and was not read", number,
                                   f" ({shown[1]})" if shown else "")
            continue
        if not line or line.startswith("#") or "=" not in line:
            continue
        name, _, value = line.partition("=")
        parsed[name.strip()] = value.strip().strip("'\"")
    with _DOTENV_LOCK:
        _DOTENV_CACHE.clear()  # only the current mtime is ever interesting
        _DOTENV_CACHE[key] = parsed
    return parsed


def env(name: str) -> str:
    """Read `name` from the process env, falling back to `$HERMES_HOME/.env`.

    Same helper shape as `plugins/dashboard-auth-edgecity`, with one deliberate
    difference: a variable **present but blank** in the process environment is
    authoritative and does *not* fall through to the dotfile. `AV_EVENTS_TOKEN=""`
    is how the control plane revokes a tenant, and a stale `.env` line must not
    be able to undo that.
    """
    raw = os.environ.get(name)
    if raw is not None:
        return raw.strip()
    return (_read_dotenv().get(name) or "").strip()


def env_flag_disabled(name: str) -> bool:
    """True when `name` holds any accepted spelling of "off"."""
    return env(name).strip().lower() in DISABLED_VALUES


#: The spellings of "on" every av-events switch accepts (`AV_RECORD_INTENTION`,
#: `AV_INFERENCE_RUN_EVENTS`, ...). Anything else, unset and blank included, is off.
TRUTHY = frozenset({"1", "true", "yes", "on"})


def env_flag_on(name: str) -> bool:
    """THE reader for an av-events on-switch: `env` (process environment, then
    `$HERMES_HOME/.env`, blank in the process environment authoritative), stripped,
    case-folded, one of TRUTHY. The memory signal gate loads this module by path and
    calls this same function, so the gate and the plugin can never disagree."""
    return env(name).strip().lower() in TRUTHY


#: Hermes's switch for the Telegram platform: the gateway runs Telegram only with a bot token here
#: (gateway/config_env.py `_Cred(Platform.TELEGRAM, ("TELEGRAM_BOT_TOKEN",), ...)`; the Telegram adapter's
#: `_is_connected`). The control plane writes it on every box that has Telegram.
TELEGRAM_TOKEN_ENV = "TELEGRAM_BOT_TOKEN"


def telegram_offered() -> bool:
    """THE read of whether this box offers Telegram: a non-empty `TELEGRAM_BOT_TOKEN` through `env` (the process
    environment, else `$HERMES_HOME/.env`; blank in the process environment is no token). Only its presence is used:
    the value is never returned, kept or logged. Any failure, or a line of that file that may be the token's and
    cannot be read: True (a box keeps today's words). Never raises.
    av-events' approval answers use it directly, av-display loads this module by path and calls it, and village-bridge
    calls it through Hermes's module name for av-events, so the three never disagree."""
    try:
        if env(TELEGRAM_TOKEN_ENV):
            return True
        if TELEGRAM_TOKEN_ENV in os.environ:
            return False
        dotenv = _read_dotenv()
        return None in dotenv or dotenv.get(TELEGRAM_TOKEN_ENV, "") is None
    except Exception:  # noqa: BLE001 - unsure is Telegram: today's words
        return True


# --------------------------------------------------------------------------
# Declined-text key (DATA-470): shared by the memory signal gate and record_intention
# --------------------------------------------------------------------------

#: Hyphens and dashes join the words around them ("co-founder" = "cofounder").
DASHES = frozenset("-\u2010\u2011\u2012\u2013\u2014\u2015\u2212\ufe58\ufe63\uff0d")
#: Symbols that carry meaning in a want ("C++", "C#") are kept.
KEPT_SYMBOLS = frozenset("+#")


def loose_key(text: Any) -> str:
    """THE declined-text key: NFKC, casefold; letters, digits, combining marks, `+` and `#`
    kept; hyphens and dashes dropped (joined); every other character a word break; whitespace
    collapsed to one space. "co-founder" = "cofounder"; "Learn C++" != "Learn C", "find
    therapist" != "find the rapist", "1:1" != "11", and vowel signs still count. The memory
    signal gate loads this module by path and calls this same function
    (`tests/vectors/loose_key.json` is run on both sides)."""
    import unicodedata

    folded = unicodedata.normalize("NFKC", str(text or "")).casefold()
    out = []
    for ch in folded:
        category = unicodedata.category(ch)
        if ch in DASHES or category == "Pd":
            continue
        out.append(ch if category[0] in ("L", "N", "M") or ch in KEPT_SYMBOLS else " ")
    return " ".join("".join(out).split())


# --------------------------------------------------------------------------
# Declined topics (DREAM-1): two declines on a topic stop it. Shared by the memory signal gate
# (which folds them into its own `memory_signal_runs.json`) and `record_intention`'s caps.
# --------------------------------------------------------------------------

#: A topic is stopped once a candidate is the same topic as this many declined suggestions.
TOPIC_STOP_DECLINES = 2
#: The declined word sets kept in `memory_signal_runs.json` (`declined_topics`), newest last.
MAX_DECLINED_TOPICS = 50
#: Words that say nothing about WHAT is wanted: English function words and the verbs every want
#: line starts with ("looking for", "want to meet", "need help with"). A fixed list, never tuned
#: per resident.
_STOPWORDS_EN = """
a about after again all also am an and another any anyone are around as at be been being but by can
could did do does doing during each even ever every few for from get gets getting had has have having he
her here him his how i if in into is it its just me might mine more most must my myself need needed
needing needs no nor not now of off on once only onto or other others our ours out over own same she
should so some somebody someone something soon still such than that the their them then there these
they this those through to too under until up us very was we were what when where which while who whom
whose why will with would yet you your yours
find finding connect connecting connected help helping hope hoping interested keen like look looking
looks meet meeting meets people person folks seek seeking seeks try trying want wanted wanting wants
currently month next today tomorrow tonight week year
"""
#: Round 2 (refute S1): kept function words make unrelated lines look alike under Jaccard ("Mujhe
#: yoga ke liye ek partner chahiye" and "Mujhe startup ke liye ek investor chahiye" share 5 of 9
#: words). Hindi and Hinglish, romanised (common spellings) and in Devanagari: pronouns, postpositions,
#: the copula, "need/want", quantity and time words. None names what is wanted.
#: Round 3 (recheck S): the frame verbs and particles too ("dhundh raha hoon" = "am looking for",
#: "seekhna", "milna", "ke baare mein jaanna"), as their English equivalents are above. "main"
#: ("I"), "bare" and "banana" stay content words: each is also an English word in a want line.
_STOPWORDS_HI = """
mujhe muje mujhko mere meri mera mai hum hume humein hamein humko apna apni apne
ko ke ka ki liye se me mein par bhi aur ya ek koi kisi kuch kuchh jo yeh ye woh wo saath sath
chahiye chahie chaiye chahta chahti karna karne hai hain ho hu hoon tha kya wala wali wale
bahut zyada kam abhi aaj kal
dhundh dhund dhoondh dhundna dhoondhna raha rahi rahe hun chahte chaahiye milna milne milke baare
jaanna janna jaanne seekhna sikhna seekhne sikhne dekhna lena lene dena dene banane shuru
मुझे मुझको मेरे मेरी मेरा मैं हम हमें अपना अपनी अपने
को के का की लिए लिये से में पर भी और या एक कोई किसी कुछ जो यह ये वह वो साथ
चाहिए चाहता चाहती करना करने है हैं हो हूँ हूं था क्या वाला वाली वाले
बहुत ज़्यादा ज्यादा कम अभी आज कल
ढूंढ ढूँढ रहा रही रहे मिलना मिलने बारे जानना जानने सीखना सीखने देखना लेना लेने देना देने बनाना बनाने शुरू
"""
#: The same frame in Tamil, Bengali and Arabic ("I need a ...", "I want to find ... in ..."): a few
#: pronouns, articles, postpositions and want verbs, so short lines in those scripts do not merge.
#: Every other language keeps every word.
_STOPWORDS_OTHER = """
எனக்கு நான் என் என்னுடைய ஒரு வேண்டும் தேவை மற்றும்
আমি আমার আমাকে একজন একটা একটি দরকার চাই জন্য এবং
أنا انا أريد اريد أبحث ابحث أجد اجد أن ان عن في من على إلى الى مع أو او لي
"""
#: Each taken in its `loose_key` form (NFKC, casefolded): the precomposed "\u095b" in "ज़्यादा" above
#: becomes the decomposed spelling a resident's text folds to.
TOPIC_STOPWORDS = frozenset(loose_key(_STOPWORDS_EN + _STOPWORDS_HI + _STOPWORDS_OTHER).split(" "))


def _singular(token: str) -> str:
    """A plain ASCII word of 4+ letters, folded to one form for its singular and plural:
    -sses/-ches/-shes/-xes lose "es" ("classes" = "class", "coaches" = "coach"), -zzes loses "zes"
    ("quizzes" = "quiz"), -ies of 5+ letters becomes -y ("companies" = "company"), any other final "s"
    is dropped ("investors" = "investor"), but not after "ss", "us" or "is". The singular is folded the
    same way (round 3): -ie becomes -y ("movie" = "movies" = "movy", "foodie"), -che loses its "e"
    ("niche" = "niches" = "nich") and -zz loses a "z" ("buzz" = "buzzes" = "buz"). Known edge: a
    name in -ie folds onto one in -y ("Julie" = "July", "Katie" = "Katy")."""
    if not token.isascii() or len(token) <= 3:
        return token
    if token.endswith("s"):
        if token.endswith("zzes"):
            return token[:-3]
        if token.endswith(("sses", "ches", "shes", "xes")):
            return token[:-2]
        if token.endswith("ies") and len(token) > 4:
            return token[:-3] + "y"
        if token.endswith(("ss", "us", "is")):
            return token
        token = token[:-1]
    if len(token) > 3 and token.endswith("ie"):
        return token[:-2] + "y"
    if token.endswith(("che", "zz")):
        return token[:-1]
    return token


def topic_words(text: Any) -> frozenset:
    """THE content words of a want line, for the declined-topic stop: the `loose_key` tokens (so
    "co-founder" = "cofounder" and "C++" != "C"), minus TOPIC_STOPWORDS and minus tokens with no
    letter (numbers, a lone `+`); a plain ASCII plural folded to its singular (`_singular`). Never
    leaves the box."""
    import unicodedata

    out = set()
    for token in loose_key(text).split(" "):
        if not token or token in TOPIC_STOPWORDS:
            continue
        if not any(unicodedata.category(ch)[0] == "L" for ch in token):
            continue
        token = _singular(token)
        if token in TOPIC_STOPWORDS:
            continue
        out.add(token)
    return frozenset(out)


def same_topic(a: Any, b: Any) -> bool:
    """THE topic match: two non-empty word sets whose Jaccard overlap is at least 1/2
    (shared words at least half of all their words), in integers. An empty set matches nothing."""
    a, b = frozenset(a or ()), frozenset(b or ())
    if not a or not b:
        return False
    return 2 * len(a & b) >= len(a | b)


def _declined_topic_entries(value: Any) -> list[dict]:
    """The well-formed `declined_topics` entries of the gate's file: an intention id and a
    non-empty list of words; anything else is dropped."""
    out = []
    for item in value if isinstance(value, list) else []:
        if not isinstance(item, dict) or not isinstance(item.get("intention_id"), str):
            continue
        words = item.get("words")
        if not isinstance(words, list) or not words or not all(isinstance(w, str) and w for w in words):
            continue
        at = item.get("declined_at")
        at = float(at) if isinstance(at, (int, float)) and not isinstance(at, bool) else None
        out.append({"intention_id": item["intention_id"], "words": sorted(set(words)), "declined_at": at})
    return out


def fold_declined_topics(kept: Any, runs: Any, declined_at: dict) -> list[dict]:
    """The declined word sets after this fold: the kept ones (`memory_signal_runs.json`
    `declined_topics`), plus one for each run record whose recorded intention the resident has
    since declined (`declined_at`: intention id -> when, from the plugin's map) and that is not
    kept yet. The newest MAX_DECLINED_TOPICS. Run records keep 30 nights and a decline drops the
    map's text, so this list is what remembers a declined topic. Pure: the gate writes the result,
    `record_intention`'s caps read it."""
    out = _declined_topic_entries(kept)
    seen = {item["intention_id"] for item in out}
    for run in runs if isinstance(runs, list) else []:
        if not isinstance(run, dict):
            continue
        intention_id, text = run.get("recorded_intent_id"), run.get("recorded_text")
        if not isinstance(intention_id, str) or intention_id in seen or intention_id not in declined_at:
            continue
        words = topic_words(text) if isinstance(text, str) else frozenset()
        if not words:
            continue
        seen.add(intention_id)
        at = declined_at.get(intention_id)
        at = float(at) if isinstance(at, (int, float)) and not isinstance(at, bool) else None
        out.append({"intention_id": intention_id, "words": sorted(words), "declined_at": at})
    return out[-MAX_DECLINED_TOPICS:]


def topic_declines(words: Any, declined: Any) -> int:
    """How many declined suggestions (`fold_declined_topics` entries) `words` is the same topic as."""
    return sum(1 for item in _declined_topic_entries(declined) if same_topic(words, item["words"]))


def topic_stopped(words: Any, declined: Any) -> bool:
    """A want on a topic the resident declined TOPIC_STOP_DECLINES times or more: never proposed."""
    return topic_declines(words, declined) >= TOPIC_STOP_DECLINES


# --------------------------------------------------------------------------
# uuid v7 (RFC 9562 §5.7)
# --------------------------------------------------------------------------

_UUID7_LOCK = threading.Lock()
_UUID7_LAST_MS = 0
_UUID7_SEQ = 0


def uuid7() -> str:
    """RFC 9562 version 7 UUID. The stdlib has no `uuid.uuid7()` on 3.11.

    Layout: 48-bit big-endian Unix milliseconds, 4-bit version `0b0111`, 12 bits
    of `rand_a`, 2-bit variant `0b10`, 62 bits of `rand_b`.

    `rand_a` carries a monotonic counter within a millisecond (method 1 of the
    RFC's "fixed bit-length dedicated counter") so that ids minted in the same
    millisecond still sort in emission order.
    """
    global _UUID7_LAST_MS, _UUID7_SEQ
    with _UUID7_LOCK:
        now_ms = int(time.time() * 1000)
        if now_ms > _UUID7_LAST_MS:
            _UUID7_LAST_MS = now_ms
            _UUID7_SEQ = secrets.randbits(10)  # leave headroom before rollover
        else:
            now_ms = _UUID7_LAST_MS
            _UUID7_SEQ += 1
            if _UUID7_SEQ > 0xFFF:
                # Counter exhausted inside one millisecond: borrow the next.
                _UUID7_LAST_MS += 1
                now_ms = _UUID7_LAST_MS
                _UUID7_SEQ = secrets.randbits(10)
        seq = _UUID7_SEQ & 0xFFF

    raw = now_ms.to_bytes(6, "big")
    raw += ((0x7 << 12) | seq).to_bytes(2, "big")
    raw += ((0b10 << 62) | secrets.randbits(62)).to_bytes(8, "big")
    return str(uuid.UUID(bytes=raw))


# --------------------------------------------------------------------------
# Time and hashing
# --------------------------------------------------------------------------


def now_iso() -> str:
    """RFC 3339 timestamptz, millisecond precision, always UTC."""
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def iso_from_epoch(value: Any) -> Optional[str]:
    """Same format from a Unix timestamp, or None if it is not one.

    Hermes hands hooks `started_at` / `ended_at` as `time.time()` floats.
    """
    if not isinstance(value, (int, float)) or isinstance(value, bool) or value <= 0:
        return None
    try:
        stamp = datetime.fromtimestamp(float(value), tz=timezone.utc)
    except (OverflowError, OSError, ValueError):
        return None
    return stamp.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def canonical_json(obj: Any) -> str:
    """The one canonicalisation. Any change here changes every hash we emit."""
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def sha256_text(text: str) -> str:
    # `surrogatepass`: a lone surrogate (which JSON can carry and Python can
    # hold) must hash, not raise. Well-formed text hashes exactly as UTF-8.
    return hashlib.sha256(text.encode("utf-8", errors="surrogatepass")).hexdigest()


def hash_obj(obj: Any) -> str:
    """SHA-256 over canonical JSON. Key order in the input is irrelevant."""
    return sha256_text(canonical_json(obj))


def hash_text(text: Optional[str]) -> Optional[str]:
    return None if text is None else sha256_text(text)


# --------------------------------------------------------------------------
# Secret sanitiser
# --------------------------------------------------------------------------

#: Order matters: the more specific provider shapes run before the generic
#: `sk-` shape, so an Anthropic key is labelled as one.
_SECRET_PATTERNS: tuple[tuple[str, "re.Pattern[str]"], ...] = (
    ("anthropic_key", re.compile(r"sk-ant-[A-Za-z0-9_\-]{16,}")),
    ("openrouter_key", re.compile(r"sk-or-(?:v\d+-)?[A-Za-z0-9_\-]{16,}")),
    ("openai_key", re.compile(r"sk-(?:proj-|svcacct-)?[A-Za-z0-9_\-]{16,}")),
    ("telegram_bot_token", re.compile(r"\b\d{6,12}:[A-Za-z0-9_\-]{30,}")),
    ("bearer", re.compile(r"(?i)\bbearer\s+[A-Za-z0-9._~+/=\-]{8,}")),
)

_REDACTED = "[redacted:{}]"

#: Literal values that must never leave, registered at config time. Currently
#: just our own token; a value appearing verbatim in a prompt is still a leak.
_LITERAL_SECRETS: set[str] = set()
_LITERAL_LOCK = threading.Lock()


def register_literal_secret(value: str) -> None:
    if value and len(value) >= 8:
        with _LITERAL_LOCK:
            _LITERAL_SECRETS.add(value)


# --------------------------------------------------------------------------
# Capability URLs (DATA-394)
# --------------------------------------------------------------------------
#
# Since overlay rc20 (2026-10-07) proactive messages carry Index's signed
# one-tap accept link,
# `https://index.network/o/<id>?action=accept&viewer=<token>&sig=<token>&surface=telegram`.
# `sig` is a bearer capability: whoever holds the URL can accept the
# opportunity for the resident. No event carries message text today, so this
# is a second belt for every string an event sends, not the fix (the fix is
# the archive's redaction rule 4, `archive_redaction_v3`, in agentvillage-data
# `src/archive/redact.ts`, whose header has the full definition and its
# accepted limits). What that rule removes is removed here too; keep them in
# step. This one also reads a link that is encoded up to `_DEPTH` times more,
# or that has only its `?` encoded, and an Index link inside a portal link:
#
# - pass 1: a URL whose host is `index.network` or any subdomain of it (any
#   case, a root dot and a port allowed; with or without a scheme) loses its
#   whole query string and fragment; a URL whose host is `edgecity.live` or a
#   subdomain (the portal, whose `/rolodex?person=`, `/intents-v2/<id>` and `/intents?intent=`
#   links carry no capability) loses them only when they name `sig` or
#   `viewer` (after percent- and \uXXXX-decoding);
# - pass 2, fail-closed: every `sig` or `viewer` parameter value left anywhere
#   (any host, a URL pass 1 did not read: a host split by an invisible
#   character, a Unicode dot; raw, JSON-escaped or percent-encoded) becomes
#   `[redacted]`;
# - nothing else changes. Nothing is labelled.
#
# Linear time: hosts by `str.find` on an ASCII-lower-cased copy, a label walk
# back of at most 253 characters, each URL scanned once, and every regex
# anchored on a short slice or free of nested or adjacent unbounded
# quantifiers. No string size is relied on; the tests time 1 MB hostile
# strings.

_CAPABILITY_HOSTS = ("index.network", "edgecity.live")
_MAX_HOST_CHARS = 253
_LABEL_CHARS = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-")
_HOST_GLUE = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.%-")
#: How many times over a percent sign may be encoded again (`%252526`), and the characters such a sequence takes.
_DEPTH = 8
_AGAIN = f"(?:25){{0,{_DEPTH}}}"
_ENCODED_CHARS = 3 + 2 * _DEPTH
_ENCODED_SLASH_BEFORE = re.compile(rf"%{_AGAIN}2[Ff]\Z")
_AUTHORITY_SLASHES = re.compile(r"(?:\\*/){2}\Z|:\\*/\Z")
_RAW_TAIL = re.compile(r"(?:[/?#]|\\+/|\\+u00(?:2[fF]|3[fF]|23))")
_ENCODED_TAIL = re.compile(rf"%{_AGAIN}(?:2[fF]|3[fF]|23)")
_RAW_QUERY = re.compile(r"[?#]|(?<!\\)\\+u00(?:3[fF]|23)")
_ANY_QUERY = re.compile(rf"%{_AGAIN}(?:3[fF]|23)|{_RAW_QUERY.pattern}")
_PORT = re.compile(r":[0-9]{1,5}")
_URL_STOP_CHARS = frozenset(
    [chr(c) for c in range(0x00, 0x21)]
    + [chr(c) for c in range(0x7F, 0xA1)]
    + [chr(0x1680)]
    + [chr(c) for c in range(0x2000, 0x200B)]
    + [chr(0x2028), chr(0x2029), chr(0x202F), chr(0x205F), chr(0x3000), chr(0xFEFF)]
    + list('<>"`')
)
_HEX4 = re.compile(r"[0-9a-fA-F]{4}")
_TRAILING = frozenset(".,:;!?*_~'")
_CLOSERS = {")": "(", "]": "[", "}": "{"}
# `\Z`, not `$`: Python's `$` also matches before a final newline, and `_decoded_lower` makes `%0A` one.
_CAPABILITY_PARAM = re.compile(r"(?:^|[?&#;])(?:sig|viewer)(?:[=&#;]|\Z)")
_ENCODED_BEFORE = "|".join(f"(?<=%{'25' * n}{code})" for n in range(_DEPTH + 1) for code in ("26", "3[Ff]", "23"))
_CAPABILITY_TOKEN = re.compile(
    rf"(?=[SsVv])(?:(?<![A-Za-z0-9_-])|{_ENCODED_BEFORE}"
    r"|(?<=\\u0026)|(?<=\\u003[fF])|(?<=\\u0023))"
    rf"(sig|viewer)(=|%{_AGAIN}3[dD]|\\+u003[dD])",
    # `re.ASCII`: without it IGNORECASE folds `ſ`, `K` (Kelvin), `ı` and `İ` into s, k and i, which JS `/i`
    # (no `u` flag, as in redact.ts) does not; the two implementations must give the same bytes.
    re.IGNORECASE | re.ASCII,
)
_CAPABILITY_HINT = re.compile(r"index\.network|edgecity\.live|sig|viewer", re.IGNORECASE | re.ASCII)
_VALUE_STOP = frozenset("&#()[]{}'\"<>\\")
#: A value after an `=` encoded up to three times ends at an encoded `&` or `#`. After one encoded more times it
#: does not: what follows is redacted with it.
_ENCODED_EQUALS = re.compile(r"%(?:25){0,2}3[dD]")
_ENCODED_VALUE_END = re.compile(r"%(?:25){0,2}(?:26|23)")
_VALUE_TRAILING = frozenset(".,:;!?*_~")
_REDACTED_VALUE = "[redacted]"
_UNICODE_ESCAPE = re.compile(r"(?<!\\)\\+u([0-9a-fA-F]{4})")
_PERCENT = re.compile(r"%([0-9a-fA-F]{2})")
_ASCII_LOWER = {c: c + 32 for c in range(ord("A"), ord("Z") + 1)}


def _url_run_end(text: str, start: int, encoded: bool) -> int:
    i = start
    raw_query = False
    n = len(text)
    while i < n:
        c = text[i]
        if c in _URL_STOP_CHARS or ord(c) > 0x7E:
            break
        if c == "\\":
            j = i
            while j < n and text[j] == "\\":
                j += 1
            if j < n and text[j] == "/":
                i = j + 1
                continue
            if j < n and text[j] == "u" and _HEX4.fullmatch(text[j + 1 : j + 5]):
                decoded = chr(int(text[j + 1 : j + 5], 16))
                if decoded in _URL_STOP_CHARS or decoded == "\\":
                    break
                if decoded in "?#":
                    raw_query = True
                if encoded and not raw_query and decoded == "&":
                    break
                i = j + 5
                continue
            break
        if c in "?#":
            raw_query = True
        if encoded and not raw_query and c == "&":
            break
        i += 1
    return i


def _trim_trailing(run: str) -> str:
    count = {c: run.count(c) for c in "()[]{}"}
    end = len(run)
    while end > 0:
        c = run[end - 1]
        if c in _TRAILING:
            end -= 1
            continue
        opener = _CLOSERS.get(c)
        if opener is not None and count[c] > count[opener]:
            count[c] -= 1
            end -= 1
            continue
        break
    return run[:end]


def _decoded_lower(text: str) -> str:
    t = _UNICODE_ESCAPE.sub(lambda m: chr(int(m.group(1), 16)), text)
    for _ in range(_DEPTH + 1):
        nxt = _PERCENT.sub(lambda m: chr(int(m.group(1), 16)), t)
        if nxt == t:
            break
        t = nxt
    return t.lower()


def _host_at(text: str, at: int, length: int) -> Optional[tuple[int, int]]:
    after = at + length
    n = len(text)
    nxt = text[after] if after < n else ""
    if nxt and ((nxt in _LABEL_CHARS and nxt != "_") or (nxt == "." and after + 1 < n and text[after + 1] in _LABEL_CHARS and text[after + 1] != "_")):
        return None
    chain = at
    while chain > 0 and at - chain < _MAX_HOST_CHARS and text[chain - 1] == ".":
        k = chain - 1
        while k > 0 and at - k < _MAX_HOST_CHARS and text[k - 1] in _LABEL_CHARS:
            k -= 1
        if k == chain - 1:
            break
        chain = k
    start = -1
    for p in range(chain, at + 1):
        if p < at and text[p] == ".":
            continue
        before = text[p - 1] if p > 0 else ""
        if before == "" or before not in _HOST_GLUE or _ENCODED_SLASH_BEFORE.search(text[max(0, p - _ENCODED_CHARS) : p]):
            start = p
            break
    if start < 0:
        return None
    end = after
    if end < n and text[end] == ".":
        end += 1
    port = _PORT.match(text, end)
    if port:
        end = port.end()
    return start, end


def _strip_host_urls(text: str) -> tuple[str, int]:
    lower = text.translate(_ASCII_LOWER)
    next_at = [lower.find(h) for h in _CAPABILITY_HOSTS]
    #: Where each host is looked for next.
    search_from = [0] * len(_CAPABILITY_HOSTS)
    out: list[str] = []
    last = 0
    stripped = 0
    #: Up to here the characters are one URL's, with no `?` or `#` of its own.
    no_raw_query_to = 0
    while True:
        which = -1
        for k, name in enumerate(_CAPABILITY_HOSTS):
            if 0 <= next_at[k] < search_from[k]:
                next_at[k] = lower.find(name, search_from[k])
            if next_at[k] >= 0 and (which < 0 or next_at[k] < next_at[which]):
                which = k
        if which < 0:
            break
        at = next_at[which]
        name = _CAPABILITY_HOSTS[which]
        search_from[which] = at + 1
        host = _host_at(text, at, len(name))
        if host is None:
            continue
        start, tail = host
        if start > 0 and text[start - 1] == "/" and not _AUTHORITY_SLASHES.search(text[max(0, start - 40) : start]):
            continue
        rest = text[tail : tail + 24]
        raw = _RAW_TAIL.match(rest) is not None
        if not raw and _ENCODED_TAIL.match(rest) is None:
            continue
        run = None
        if raw and tail >= no_raw_query_to:
            run = _trim_trailing(text[tail : _url_run_end(text, tail, False)])
            if _RAW_QUERY.search(run) is None and _ANY_QUERY.search(run) is not None:
                no_raw_query_to = tail + len(run)
                run = None
        if run is None:
            # Encoded, whole or from its `?` on: a plain `&` belongs to the URL around it.
            run = _trim_trailing(text[tail : _url_run_end(text, tail, True)])
        end = tail + len(run)
        q = _ANY_QUERY.search(run)
        if name == "edgecity.live" and (q is None or not _CAPABILITY_PARAM.search(_decoded_lower(run[q.start() :]))):
            # Kept, but an Index link inside it is still looked for.
            search_from[which] = max(search_from[which], end)
            continue
        search_from = [max(at_least, end) for at_least in search_from]
        if q is None:
            continue
        out.append(text[last : tail + q.start()])
        last = end
        stripped += 1
    if not stripped:
        return text, 0
    out.append(text[last:])
    return "".join(out), stripped


def _value_end(text: str, start: int, encoded: bool) -> int:
    i = start
    n = len(text)
    while i < n:
        c = text[i]
        if c in _URL_STOP_CHARS or c in _VALUE_STOP:
            break
        if encoded and c == "%" and _ENCODED_VALUE_END.match(text, i):
            break
        i += 1
    while i > start and text[i - 1] in _VALUE_TRAILING:
        i -= 1
    return i


def _redact_capability_tokens(text: str) -> tuple[str, int]:
    out: list[str] = []
    last = 0
    stripped = 0
    pos = 0
    while True:
        m = _CAPABILITY_TOKEN.search(text, pos)
        if m is None:
            break
        start = m.end()
        sep = m.group(2)
        pos = start
        if start < last:
            continue  # inside a value already redacted
        end = _value_end(text, start, _ENCODED_EQUALS.fullmatch(sep) is not None)
        if end == start:
            continue
        out.append(text[last:start])
        out.append(_REDACTED_VALUE)
        last = end
        pos = max(start, end - len("viewer"))  # a value can end in the name of the next one
        stripped += 1
    if not stripped:
        return text, 0
    out.append(text[last:])
    return "".join(out), stripped


def strip_capability_urls(text: str) -> tuple[str, int]:
    """`text` with every capability URL cut to its path and every `sig`/`viewer` value redacted.

    Pass 1: every `index.network` URL (subdomains included) loses its query
    string and fragment; an `edgecity.live` URL loses them only when they name
    `sig` or `viewer`. Pass 2 (fail-closed): every `sig` or `viewer` parameter
    value left anywhere becomes `[redacted]`. The count is both. Nothing else
    in the text changes; idempotent.
    """
    if not isinstance(text, str) or not _CAPABILITY_HINT.search(text):
        return text, 0
    urls, cut = _strip_host_urls(text)
    out, redacted = _redact_capability_tokens(urls)
    if not cut and not redacted:
        return text, 0
    return out, cut + redacted


def sanitize(text: Any) -> Any:
    """Redact known credential shapes from any string that leaves the process.

    Non-strings pass through untouched; containers are walked. This is a last
    line of defence, not the privacy control — the capture modes are. After
    the credential shapes, every capability URL loses its query string and
    every `sig` / `viewer` parameter value left anywhere is redacted
    (`strip_capability_urls`, DATA-394): an Index signed accept link's `sig`
    and `viewer` never leave the box.
    """
    if isinstance(text, str):
        out = text
        with _LITERAL_LOCK:
            literals = tuple(_LITERAL_SECRETS)
        for literal in literals:
            if literal in out:
                out = out.replace(literal, _REDACTED.format("token"))
        for label, pattern in _SECRET_PATTERNS:
            out = pattern.sub(_REDACTED.format(label), out)
        out, _ = strip_capability_urls(out)
        return out
    if isinstance(text, dict):
        return {key: sanitize(value) for key, value in text.items()}
    if isinstance(text, (list, tuple)):
        return [sanitize(item) for item in text]
    return text


# --------------------------------------------------------------------------
# Derived ids, host timestamps, read-only host stores
# --------------------------------------------------------------------------


def cron_run_event_id(tenant_id: str, execution_id: str) -> str:
    """§4.3 tail-derived id: `uuid5(NS_AV, "{tenant_id}|cron|{execution_id}")`.

    The one uuid v5 a plugin token may send. Ingest recomputes exactly this
    from the token's tenant and `payload.execution_id` and quarantines any
    other v5 (`pluginEventIdProblem` in `agentvillage-data/src/ingest/events.ts`).
    """
    return str(uuid.uuid5(NS_AV, f"{tenant_id}|cron|{execution_id}"))


def derived_uuid7(ms: int, name: str) -> str:
    """A uuid v7 that is a function of its inputs, not of the clock or chance.

    `ms` fills the 48-bit timestamp and SHA-256 of `name` fills `rand_a` and
    `rand_b`, so every process that derives it from the same inputs gets the
    same id. Ingest takes any v7 from a plugin token (`pluginEventIdProblem`
    looks at the version only) and keeps one row per `event_id`.
    """
    digest = int.from_bytes(hashlib.sha256(name.encode("utf-8")).digest()[:10], "big")
    rand_a = digest >> 68  # 12 bits
    rand_b = digest & ((1 << 62) - 1)
    raw = (max(0, int(ms)) & ((1 << 48) - 1)).to_bytes(6, "big")
    raw += ((0x7 << 12) | rand_a).to_bytes(2, "big")
    raw += ((0b10 << 62) | rand_b).to_bytes(8, "big")
    return str(uuid.UUID(bytes=raw))


def cron_run_event_id_without_tenant(execution_id: str, finished_ms: int) -> str:
    """`cron.run`'s id when the tenant id is unknown (DATA-185).

    §4.3's v5 needs the tenant, and ingest refuses any other v5, so this is a
    v7 derived from the execution: the finish time as its timestamp and the
    execution id as its randomness. A second process tailing the same ledger,
    a cursor that lagged or was lost, all give the same id, and ingest keeps
    one row. Hermes's execution ids are `uuid4().hex`, unique across tenants.
    """
    return derived_uuid7(finished_ms, f"av-events|cron|{execution_id}")


def iso_from_text(value: Any) -> Optional[str]:
    """An ISO-8601 timestamp from a host store, as UTC `...Z` at ms, or None.

    Hermes writes cron timestamps with `hermes_time.now().isoformat()`, which
    carries the host's local offset; ordering and storage need one zone. A
    naive stamp is not guessed at and yields None.
    """
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        stamp = datetime.fromisoformat(value.strip())
    except ValueError:
        return None
    if stamp.tzinfo is None:
        return None
    return stamp.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def epoch_from_iso(value: Optional[str]) -> Optional[float]:
    if not value:
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def sqlite_read(path: str, sql: str, params: tuple = (), *, timeout: float = 0.2) -> Optional[list[dict]]:
    """Rows from a Hermes SQLite store, opened read-only, or None on any failure.

    `mode=ro` means this plugin cannot write to a Hermes database even by
    mistake. A missing file, a missing table, a lock held past `timeout` —
    every one of them is "no data", never an exception.
    """
    if not os.path.isfile(path):
        return None
    import sqlite3  # stdlib; imported here so a plugin that never reads a store never loads it
    import urllib.parse

    uri = "file:" + urllib.parse.quote(os.path.abspath(path)) + "?mode=ro"
    conn = None
    try:
        conn = sqlite3.connect(uri, uri=True, timeout=timeout)
        conn.row_factory = sqlite3.Row
        return [dict(row) for row in conn.execute(sql, params).fetchall()]
    except sqlite3.Error:
        return None
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass


# --------------------------------------------------------------------------
# Buffer
# --------------------------------------------------------------------------


#: A process's current batch and the lock that says its owner is alive.
_OWNER_FILE = re.compile(r"^current-(\d+)\.(jsonl|lock)$")

#: What a non-blocking `flock` fails with when another open file holds the
#: lock. Any other failure (ENOLCK on a filesystem without locks, …) means
#: locking is unavailable here, and ownership falls back to pid and age.
_LOCK_HELD = frozenset({errno.EAGAIN, errno.EWOULDBLOCK, errno.EACCES})


def _same_inode(path: str, handle: Any) -> bool:
    """Whether `path` still names the file `handle` has open."""
    try:
        return os.path.samestat(os.stat(path), os.fstat(handle.fileno()))
    except OSError:
        return False


def _unlink_quietly(path: str) -> None:
    try:
        os.unlink(path)
    except OSError:
        pass


def _probe_lock(path: str) -> tuple[str, Any]:
    """Try a dead owner's lock without waiting.

    Returns `("free", handle)` holding it (the owner is gone; close the handle
    to let go), or `("held", None)`, `("missing", None)`, `("unsupported",
    None)`.
    """
    if fcntl is None:
        return "unsupported", None
    try:
        handle = open(path, "rb", buffering=0)
    except FileNotFoundError:
        return "missing", None
    except OSError:
        return "unsupported", None
    try:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as exc:
        handle.close()
        return ("held" if exc.errno in _LOCK_HELD else "unsupported"), None
    if not _same_inode(path, handle):
        # Unlinked or replaced while we opened it: someone else is on it.
        # The next scan looks again.
        handle.close()
        return "held", None
    return "free", handle


class Buffer:
    """Append-only JSONL under `$HERMES_HOME/av-events/buffer/`.

    One `current-<pid>.jsonl` per process is appended to; it is rotated to a
    timestamped name once it holds `FLUSH_MAX_EVENTS` events or is
    `FLUSH_INTERVAL_S` old. Rotated files are what the flusher sends. A file
    named with the epoch-ms of its *first* event is its own age clock, so a
    crashed process leaves recoverable, self-describing batches behind.

    A process that dies without rotating (the gateway leaves through
    `os._exit`, DATA-94) leaves its `current-<pid>.jsonl` behind. The owner
    holds an `flock` on `current-<pid>.lock` for as long as its buffer lives,
    and the kernel drops it however the process ends. `adopt_orphans` renames
    a current file whose lock it can take into an ordinary batch. A new buffer
    does the same at once for a leftover file carrying its own pid (a container
    restart hands the gateway the same pid), before its first append could
    land behind a half-written line.
    """

    def __init__(self, root: str) -> None:
        self.root = root
        #: Batches ingest refused outright. Kept on disk for a human to look at,
        #: never offered to the server again.
        self.rejected_root = os.path.join(root, "rejected")
        self._lock = threading.RLock()
        self._pid = os.getpid()
        self._current = os.path.join(root, f"current-{self._pid}.jsonl")
        self._started_ms: Optional[int] = None
        self._count = 0
        self._seq = 0
        # `makedirs` applies `mode` to the leaf only; the `av-events/` parent it
        # creates on the way would otherwise land at the process umask.
        parent = os.path.dirname(root)
        if parent:
            os.makedirs(parent, mode=DIR_MODE, exist_ok=True)
            try:
                os.chmod(parent, DIR_MODE)
            except OSError:
                pass
        os.makedirs(root, mode=DIR_MODE, exist_ok=True)
        #: The open lock file whose `flock` says "this pid's current file is
        #: live", or None: another buffer in this same process holds it (tests
        #: do that), the directory refused the file, or locking is unavailable.
        state, self._owner_lock = self._take_owner_lock()
        if state in ("ours", "unsupported"):
            # Nobody alive writes to a file with our pid in its name but us,
            # and we have not written yet: whatever is there is a dead
            # process's. Move it aside before the first append.
            if os.path.exists(self._current):
                self._adopt(self._current, self._pid)

    # -- ownership --------------------------------------------------------

    def _lock_path(self, pid: int) -> str:
        return os.path.join(self.root, f"current-{pid}.lock")

    def _take_owner_lock(self) -> tuple[str, Any]:
        """`("ours", handle)`, or `("held" | "unsupported" | "error", None)`.

        Never blocks on the lock; waits at most ~30 ms in all, and only when
        it is held. "held" after that is another buffer in this process, or an
        adopter still moving aside a dead namesake's file.
        """
        if fcntl is None:
            return "unsupported", None
        path = self._lock_path(self._pid)
        held_retries = 0
        # Retried because an adopter unlinks a dead owner's lock file while
        # holding it: a lock taken on an inode no longer at `path` guards
        # nothing, so check the path still names the inode we locked. And
        # retried, briefly, when it is held: another process probing whether
        # this pid is alive (`has_backlog`, `adopt_orphans`) holds a free lock
        # for microseconds, and losing that race would leave this process
        # without a lock for its whole life.
        for _ in range(3 + OWNER_LOCK_HELD_RETRIES):
            try:
                fd = os.open(path, os.O_RDWR | os.O_CREAT, FILE_MODE)
            except OSError:
                return "error", None
            handle = os.fdopen(fd, "r+b", buffering=0)
            try:
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as exc:
                handle.close()
                if exc.errno in _LOCK_HELD:
                    if held_retries < OWNER_LOCK_HELD_RETRIES:
                        held_retries += 1
                        time.sleep(OWNER_LOCK_RETRY_S)
                        continue
                    return "held", None
                # No locks on this filesystem. A lock file here would guard
                # nothing, and one per pid would pile up: take it away again.
                _unlink_quietly(path)
                return "unsupported", None
            if _same_inode(path, handle):
                return "ours", handle
            handle.close()
        return "held", None

    @staticmethod
    def _pid_alive(pid: int) -> bool:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        except OSError:
            return True  # EPERM: it exists, it is just not ours to signal
        return True

    def adopt_orphans(self) -> int:
        """Turn every dead process's current file into a ready batch.

        Local renames only, never the network: the flusher calls it, and sends
        the result on its normal pass. Returns how many files were adopted.
        """
        try:
            names = sorted(os.listdir(self.root))
        except OSError:
            return 0
        present = set(names)
        adopted = 0
        for name in names:
            match = _OWNER_FILE.match(name)
            if match is None:
                continue
            pid, kind = int(match.group(1)), match.group(2)
            if pid == self._pid:
                continue  # ours, or a sibling buffer's in this same process
            path = os.path.join(self.root, name)
            if kind == "lock":
                if f"current-{pid}.jsonl" not in present:
                    self._release_dead_lock(path)
                continue
            gone, handle = self._owner_gone(pid, path)
            if not gone:
                continue
            try:
                if self._adopt(path, pid):
                    adopted += 1
                if handle is not None:
                    # Unlinked while still held, so a process that reuses this
                    # pid and opens the path meanwhile finds its lock on a dead
                    # inode and takes a fresh one (`_take_owner_lock`).
                    _unlink_quietly(self._lock_path(pid))
            finally:
                if handle is not None:
                    handle.close()
        return adopted

    def _owner_gone(self, pid: int, path: str) -> tuple[bool, Any]:
        """Whether the process that wrote `current-<pid>.jsonl` at `path` is gone.

        When its lock was what said so, the lock comes back held; the caller
        closes it. With no lock to probe (a writer from before DATA-94, or a
        filesystem without `flock`), a gone pid is dead, and a live one may be
        a reused pid, so the file's age decides.
        """
        state, handle = _probe_lock(self._lock_path(pid))
        if state == "held":
            return False, None
        if state == "free":
            return True, handle
        if self._pid_alive(pid):
            try:
                idle = time.time() - os.path.getmtime(path)
            except OSError:
                return False, None
            if idle < ORPHAN_STALE_S:
                return False, None
        return True, None

    @staticmethod
    def _release_dead_lock(lock_path: str) -> None:
        """Tidy a lock whose owner is gone and left no current file behind."""
        state, handle = _probe_lock(lock_path)
        if state == "free":
            try:
                _unlink_quietly(lock_path)
            finally:
                handle.close()

    def _adopt(self, path: str, pid: int) -> bool:
        """Rename a dead process's current file to an ordinary batch name.

        Named for its first event, as a rotation would have, so it sorts after
        every batch the dead process did rotate and before anything newer.
        """
        started_ms = self._first_event_ms(path)
        try:
            if started_ms is None:
                if os.path.getsize(path) == 0:
                    os.unlink(path)
                    return False
                started_ms = int(os.path.getmtime(path) * 1000)
            target = os.path.join(self.root, f"{started_ms:013d}-{pid}-orphan.jsonl")
            if os.path.exists(target):
                target = os.path.join(self.root, f"{started_ms:013d}-{pid}-orphan-{secrets.token_hex(4)}.jsonl")
            os.replace(path, target)
        except OSError:
            return False
        return True

    @staticmethod
    def _first_event_ms(path: str) -> Optional[int]:
        """`emitted_at` of the first readable line, in epoch ms, or None."""
        events, _ = Buffer.read_events_counted(path, limit=1)
        stamp = events[0].get("emitted_at") if events else None
        seconds = epoch_from_iso(stamp) if isinstance(stamp, str) else None
        return int(seconds * 1000) if seconds is not None else None

    def _keep_owner_lock(self) -> None:
        """Take the owner lock again when its file went away under us (a wipe,
        an operator's `rm`): the lock we hold is then on a file nobody can
        find. Looked at once per batch."""
        if self._owner_lock is not None and not _same_inode(self._lock_path(self._pid), self._owner_lock):
            self.release_owner_lock()
            _state, self._owner_lock = self._take_owner_lock()

    def release_owner_lock(self) -> None:
        """Close the lock handle, so the next buffer of this process (after a
        plugin reload) takes `current-<pid>.lock` as its own. The file stays."""
        handle, self._owner_lock = self._owner_lock, None
        if handle is not None:
            try:
                handle.close()
            except OSError:
                pass

    def has_backlog(self) -> bool:
        """Anything on disk that is this process's to send: a non-empty
        rotated batch, or a non-empty current file whose owner is gone.

        A live process's current file is not: it is that process's to rotate
        and send. Counting it would start a flusher in every process that
        loads the plugin next to a running gateway (`hermes dashboard`, a
        CLI), each with whatever token it was started with.
        """
        try:
            names = os.listdir(self.root)
        except OSError:
            return False
        for name in names:
            if not name.endswith(".jsonl"):
                continue
            path = os.path.join(self.root, name)
            try:
                if os.path.getsize(path) == 0:
                    continue
            except OSError:
                continue
            match = _OWNER_FILE.match(name)
            if match is None:
                return True  # a rotated batch
            pid = int(match.group(1))
            if pid == self._pid:
                continue
            gone, handle = self._owner_gone(pid, path)
            if handle is not None:
                handle.close()
            if gone:
                return True
        return False

    # -- writing ----------------------------------------------------------

    def append(self, event: dict) -> None:
        # Encode before anything touches the file: a line that cannot be
        # encoded (a lone surrogate) raises here, with no fd open and nothing
        # half-written.
        data = (json.dumps(event, separators=(",", ":"), ensure_ascii=False) + "\n").encode("utf-8")
        with self._lock:
            # `os.open` so the file is created 0o600 from the start rather than
            # existing world-readable for the width of a chmod. Exactly one
            # close, in `finally`: closing twice could close an fd another
            # thread has since been handed.
            flags = os.O_WRONLY | os.O_CREAT | os.O_APPEND
            try:
                fd = os.open(self._current, flags, FILE_MODE)
            except FileNotFoundError:
                # The directory went away under a running process (a
                # `reset.ts --wipe-user`, an operator's `rm`): make it again.
                os.makedirs(os.path.dirname(self.root), mode=DIR_MODE, exist_ok=True)
                os.makedirs(self.root, mode=DIR_MODE, exist_ok=True)
                fd = os.open(self._current, flags, FILE_MODE)
                # The old current file went with the directory: this is a new
                # batch, and its start is now, not the lost one's.
                self._started_ms = None
                self._count = 0
            try:
                view = memoryview(data)
                while view:
                    written = os.write(fd, view)
                    view = view[written:]
            finally:
                os.close(fd)
            if self._started_ms is None:
                self._started_ms = int(time.time() * 1000)
                self._keep_owner_lock()
            self._count += 1
            if self._count >= FLUSH_MAX_EVENTS:
                self._rotate_locked()

    def reject(self, path: str) -> bool:
        """Move a refused batch out of the send queue, keeping it on disk."""
        try:
            os.makedirs(self.rejected_root, mode=DIR_MODE, exist_ok=True)
            os.replace(path, os.path.join(self.rejected_root, os.path.basename(path)))
            return True
        except OSError:
            return False

    def rotate_if_due(self, force: bool = False) -> None:
        with self._lock:
            if self._count == 0 or self._started_ms is None:
                return
            age = time.time() - (self._started_ms / 1000.0)
            if force or age >= FLUSH_INTERVAL_S:
                self._rotate_locked()

    def _rotate_locked(self) -> None:
        if self._count == 0 or self._started_ms is None:
            return
        self._seq += 1
        target = os.path.join(self.root, f"{self._started_ms:013d}-{self._pid}-{self._seq:04d}.jsonl")
        try:
            os.replace(self._current, target)
        except FileNotFoundError:
            # The file went away under us (a wipe, an operator's `rm`), and its
            # events with it. Start the next batch clean: keeping the old start
            # would name it for a first event long gone, and the 72-hour rule
            # could then drop it as expired the moment it is rotated.
            self._started_ms = None
            self._count = 0
            return
        except OSError:
            return
        self._started_ms = None
        self._count = 0

    @property
    def pending_count(self) -> int:
        with self._lock:
            return self._count

    # -- reading ----------------------------------------------------------

    def ready_files(self) -> list[str]:
        """Rotated batches, oldest first. Never includes any process's current file.

        `rejected/` is a subdirectory, so quarantined batches fall out of this
        listing without any name filtering.
        """
        try:
            names = os.listdir(self.root)
        except OSError:
            return []
        out = [
            os.path.join(self.root, name)
            for name in names
            if name.endswith(".jsonl") and not name.startswith("current-")
        ]
        out.sort()
        return out

    @staticmethod
    def file_started_ms(path: str) -> int:
        base = os.path.basename(path)
        try:
            return int(base.split("-", 1)[0])
        except (ValueError, IndexError):
            try:
                return int(os.path.getmtime(path) * 1000)
            except OSError:
                return int(time.time() * 1000)

    @staticmethod
    def read_events(path: str) -> list[dict]:
        return Buffer.read_events_counted(path)[0]

    @staticmethod
    def read_events_counted(path: str, limit: Optional[int] = None) -> tuple[list[dict], int]:
        """The file's events, and how many of its lines could not be read.

        Read as bytes and decoded line by line. A process killed mid-write
        leaves a truncated last line, possibly cut inside a multi-byte UTF-8
        character (lines are written with `ensure_ascii=False`); that line is
        dropped and counted, and must cost neither the rest of the batch nor
        an exception out of the flusher, which would wedge the queue on it.
        """
        events: list[dict] = []
        unreadable = 0
        try:
            with open(path, "rb") as handle:
                for raw in handle:
                    if limit is not None and len(events) >= limit:
                        break
                    raw = raw.strip()
                    if not raw:
                        continue
                    try:
                        parsed = json.loads(raw.decode("utf-8"))
                    except ValueError:  # JSONDecodeError and UnicodeDecodeError both
                        unreadable += 1
                        continue
                    if isinstance(parsed, dict):
                        events.append(parsed)
                    else:
                        unreadable += 1
        except OSError:
            return [], 0
        return events, unreadable


# --------------------------------------------------------------------------
# Sender
# --------------------------------------------------------------------------


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """Refuse every redirect.

    urllib's default handler follows 301/302/303 (and 307/308 for a GET) and
    re-sends every header but the content ones, `Authorization` included, to
    whatever host `Location` names. Ingest never redirects, so a 3xx is a
    misconfiguration or an attack, and following it would hand the bearer to
    a host other than the configured URL's.

    Every `http_error_3xx` returns None before the stdlib reads `Location`,
    so a malformed one (`http://[::1`) cannot raise `ValueError` out of the
    parser; urllib falls through to its default handler and raises
    `HTTPError` with the 3xx code, and no request is made anywhere else.
    `redirect_request` returns None too, in case a later stdlib reaches it by
    another route.
    """

    def _refuse(self, req, fp, code, msg, headers):  # noqa: ANN001
        return None

    http_error_301 = http_error_302 = http_error_303 = http_error_307 = http_error_308 = _refuse


    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: D401, ANN001
        return None


#: The only urllib opener this plugin sends a bearer through: the events
#: poster and the consent fetch. (The backup uploader speaks `http.client`
#: directly, which neither follows a redirect nor uses a proxy.)
#:
#: `ProxyHandler({})` replaces the default one, which reads `HTTP_PROXY`,
#: `HTTPS_PROXY` and `ALL_PROXY` from the environment. The agent can write
#: `$HERMES_HOME/.env` and Hermes loads it into `os.environ`, and
#: `AV_EVENTS_URL` is plain http on the private network, so an honoured proxy
#: variable would hand the bearer and the batch to the proxy in clear. Every
#: destination this plugin has is in-network: no proxy is ever legitimate.
NO_REDIRECT_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect)


def is_redirect(status: Optional[int]) -> bool:
    return status is not None and 300 <= status < 400


class SendResult:
    __slots__ = ("ok", "status", "reason")

    def __init__(self, ok: bool, status: Optional[int] = None, reason: str = "") -> None:
        self.ok = ok
        self.status = status
        self.reason = reason

    @property
    def retryable(self) -> bool:
        """Whether offering this batch again could ever succeed.

        No status means a network-level failure (DNS, refused, timeout, TLS) —
        always worth retrying. 5xx is the server's problem, 408/425/429 are
        explicit "try again". Every other 4xx is a statement about this batch or
        this token: a malformed body, a wrong tenant, an oversized payload. That
        will not change on its own, and retrying it for 72 hours only delays
        every batch queued behind it.

        401 is the exception the flusher handles before this (`auth_refused`):
        it says this *process's* token is wrong, not the batch, so the batch
        stays queued for a process that has the right one. 403 is a verdict on
        the batch (wrong tenant, source or token class) and is not retryable.

        A 3xx is refused, never followed (`NoRedirect`), and is retryable like
        a 5xx: ingest never redirects, so a redirect is a fault in front of
        it (a proxy, a moved domain), not a verdict on the batch. The batch
        waits, backing off, until the fault is fixed or it is 72 hours old;
        quarantining it would throw away good evidence.
        """
        if self.status is None:
            return True
        if self.status in RETRYABLE_STATUSES:
            return True
        if is_redirect(self.status):
            return True
        return self.status >= 500

    @property
    def redirect_refused(self) -> bool:
        """The server answered 3xx and the redirect was not followed."""
        return not self.ok and is_redirect(self.status)

    @property
    def auth_refused(self) -> bool:
        """Ingest refused the token (401), not the batch."""
        return self.status in AUTH_STATUSES


def post_events(url: str, token: str, events: list[dict]) -> SendResult:
    """POST one batch to `{url}/v1/events`, and nowhere else.

    Sent through `NO_REDIRECT_OPENER`: a 3xx is `SendResult(False, <3xx>,
    "redirect")` and the bearer never reaches the `Location` host.
    """
    body = json.dumps({"events": events}, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    request = urllib.request.Request(
        url.rstrip("/") + "/v1/events",
        data=body,
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "Authorization": f"Bearer {token}",
        },
        method="POST",
    )
    try:
        with NO_REDIRECT_OPENER.open(request, timeout=HTTP_TIMEOUT_S) as response:
            status = int(getattr(response, "status", 0) or 0)
            response.read()
            return SendResult(200 <= status < 300, status)
    except urllib.error.HTTPError as exc:
        try:
            exc.read()
        except Exception:  # noqa: BLE001 - draining the body must never raise
            pass
        code = int(getattr(exc, "code", 0) or 0)
        return SendResult(False, code, "redirect" if is_redirect(code) else "http_error")
    except Exception as exc:  # noqa: BLE001 - URLError, socket timeouts, TLS, DNS
        return SendResult(False, None, type(exc).__name__)
