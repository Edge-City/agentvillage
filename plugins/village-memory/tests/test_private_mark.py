"""The Private mark in a text's words: both copies of the gate read it by the app's rule.

The rule is the Agent Village app's (src/lib/village/private-mark.ts explicitPrivateMark, app commit 018086e81466),
which is the control plane's. The rows are the table the app's own test holds
(src/lib/village/private-mark.test.ts), kept once in this repository beside the runner that reads them too.
"""

from __future__ import annotations

import importlib.util
import json
import sys
import time
from pathlib import Path

import pytest

ROWS = Path(__file__).resolve().parents[3] / "plugins/village-bridge/tests/fixtures/private_mark_rows.json"


@pytest.fixture(params=["av-events", "village-memory"])
def gate(request, h):
    if request.param == "village-memory":
        return request.getfixturevalue("vm")
    spec = importlib.util.spec_from_file_location("av_test_private_mark_gate", h.AV_EVENTS_DIR / "_user_md_gate.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def test_every_row_of_the_rule_is_answered_as_the_app_answers_it(gate):
    rows = json.loads(ROWS.read_text(encoding="utf-8"))["rows"]
    assert len(rows) > 150 and {marked for _, marked in rows} == {True, False}
    assert [(text, gate.private_marked(text)) for text, _ in rows] == [(text, marked) for text, marked in rows]
    for value in (None, 7, ["Private: x"], b"Private: x"):
        assert gate.private_marked(value) is False


@pytest.mark.parametrize("text", [
    "Hosts may book the kiln privately on Thursday.", "PRIVATELY run tours leave from the jetty.",
    "Privately, the judges like short demos.", "Our privacy policy is on the notice board.",
    "Privacy: the badge photo is never shown.", "The points stay private, the explanation is shared.",
    "Private dinners are on Friday at the cove.", "Ask about private rooms at the desk.", "x private: y",
    "Re: Private: x", "privateд secret", "Semiprivate: x", "deprivate: x", "",
])
def test_the_letters_in_ordinary_use_or_inside_a_word_mark_nothing(gate, text):
    assert gate.private_marked(text) is False and gate.holds_private_words(text) is False


@pytest.mark.parametrize("line", [
    "Private: the warden's rota", "  PRIVATE  :  the warden's rota", "pRiVaTe:the warden's rota",
    "[Private] the warden's rota", "(private) the warden's rota", "The warden's rota (private)",
    "The warden's rota [private].", "- Private: the warden's rota", "> **Private:** the warden's rota",
    "PRIVATE the warden's rota", "Private note: the warden's rota", "Private",
])
def test_each_form_marks_on_any_line(gate, line):
    for text in (line, f"open line\n{line}", f"open line\r\n\r\n{line}\r\nmore", f"open line\u2028{line}"):
        assert gate.holds_private_words(text) is True, text


def test_the_rule_stays_quick_on_a_long_text(gate):
    for body in ("<" * 65_536, "(" * 65_536, "(" * 32_768 + "private", "x <" * 21_845, "-" * 65_536 + "x",
                 "(private)" * 7_000 + "x", "@a " * 21_000, "(private" + "_" * 65_536, "private\n" * 8_000):
        start = time.perf_counter()
        gate.private_marked(body)
        assert time.perf_counter() - start < 2, body[:12]
