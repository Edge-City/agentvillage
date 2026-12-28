"""av-godconst pure logic: pages, texts, callback data, the read's shape. Standard library only, no I/O.

Nothing here keeps a statement's text or a rating value: texts and values pass through these functions on their way
to Telegram and are never returned into the ledger. The ledger holds ids, positions, message ids and
which positions are rated: no rating value and no mark or hash of one.
"""

from __future__ import annotations

import html
import os
import re
from datetime import datetime, timedelta, timezone
from typing import Any, Iterable, Optional

#: Telegram callback_data prefix; the PTB handler is scoped to it.
PREFIX = "gcb:"
HANDLER_PATTERN = r"^gcb:"
CALLBACK_DATA_MAX_BYTES = 64
NONCE_CHARS = 8
#: gcb:r:<nonce>:<position>:<value> a rating; gcb:x / gcb:g stop / resume; gcb:s Submit (asks to confirm); gcb:y / gcb:n
#: the confirmation's yes / not yet. All with the session nonce.
_CALLBACK = re.compile(r"^gcb:(?:r:([A-Za-z0-9_-]{8}):(0|[1-9][0-9]{0,2}):([1-5])|([xgsyn]):([A-Za-z0-9_-]{8}))$")
_KINDS = {"x": "stop", "g": "resume", "s": "submit", "y": "confirm", "n": "cancel"}

#: The delivery rule's one knob (lead: pairs). A page is this many statements of the resident's order; with the app's
#: godconst-order-v2, positions (2k, 2k+1) are one agent-written and one ODIN-written statement.
PAIRS_PER_PAGE = 1
PAGE_SIZE = 2 * PAIRS_PER_PAGE

#: contracts.ts RATING_LABELS, exactly.
LABELS = {1: "Strongly oppose inclusion", 2: "Oppose inclusion", 3: "Neutral", 4: "Support inclusion", 5: "Strongly support inclusion"}
CHECK = "✅ "
IST = timezone(timedelta(hours=5, minutes=30))
#: The community's IANA zone, set on the box by the control plane; unset, village daytime is IST as before.
COMMUNITY_ZONE_ENV = "AV_COMMUNITY_TIMEZONE"
#: Village daytime (B7's opener window): a ballot's first card and every send a pass (a tick) makes go out only inside
#: it; the reply to the resident's own tap goes at once (ov#483 N2).
SEND_FROM = (8, 0)
SEND_UNTIL = (21, 30)

STATES = ("open", "submitted", "closed", "no_pool", "not_participant")
_SHA = re.compile(r"^[0-9a-f]{64}$")
_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
_STATEMENT_ID = re.compile(r"^[A-Za-z0-9_-]{1,32}$")
_CATEGORY = re.compile(r"^[a-z0-9_-]{1,64}$")
_ORDER_RULE = re.compile(r"^[A-Za-z0-9._-]{1,40}$")
TEXT_MAX = 2000
LABEL_MAX = 120
MAX_STATEMENTS = 500


# --------------------------------------------------------------------------- callback data


def rating_callback(nonce: str, position: int, value: int) -> str:
    return f"gcb:r:{nonce}:{position}:{value}"


def control_callback(kind: str, nonce: str) -> str:
    return f"gcb:{kind}:{nonce}"


def parse_callback(data: Any) -> Optional[tuple]:
    """``("rate", nonce, position, value)``, or ``(<stop|resume|submit|confirm|cancel>, nonce)``; None for anything else."""
    if not isinstance(data, str) or len(data.encode("utf-8")) > CALLBACK_DATA_MAX_BYTES:
        return None
    m = _CALLBACK.fullmatch(data)
    if m is None:
        return None
    if m.group(1) is not None:
        return ("rate", m.group(1), int(m.group(2)), int(m.group(3)))
    return (_KINDS[m.group(4)], m.group(5))


SUBMIT_LABEL = "Submit my ratings"


def rating_rows(nonce: str, position: int, make_button: Any, selected: Optional[int] = None, submit: bool = False) -> list:
    """Five buttons; `submit` adds a second row (the last card of each page: Submit is never more than a scroll away)."""
    rows = [[make_button((CHECK if selected == v else "") + str(v), rating_callback(nonce, position, v)) for v in range(1, 6)]]
    if submit:
        rows.append([make_button(SUBMIT_LABEL, control_callback("s", nonce))])
    return rows


def control_rows(nonce: str, make_button: Any, stopped: bool) -> list:
    return [[make_button(SUBMIT_LABEL, control_callback("s", nonce)),
             make_button("Resume these cards" if stopped else "Stop these cards", control_callback("g" if stopped else "x", nonce))]]


def submit_rows(nonce: str, make_button: Any) -> list:
    return [[make_button(SUBMIT_LABEL, control_callback("s", nonce))]]


def confirm_rows(nonce: str, make_button: Any) -> list:
    return [[make_button("Yes, submit", control_callback("y", nonce)), make_button("Not yet", control_callback("n", nonce))]]


# --------------------------------------------------------------------------- the read's shape


def valid_view(data: Any) -> Optional[dict]:
    """The app's read (telegram-ballot.ts TelegramBallotView), checked, or None. Unknown keys are dropped."""
    if not isinstance(data, dict) or data.get("state") not in STATES:
        return None
    state = data["state"]
    out: dict = {"state": state, "pool": None, "categories": {}, "statements": [], "ratings": {}}
    ratings = data.get("ratings", {})
    if not isinstance(ratings, dict) or len(ratings) > MAX_STATEMENTS:
        return None
    for sid, value in ratings.items():
        if not (isinstance(sid, str) and _STATEMENT_ID.fullmatch(sid) and type(value) is int and 1 <= value <= 5):
            return None
    out["ratings"] = dict(ratings)
    if state not in ("open", "submitted"):
        return out
    pool = data.get("pool")
    if not isinstance(pool, dict):
        return None
    pid, sha, closes, rule = pool.get("id"), pool.get("sha256"), pool.get("rating_closes_at"), pool.get("order_rule")
    if not (isinstance(pid, str) and _UUID.fullmatch(pid) and isinstance(sha, str) and _SHA.fullmatch(sha)):
        return None
    if closes is not None and epoch_from_iso(closes) is None:
        return None
    out["pool"] = {"id": pid, "sha256": sha, "closes_at": closes, "order_rule": rule if isinstance(rule, str) and _ORDER_RULE.fullmatch(rule) else "unknown"}
    categories = data.get("categories", [])
    if not isinstance(categories, list):
        return None
    for c in categories:
        if isinstance(c, dict) and isinstance(c.get("id"), str) and _CATEGORY.fullmatch(c["id"]) and isinstance(c.get("label"), str):
            out["categories"][c["id"]] = c["label"][:LABEL_MAX]
    statements = data.get("statements", [])
    if not isinstance(statements, list) or len(statements) > MAX_STATEMENTS:
        return None
    seen = set()
    for s in statements:
        if not isinstance(s, dict):
            return None
        sid, cat, text = s.get("id"), s.get("category"), s.get("text")
        if not (isinstance(sid, str) and _STATEMENT_ID.fullmatch(sid) and sid not in seen and isinstance(cat, str) and isinstance(text, str)
                and 0 < len(text) <= TEXT_MAX):
            return None
        seen.add(sid)
        out["statements"].append({"id": sid, "category": cat, "text": text})
    if state == "open" and not out["statements"]:
        return None
    return out


# --------------------------------------------------------------------------- pages


def page_count(n: int) -> int:
    return (n + PAGE_SIZE - 1) // PAGE_SIZE


def page_positions(page: int, n: int) -> list:
    return [p for p in range(page * PAGE_SIZE, (page + 1) * PAGE_SIZE) if p < n]


def rated_positions(order: list, ratings: dict) -> set:
    return {i for i, sid in enumerate(order) if sid in ratings}


def page_done(page: int, n: int, rated: set) -> bool:
    """The page (the latest one sent) is fully rated; no page sent yet counts as done."""
    return page < 0 or all(p in rated for p in page_positions(page, n))


def next_page(current: int, n: int, rated: set) -> Optional[int]:
    """The next page after `current` holding an unrated statement (one rated on the web page is skipped), or None."""
    for page in range(current + 1, page_count(n)):
        if any(p not in rated for p in page_positions(page, n)):
            return page
    return None


def to_send(page: int, n: int, rated: set, sent: Iterable) -> list:
    """The positions of `page` that still need a card: not rated (on the web) and not already sent."""
    have = {int(p) for p in sent}
    return [p for p in page_positions(page, n) if p not in rated and p not in have]


# --------------------------------------------------------------------------- times


def epoch_from_iso(value: Any) -> Optional[float]:
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        stamp = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    return None if stamp.tzinfo is None else stamp.timestamp()
#: Zone names already checked (the name: its zone, or None when refused); a refused one is logged once.
_COMMUNITY_ZONES: dict = {}


def community_zone():
    """The community's zone: `AV_COMMUNITY_TIMEZONE` when it is an `Area/Location` name this box's tz database
    knows in exactly that spelling, daylight time included (skills/index-network/scripts/community.ts applies the
    same rule; tests/community-zone-vectors.json holds the cases). Unset, blank or Asia/Kolkata: IST, fixed. A value
    that is set and refused (a typo, `UTC`, an offset, no tz database on the box) is logged once and gives IST."""
    name = os.environ.get(COMMUNITY_ZONE_ENV, "").strip()
    if not name or name == "Asia/Kolkata":
        return IST
    if name not in _COMMUNITY_ZONES:
        import logging
        import re as _re

        zone = None
        if len(name) <= 64 and _re.fullmatch(r"[A-Z][A-Za-z0-9_+-]*(?:/[A-Z][A-Za-z0-9_+-]*){1,2}", name):
            try:
                from zoneinfo import ZoneInfo, available_timezones

                zone = ZoneInfo(name) if name in available_timezones() else None
            except Exception:  # noqa: BLE001 - no tz database, or a zone file that will not load
                zone = None
        if zone is None:
            logging.getLogger("agentvillage.community").warning(
                "%s=%r is not an Area/Location zone this box's tz database knows; using Asia/Kolkata",
                COMMUNITY_ZONE_ENV, name[:80])
        _COMMUNITY_ZONES[name] = zone
    zone = _COMMUNITY_ZONES[name]
    return IST if zone is None else zone


def in_send_window(now: float) -> bool:
    local = datetime.fromtimestamp(now, tz=community_zone())
    minutes = local.hour * 60 + local.minute
    return SEND_FROM[0] * 60 + SEND_FROM[1] <= minutes < SEND_UNTIL[0] * 60 + SEND_UNTIL[1]


def ist_label(epoch: float) -> str:
    """`21:00 IST, Wed 2 Dec` in the community's zone; another zone is named by its own abbreviation (`PST`)."""
    zone = community_zone()
    local = datetime.fromtimestamp(epoch, tz=zone)
    name = "IST" if zone is IST else (local.tzname() or "UTC")
    return f"{local.strftime('%H:%M')} {name}, {local.strftime('%a')} {local.day} {local.strftime('%b')}"


# --------------------------------------------------------------------------- texts (HTML, escaped)


def _esc(lines: list) -> str:
    return "\n".join(html.escape(line, quote=False) for line in lines)


def header_text(n: int, closes_at: Optional[float]) -> str:
    lines = [
        f"Village constitution: {n} statements to rate",
        "",
        "Tap one button per statement, from 1 to 5. Rate as many as you can: an unrated statement counts as no opinion. "
        "Tap again to change a rating. You won't see who wrote each statement.",
        "",
    ]
    lines += [f"{v}  {label}" for v, label in LABELS.items()]
    lines += [
        "",
        f"You'll get {PAGE_SIZE} statements at a time; the next ones arrive once you've rated these. "
        "Each tap is saved on your ballot straight away, the same ballot as on the Constitution page. "
        "When you're done, press Submit my ratings: you can submit with some statements unrated.",
    ]
    if closes_at is not None:
        lines += ["", f"Open until {ist_label(closes_at)}."]
    lines += ["", "Private: only you and the research team see your ratings. Your agent does not see these cards."]
    return _esc(lines)


def card_text(position: int, n: int, category_label: str, text: str) -> str:
    return _esc([f"Statement {position + 1} of {n} · {category_label}", "", text, "",
                 "1 strongly oppose inclusion · 3 neutral · 5 strongly support inclusion"])


def done_text(n: int) -> str:
    return _esc([f"All {n} statements rated. Thank you.",
                 "Press Submit my ratings to make them final, or change any rating first by tapping again."])


def end_text(rated: int, n: int) -> str:
    return _esc([f"That's every statement. You rated {rated} of {n}; the others count as no opinion.",
                 "You can still tap any card above, then press Submit my ratings to make them final."])


def confirm_text(rated: int, n: int) -> str:
    return _esc([f"Submit your ratings now? You rated {rated} of {n}; unrated statements count as no opinion.",
                 "Once submitted, your ratings are final and can no longer change, here or on the Constitution page."])


def submitted_text(n_rated: Optional[int] = None, n: Optional[int] = None) -> str:
    """`n_rated` is the app's count from the submit's answer (never the box's own tally)."""
    if isinstance(n_rated, int) and isinstance(n, int):
        return _esc([f"Submitted: {n_rated} of {n} rated. Thank you: your ratings are final."])
    return _esc(["Submitted. Thank you: your ratings are final."])


def stopped_text() -> str:
    return _esc(["Stopped: no more statement cards. Your ratings are kept, and you can still rate on the Constitution page."])


# --------------------------------------------------------------------------- non-voter elicitation cards (GC-ELICIT §11.4)
#
# A second, independent mode: after a non-voter's elicitation window settles, the control plane writes
# ``av-events/godconst/elicit-cards.json`` and the box offers those statements as rating cards. Its own callback prefix,
# its own ledger; the official ballot (``gcb:``) is never touched.

ELICIT_PREFIX = "gce:"
ELICIT_HANDLER_PATTERN = r"^gce:"
#: gce:r:<nonce>:<position>:<value> a rating; gce:x:<nonce> Stop (ends the cards for this elicitation).
_ELICIT_CALLBACK = re.compile(r"^gce:(?:r:([A-Za-z0-9_-]{8}):(0|[1-9][0-9]{0,2}):([1-5])|x:([A-Za-z0-9_-]{8}))$")
STOP_LABEL = "Stop these cards"


def elicit_rating_callback(nonce: str, position: int, value: int) -> str:
    return f"gce:r:{nonce}:{position}:{value}"


def elicit_stop_callback(nonce: str) -> str:
    return f"gce:x:{nonce}"


def parse_elicit_callback(data: Any) -> Optional[tuple]:
    """``("rate", nonce, position, value)`` or ``("stop", nonce)``; None for anything else."""
    if not isinstance(data, str) or len(data.encode("utf-8")) > CALLBACK_DATA_MAX_BYTES:
        return None
    m = _ELICIT_CALLBACK.fullmatch(data)
    if m is None:
        return None
    if m.group(1) is not None:
        return ("rate", m.group(1), int(m.group(2)), int(m.group(3)))
    return ("stop", m.group(4))


def elicit_rating_rows(nonce: str, position: int, make_button: Any, selected: Optional[int] = None) -> list:
    """Five buttons 1..5 (the ballot's labels); `selected` (the saved rating, memory only) carries the check."""
    return [[make_button((CHECK if selected == v else "") + str(v), elicit_rating_callback(nonce, position, v)) for v in range(1, 6)]]


def elicit_header_rows(nonce: str, make_button: Any) -> list:
    return [[make_button(STOP_LABEL, elicit_stop_callback(nonce))]]


def _positive_int(value: Any) -> bool:
    return type(value) is int and value > 0


def valid_trigger(data: Any) -> Optional[dict]:
    """The control plane's ``elicit-cards.json`` (§11.2), checked, or None. Unknown keys are dropped."""
    if not isinstance(data, dict):
        return None
    eid, pid, window, ids, expires = (data.get(k) for k in ("elicitation_id", "pool_id", "window_ms", "statement_ids", "expires_ms"))
    if not (isinstance(eid, str) and _UUID.fullmatch(eid) and isinstance(pid, str) and _UUID.fullmatch(pid)):
        return None
    if not (_positive_int(window) and _positive_int(expires)):
        return None
    if not isinstance(ids, list) or not 0 < len(ids) <= MAX_STATEMENTS:
        return None
    if not all(isinstance(s, str) and _STATEMENT_ID.fullmatch(s) for s in ids) or len(set(ids)) != len(ids):
        return None
    return {"elicitation_id": eid, "pool_id": pid, "window_ms": window, "statement_ids": list(ids), "expires_ms": expires}


def valid_cards(data: Any, statement_ids: Iterable) -> Optional[list]:
    """The cards read (``{statements: [{statement_id, text, origin, saved_rating|null}]}``, in the participant's order),
    checked and kept to `statement_ids`, as ``[{"id", "text", "saved"}]`` in the read's order; None when the shape is
    wrong. The origin (who wrote it) is dropped: the cards are blind."""
    if not isinstance(data, dict) or not isinstance(data.get("statements"), list) or len(data["statements"]) > MAX_STATEMENTS:
        return None
    wanted = set(statement_ids)
    out, seen = [], set()
    for s in data["statements"]:
        if not isinstance(s, dict):
            return None
        sid, text, saved = s.get("statement_id"), s.get("text"), s.get("saved_rating")
        if not (isinstance(sid, str) and _STATEMENT_ID.fullmatch(sid) and sid not in seen and isinstance(text, str) and 0 < len(text) <= TEXT_MAX):
            return None
        if saved is not None and not (type(saved) is int and 1 <= saved <= 5):
            return None
        seen.add(sid)
        if sid in wanted:
            out.append({"id": sid, "text": text, "saved": saved})
    return out


#: Said once, in the header. Residents' feedback, Nov 2026: the earlier texts were long, repeated a label on every card,
#: and showed an "Open until" time that was only the box's 24 h file expiry (the app sets no deadline). Since cards-first
#: (DATA-547, 5 Nov 2026) the header is the first message of the elicitation the resident sees, before the agent's
#: questions, so it says what the cards are for rather than calling them a follow-up.
ELICIT_HEADLINE = "Help shape the god agents for future Edge City popup villages: rate a few rules (optional)"
SCALE_LINE = "1 strongly oppose · 3 neutral · 5 strongly support"


# The follow-up cards never count or number the statements: the whole pool is offered and the resident rates as many
# as they like, so a total or a "Statement 3" reads as a chore (app's v5 pilot, 30 Oct 2026).
def elicit_header_text() -> str:
    lines = [ELICIT_HEADLINE, "",
             "Rate as many as you like, skip any. Only the research team sees your ratings.", ""]
    lines += [f"{v}  {label}" for v, label in LABELS.items()]
    return _esc(lines)


#: "ODIN" (any case, whole word; a leading "the" and a trailing "agent" folded in) on a follow-up card reads "the god agent" (Amita, 5 Nov 2026:
#: residents see "a god agent", never ODIN). Display only: the statement's stored text, its id and the official ballot's
#: cards are unchanged, so ratings stay keyed to the same statement.
#: "an ODIN" reads "a god agent", "ODINs" reads "god agents", and a prefix stays with its article: "a non-ODIN agent" reads
#: "a non-god agent", "an anti-ODIN rule" reads "an anti-god-agent rule".
_ODIN = re.compile(r"\b(?:(?P<article>the|an?)\s+)?(?P<prefix>\w+-)?odin(?:(?P<many>s|\s+agents)|(?P<agent>\s+agent))?\b", re.IGNORECASE)
#: What stands before a sentence's first word: its start, with a bracket or a dash opened there, or an opening quote.
_SENTENCE_START = re.compile(r"(?:(?:^|[.!?:]\s+|\n\s*)[(\[-]?|(?:^|[\s(\[])[\"'“‘])\s*$")


def god_agent_text(text: str) -> str:
    """`text` with every ODIN as "the god agent" ("The god agent" where a sentence starts); "ODIN's" keeps its 's."""
    def swap(m: "re.Match[str]") -> str:
        article, prefix, many = (m.group("article") or "").lower(), m.group("prefix") or "", m.group("many")
        if article == "an" and not prefix:
            article = "a"  # "god" follows it; before a prefix the statement's own article is already the right one
        elif not (article or prefix or many):
            article = "the"
        noun = "god agents" if many else "god-agent" if prefix and not m.group("agent") else "god agent"
        shown = f"{article} {prefix}{noun}".strip()
        return shown[0].upper() + shown[1:] if _SENTENCE_START.search(text[:m.start()]) else shown
    return _ODIN.sub(swap, text)


def elicit_card_text(text: str) -> str:
    return _esc([god_agent_text(text), "", SCALE_LINE])


#: Cards first (DATA-547): the end lines say what comes next, the agent's questions (Amita, 5 Nov 2026).
ELICIT_NEXT = "Next, your agent will share a few tough calls a god agent might face."


def elicit_done_text() -> str:
    return _esc([f"All rated. Thank you! {ELICIT_NEXT}"])


def elicit_stopped_text() -> str:
    return _esc([f"Stopped. The ratings you gave are kept. {ELICIT_NEXT}"])
