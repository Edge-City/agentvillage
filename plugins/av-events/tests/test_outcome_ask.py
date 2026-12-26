"""DATA-42 (ruling R2): the evening outcome ask, the plugin's half (`_outcome_ask`).

The trigger's half (the pick, the stage file, the prompts) is
`skills/index-network/scripts/tests/outcome-ask.test.ts`.

The last two sections close the review's two flags: "integrity / trust
boundary (forged stage file)" and "integrity / trust boundary" (armed files,
the asks on file, answers). Every file here is in the agent's own home, where
the model can write.
"""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import sys
import time
import types
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

TENANT = "tenant-0b7d"
JOB = "ab12cd34ef56"
OTHER_JOB = "0123456789ab"
OPP = "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d"
OUTCOME = f"opp-outcome:{OPP}"
QUESTION = "Did you and Arjun meet? Reply met, not useful, or missed."
#: M2b: what a version 2 stage (the writer turned on) carries for a connection Index names no intent for.
NOT_LINKED = {"intention_id": None, "intention_reason": "not_linked"}
#: M2b fix round 1: what every ask carries today. The trigger writes version 1
#: (STAGE_FORMAT_V2 off), which carries no intention information.
NOT_RECORDED = {"intention_id": None, "intention_reason": "not_recorded"}


def shown(name: str = "Arjun") -> str:
    """The stage's `question_sha256` for the question the trigger showed with
    `name`: the plain SHA-256 of its key, computed here independently."""
    return hashlib.sha256(f"did you and {name.lower()} meet? reply met, not useful, or missed".encode("utf-8")).hexdigest()
IST = timezone(timedelta(hours=5, minutes=30))


@pytest.fixture(autouse=True)
def _text_ask_on(monkeypatch):
    """Superseded by the suggestion rating cards (test_rating_cards.py): the text ask's arming,
    answers and pass run only with AV_OUTCOME_TEXT_ASK on."""
    monkeypatch.setenv("AV_OUTCOME_TEXT_ASK", "1")

#: `cron/executions.py`'s table with the `delivery_outcome` column later tags add.
SCHEMA = """CREATE TABLE executions (
    id TEXT PRIMARY KEY, job_id TEXT NOT NULL, source TEXT NOT NULL, process_id TEXT NOT NULL,
    pid INTEGER NOT NULL, process_started_at INTEGER,
    status TEXT NOT NULL CHECK(status IN ('claimed','running','completed','failed','unknown')),
    claimed_at TEXT NOT NULL, started_at TEXT, finished_at TEXT, error TEXT{extra})"""


def stamp(epoch: float) -> str:
    """How Hermes writes it: local offset and all."""
    return datetime.fromtimestamp(epoch, timezone.utc).astimezone(IST).isoformat()


def utc(epoch: float) -> str:
    return datetime.fromtimestamp(epoch, timezone.utc).isoformat().replace("+00:00", "Z")


class Tenant:
    """A `$HERMES_HOME` with the installer's evening job and Hermes's executions ledger."""

    def __init__(self, home, *, delivery_column: bool = True, name: str = "Edge — evening questions", installed: bool = True):
        self.home = home
        self.cron = home / "cron"
        self.cron.mkdir(parents=True, exist_ok=True)
        self.state = home / "av-events"
        self.state.mkdir(exist_ok=True)
        self.delivery_column = delivery_column
        with sqlite3.connect(self.cron / "executions.db") as conn:
            conn.execute(SCHEMA.format(extra=", delivery_outcome TEXT" if delivery_column else ""))
        (self.cron / "jobs.json").write_text(json.dumps({"jobs": [{"id": JOB, "name": name}, {"id": OTHER_JOB, "name": "Edge — daily digest"}]}))
        (self.state / "installed_jobs.json").write_text(json.dumps({"ids": [JOB, OTHER_JOB] if installed else [OTHER_JOB]}))

    @property
    def stage_file(self):
        return self.state / "proactive" / "outcome-ask-evening.json"

    def stage_body(self, *, at: float | None = None, subjects=None, name: str = "Arjun", **over) -> dict:
        """The trigger's stage: version 1, two-key subjects (what the trigger
        writes, STAGE_FORMAT_V2 off), unless a subject carries the intention
        keys; then version 2 (the writer turned on). `v` can be overridden."""
        staged = time.time() - 5 if at is None else at
        subjects = subjects or [{"outcome_id": OUTCOME, "opportunity_id": OPP}]
        keyed = any(isinstance(s, dict) and ("intention_id" in s or "intention_reason" in s) for s in subjects)
        body = {
            "v": 2 if keyed else 1, "action": "evening", "date": datetime.fromtimestamp(staged, IST).date().isoformat(),
            "staged_at": utc(staged), "asked_by": "outcome_cron", "window_days": 1, "question_sha256": shown(name),
            "subjects": subjects,
        }
        body.update(over)
        return body

    def write_private(self, path, body) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(body if isinstance(body, str) else json.dumps(body))
        os.chmod(path, 0o600)

    def stage(self, **kwargs) -> None:
        self.write_private(self.stage_file, self.stage_body(**kwargs))

    def start(self, execution: str, *, at: float | None = None, job: str = JOB) -> None:
        begin = time.time() - 30 if at is None else at
        values = [execution, job, "tick", "p", 1, None, "running", stamp(begin), stamp(begin + 1), None, None]
        if self.delivery_column:
            values.append(None)
        with sqlite3.connect(self.cron / "executions.db") as conn:
            conn.execute(f"INSERT OR IGNORE INTO executions VALUES ({','.join('?' * len(values))})", values)

    def finish(self, execution: str, *, at: float | None = None, status: str = "completed", delivery: str | None = "delivered", job: str = JOB) -> None:
        end = time.time() if at is None else at
        self.start(execution, at=end - 40, job=job)
        with sqlite3.connect(self.cron / "executions.db") as conn:
            if self.delivery_column:
                conn.execute("UPDATE executions SET status=?, finished_at=?, delivery_outcome=? WHERE id=?", (status, stamp(end), delivery, execution))
            else:
                conn.execute("UPDATE executions SET status=?, finished_at=? WHERE id=?", (status, stamp(end), execution))

    def asked_ledger(self) -> dict:
        path = self.state / "proactive" / "outcome-asked.json"
        return json.loads(path.read_text())["asked"] if path.exists() else {}

    @property
    def armed_dir(self):
        return self.state / "outcome-ask" / "armed"

    def armed(self) -> list[str]:
        return sorted(os.listdir(self.armed_dir)) if self.armed_dir.exists() else []


@pytest.fixture()
def tenant(home):
    return Tenant(home)


@pytest.fixture()
def live(plugin, ctx, monkeypatch):
    monkeypatch.setenv("AV_EVENTS_TOKEN", "test-token")
    monkeypatch.setenv("TENANT_ID", TENANT)
    monkeypatch.setenv("HERMES_SESSION_CHAT_TYPE", "dm")
    plugin.register(ctx)
    ctx.fire("on_session_start", session_id="tg1", model="m", platform="telegram")
    return plugin


def module(plugin):
    return sys.modules[f"{plugin.__name__}._outcome_ask"]


def events(av, plugin, event_type=None):
    found = av.read_buffer(plugin._COLLECTOR)
    return [e for e in found if event_type is None or e["event_type"] == event_type]


def evening_reply(ctx, tenant, execution: str, text: str = QUESTION, job: str = JOB, start: bool = True) -> None:
    if start:
        tenant.start(execution, job=job)
    session = f"cron_{job}_20261014_190000"
    ctx.fire("on_session_start", session_id=session, model="m", platform="cron")
    ctx.fire("post_llm_call", session_id=session, task_id=f"cron:{job}:{execution}", turn_id="t1",
             user_message="the job prompt", assistant_response=text, model="m", platform="cron", conversation_history=[])


def resident_says(ctx, text: str, *, session: str = "tg1", platform: str = "telegram", history=None) -> None:
    ctx.fire("pre_llm_call", session_id=session, task_id=session, turn_id=f"turn-{uuid.uuid4().hex[:8]}", user_message=text,
             platform=platform, model="m", conversation_history=history if history is not None else [{"role": "user", "content": text}])


def ask_delivered(live, ctx, tenant, *, execution=None, delivery="delivered", **stage) -> str:
    execution = execution or uuid.uuid4().hex
    tenant.stage(**stage)
    evening_reply(ctx, tenant, execution)
    tenant.finish(execution, delivery=delivery)
    live._COLLECTOR.outcome_tick()
    return execution


def notes(plugin) -> list[dict]:
    return module(plugin).pending_answers()


# -- the ask ------------------------------------------------------------------


@pytest.mark.parametrize("delivery", ["delivered", "queued"])
def test_the_ask_is_emitted_only_once_delivered_or_queued(live, ctx, tenant, av, delivery):
    execution = uuid.uuid4().hex
    tenant.stage()
    evening_reply(ctx, tenant, execution)
    assert not tenant.stage_file.exists()
    assert tenant.armed() == [f"{execution}.json"]
    # Before the ledger says so, nothing is emitted.
    live._COLLECTOR.outcome_tick()
    assert events(av, live, "outcome.asked") == []
    tenant.finish(execution, delivery=delivery)
    assert live._COLLECTOR.outcome_tick().get("asked") == 1
    [asked] = events(av, live, "outcome.asked")
    [out] = [e for e in events(av, live, "message.out") if e["session_id"].startswith("cron_")]
    assert asked["payload"] == {"message_hash": out["payload"]["content_hash"], "window_days": 1, "asked_by": "outcome_cron", "intention_reason": "not_recorded"}
    assert asked["intention_id"] is None
    assert asked["payload"]["message_hash"] and len(asked["payload"]["message_hash"]) == 64
    assert asked["outcome_id"] == OUTCOME and asked["opportunity_id"] == OPP
    assert asked["run_id"] == f"cron:{JOB}:{execution}"
    assert asked["session_id"] == f"cron_{JOB}_20261014_190000"
    assert asked["evidence_class"] == "agent_report" and asked["actor"] == "agent"
    assert uuid.UUID(asked["event_id"]).version == 7
    assert QUESTION not in json.dumps(asked)
    assert list(tenant.asked_ledger()) == [OPP]
    assert tenant.armed() == []
    # A second pass (or a second process) emits nothing more.
    live._COLLECTOR.outcome_tick()
    assert len(events(av, live, "outcome.asked")) == 1


def test_the_asks_times_come_from_hermess_ledger_not_from_a_file(live, ctx, tenant, av):
    execution = uuid.uuid4().hex
    tenant.stage()
    evening_reply(ctx, tenant, execution)
    end = time.time() + 0.5
    tenant.finish(execution, at=end)
    live._COLLECTOR.outcome_tick()
    [asked] = events(av, live, "outcome.asked")
    assert asked["occurred_at"] == asked["occurred_at_latest"]
    assert abs(datetime.fromisoformat(asked["occurred_at"].replace("Z", "+00:00")).timestamp() - end) < 0.01


def test_nothing_on_silent(live, ctx, tenant, av):
    execution = uuid.uuid4().hex
    tenant.stage()
    evening_reply(ctx, tenant, execution, "[SILENT]")
    assert not tenant.stage_file.exists()
    assert tenant.armed() == []
    tenant.finish(execution, delivery="suppressed")
    live._COLLECTOR.outcome_tick()
    assert events(av, live, "outcome.asked") == []
    assert tenant.asked_ledger() == {}


NOT_THE_QUESTION = {
    "a second person added": "Hi! Did you and Arjun meet? Also, did you get to talk to Priya? Reply met, not useful, or missed.",
    "a reminder about someone else": "Priya is still waiting to hear from you. [message Priya](https://t.me/x)",
    "Hermes's error text": "Sorry, I hit an error and could not finish this note.",
    "the question with a line after it": f"{QUESTION}\n\nHave a good evening!",
    "the question with a greeting before it": f"Good evening! {QUESTION}",
    "a name over 64 characters": f"Did you and {'A' * 65} meet? Reply met, not useful, or missed.",
    "no name": "Did you and meet? Reply met, not useful, or missed.",
    "the question twice": f"{QUESTION}\n{QUESTION}",
    "a second question inside the name slot": "Did you and Maya meet? Also did you and Ravi meet? Reply met, not useful, or missed.",
    "a reminder inside the name slot": "Did you and Maya meet? Priya is still waiting on you. Reply met, not useful, or missed.",
}


@pytest.mark.parametrize("label", sorted(NOT_THE_QUESTION))
def test_a_reply_that_is_not_the_fixed_question_is_treated_as_silent(live, ctx, tenant, av, label):
    execution = uuid.uuid4().hex
    tenant.stage()
    evening_reply(ctx, tenant, execution, NOT_THE_QUESTION[label])
    assert not tenant.stage_file.exists(), label
    assert tenant.armed() == [], label
    tenant.finish(execution)
    live._COLLECTOR.outcome_tick()
    assert events(av, live, "outcome.asked") == [], label
    # The subject stays due: nothing in the asked ledger.
    assert tenant.asked_ledger() == {}


def test_the_question_with_surrounding_whitespace_still_arms(live, ctx, tenant, av):
    execution = uuid.uuid4().hex
    tenant.stage()
    evening_reply(ctx, tenant, execution, f"\n  {QUESTION}  \n")
    tenant.finish(execution)
    assert live._COLLECTOR.outcome_tick().get("asked") == 1


def test_the_question_pattern_is_the_one_shared_constant(plugin):
    """`outcome_question.json` is also what the bun test pins the evening
    prompt's sentence against (`install/tests/proactive_jobs.test.ts`)."""
    mod = module(plugin)
    seed = json.loads(open(mod.QUESTION_FILE, encoding="utf-8").read())
    assert seed["sentence"] == r"Did you and [^?\n]{1,64} meet\? [Rr][Ee][Pp][Ll][Yy] met, not useful, or missed\.?"
    assert mod.QUESTION_PATTERN.pattern == f"^(?:{seed['sentence']})$"
    assert mod.QUESTION_SEARCH.pattern == seed["sentence"]
    assert "marker" not in seed  # round 3: no marker gate; a quote is judged by its question alone
    assert mod.is_the_question(QUESTION)
    assert mod.is_the_question(f"Did you and {'A' * 64} meet? Reply met, not useful, or missed.")
    assert not mod.is_the_question(None)


QUESTION_CASES = json.loads(open(os.path.join(os.path.dirname(__file__), "..", "outcome_question.json"), encoding="utf-8").read())["cases"]


@pytest.mark.parametrize("case", QUESTION_CASES["arm"], ids=lambda case: case["key"])
def test_the_shared_cases_that_arm(plugin, case):
    """Bold, a trailing emoji, no final full stop, a non-breaking space, a
    lower-case "reply", quotes around the whole question: the same table, with
    the same keys and hashes, that the bun test checks against the trigger."""
    mod = module(plugin)
    reply = case["reply"]
    assert mod.is_the_question(reply), reply
    assert mod.question_key(mod.normalise_reply(reply)) == case["key"]
    assert mod.question_sha256(mod.normalise_reply(reply)) == case["sha256"] == hashlib.sha256(case["key"].encode("utf-8")).hexdigest()


@pytest.mark.parametrize("reply", QUESTION_CASES["mismatch"]["replies"])
def test_the_shared_cases_that_fit_the_sentence_but_are_not_the_question_shown(live, ctx, tenant, av, reply):
    """Round 3 item 1: other text in the name slot with no question mark (a
    second person in brackets, a reminder, a markdown link) fits the pattern;
    only the trigger's `question_sha256` refuses it."""
    mod = module(live)
    name = QUESTION_CASES["mismatch"]["shown_name"]
    assert mod.is_the_question(reply)
    assert mod.question_sha256(mod.normalise_reply(reply)) != shown(name)
    execution = uuid.uuid4().hex
    tenant.stage(name=name)
    evening_reply(ctx, tenant, execution, reply)
    assert not tenant.stage_file.exists() and tenant.armed() == []
    tenant.finish(execution)
    live._COLLECTOR.outcome_tick()
    assert events(av, live, "outcome.asked") == []


@pytest.mark.parametrize("reply", [
    "Did you and Maya meet? Reply met, not useful, or missed.",
    "Did you and **Maya** meet? Reply met, not useful, or missed.",
    "**Did you and Maya meet? Reply met, not useful, or missed.** \U0001f642",
    # DATA-373 SF1: the evening prompt's manage line, added by a model slip, does not stop the ask.
    "Did you and Maya meet? Reply met, not useful, or missed.\n\n(Evening questions message - you can ask me to stop or manage it)",
])
def test_the_question_shown_arms_with_its_name_bold_or_plain(live, ctx, tenant, av, reply):
    execution = uuid.uuid4().hex
    tenant.stage(name="Maya")
    evening_reply(ctx, tenant, execution, reply)
    tenant.finish(execution)
    assert live._COLLECTOR.outcome_tick().get("asked") == 1


def test_a_stage_without_the_question_hash_does_not_arm(live, ctx, tenant, av):
    body = tenant.stage_body()
    del body["question_sha256"]
    tenant.write_private(tenant.stage_file, body)
    evening_reply(ctx, tenant, uuid.uuid4().hex)
    assert not tenant.stage_file.exists() and tenant.armed() == []


@pytest.mark.parametrize("reply", QUESTION_CASES["unarmed"])
def test_the_shared_cases_that_stay_unarmed(plugin, reply):
    """A second question in the name slot, a newline, text after, a greeting
    before, Hermes's wrapper, an unbalanced wrapper."""
    assert not module(plugin).is_the_question(reply), reply


@pytest.mark.parametrize("reply", [
    "**Did you and Arjun meet? Reply met, not useful, or missed.** \U0001f642",
    "Did you and Arjun meet?\u00a0reply met, not useful, or missed",
    "\u201cDid you and **Arjun** meet? Reply met, not useful, or missed.\u201d",
])
def test_a_normal_variation_arms_and_the_hash_stays_the_replys_own(live, ctx, tenant, av, reply):
    execution = uuid.uuid4().hex
    tenant.stage()
    evening_reply(ctx, tenant, execution, reply)
    tenant.finish(execution)
    assert live._COLLECTOR.outcome_tick().get("asked") == 1
    [asked] = events(av, live, "outcome.asked")
    [out] = [e for e in events(av, live, "message.out") if e["session_id"].startswith("cron_")]
    assert asked["payload"]["message_hash"] == out["payload"]["content_hash"] == live._COLLECTOR.keyed_hash(reply)


@pytest.mark.parametrize("status,delivery", [("completed", "failed"), ("completed", "suppressed"), ("completed", "not_configured"),
                                             ("completed", None), ("failed", "delivered"), ("unknown", None)])
def test_nothing_on_failed_delivery_and_the_subject_stays_due(live, ctx, tenant, av, status, delivery):
    execution = uuid.uuid4().hex
    tenant.stage()
    evening_reply(ctx, tenant, execution)
    tenant.finish(execution, status=status, delivery=delivery)
    assert live._COLLECTOR.outcome_tick().get("not_delivered") == 1
    assert events(av, live, "outcome.asked") == []
    # Not in the asked ledger, so the trigger asks again the next evening.
    assert tenant.asked_ledger() == {}
    assert tenant.armed() == []


@pytest.mark.parametrize("label", ["readable by others", "not JSON", "not the ledger's shape"])
def test_a_refused_asked_ledger_is_left_alone_and_the_ask_still_emitted(live, ctx, tenant, av, label):
    """F9: replacing it with only the new entry would make every subject in it due again."""
    path = tenant.state / "proactive" / "outcome-asked.json"
    old = {"v": 1, "asked": {f"old{i}": "2026-10-01T13:30:00Z" for i in range(30)}}
    body = {"readable by others": json.dumps(old), "not JSON": "{not json", "not the ledger's shape": json.dumps({"v": 1, "asked": ["old0"]})}[label]
    tenant.write_private(path, body)
    if label == "readable by others":
        os.chmod(path, 0o644)
    before = path.read_bytes()
    execution = uuid.uuid4().hex
    tenant.stage()
    evening_reply(ctx, tenant, execution)
    tenant.finish(execution)
    codes = live._COLLECTOR.outcome_tick()
    assert codes.get("asked") == 1 and codes.get("asked_ledger_refused") == 1, codes
    assert len(events(av, live, "outcome.asked")) == 1
    assert path.read_bytes() == before
    assert tenant.armed() == []


def test_an_asked_ledger_that_cannot_be_written_still_emits_the_ask_once(live, ctx, tenant, av, monkeypatch):
    def refuse(path, data):
        raise PermissionError("read-only")

    mod = module(live)
    real = mod._write
    monkeypatch.setattr(mod, "_write", lambda path, data: refuse(path, data) if path.endswith("outcome-asked.json") else real(path, data))
    execution = uuid.uuid4().hex
    tenant.stage()
    evening_reply(ctx, tenant, execution)
    tenant.finish(execution)
    assert live._COLLECTOR.outcome_tick().get("asked_ledger_unwritable") == 1
    live._COLLECTOR.outcome_tick()
    assert len(events(av, live, "outcome.asked")) == 1
    assert tenant.armed() == []


def test_a_hermes_without_the_delivery_column_counts_a_completed_run(plugin, ctx, home, monkeypatch, av):
    monkeypatch.setenv("AV_EVENTS_TOKEN", "test-token")
    plugin.register(ctx)
    tenant = Tenant(home, delivery_column=False)
    execution = uuid.uuid4().hex
    tenant.stage()
    evening_reply(ctx, tenant, execution)
    tenant.finish(execution)
    plugin._COLLECTOR.outcome_tick()
    assert len(events(av, plugin, "outcome.asked")) == 1


def test_a_stale_stage_file_is_ignored_and_removed(live, ctx, tenant, av):
    execution = uuid.uuid4().hex
    tenant.start(execution, at=time.time() - 30 * 60)
    tenant.stage(at=time.time() - 20 * 60)
    evening_reply(ctx, tenant, execution, start=False)
    assert not tenant.stage_file.exists()
    assert tenant.armed() == []
    # The tick sweeps one no run ever reached, too.
    tenant.stage(at=time.time() - 16 * 60)
    live._COLLECTOR.outcome_tick()
    assert not tenant.stage_file.exists()
    tenant.finish(execution)
    live._COLLECTOR.outcome_tick()
    assert events(av, live, "outcome.asked") == []


def test_two_runs_racing_for_one_stage_arm_it_once(live, tenant):
    mod = module(live)
    collector = live._COLLECTOR
    tenant.stage()
    tenant.start("a" * 32)
    tenant.start("b" * 32)
    args = dict(reply=QUESTION, hasher=collector.keyed_hash, capture="sanitized", now=time.time())
    first = mod.arm(collector.config.state_dir, str(tenant.home), session_id="s", task_id=f"cron:{JOB}:{'a' * 32}", **args)
    second = mod.arm(collector.config.state_dir, str(tenant.home), session_id="s", task_id=f"cron:{JOB}:{'b' * 32}", **args)
    assert (first, second) == ("armed", "no_stage")
    assert tenant.armed() == [f"{'a' * 32}.json"]


def test_only_the_installers_evening_job_arms(plugin, ctx, home, monkeypatch, av):
    monkeypatch.setenv("AV_EVENTS_TOKEN", "test-token")
    plugin.register(ctx)
    # A participant's job named exactly like the installer's: its id was never recorded.
    tenant = Tenant(home, installed=False)
    tenant.stage()
    evening_reply(ctx, tenant, uuid.uuid4().hex)
    assert tenant.stage_file.exists() and tenant.armed() == []
    # Another installer job (the brief) never arms either.
    evening_reply(ctx, tenant, uuid.uuid4().hex, job=OTHER_JOB)
    assert tenant.stage_file.exists() and tenant.armed() == []


def test_cron_sessions_are_handled_explicitly(live, ctx, tenant, av):
    """A cron run's reply arms (from `post_llm_call`), its prompt is never an
    answer (from `pre_llm_call`), and a chat turn never arms."""
    tenant.stage()
    tenant.start("c" * 32)
    session = f"cron_{JOB}_20261014_190000"
    ctx.fire("pre_llm_call", session_id=session, task_id=f"cron:{JOB}:{'c' * 32}", user_message="met", platform="cron",
             model="m", conversation_history=[{"role": "user", "content": "met"}])
    assert notes(live) == []
    ctx.fire("post_llm_call", session_id="tg1", task_id=f"cron:{JOB}:{'c' * 32}", assistant_response=QUESTION, platform="telegram")
    assert tenant.armed() == [] and tenant.stage_file.exists()
    evening_reply(ctx, tenant, "c" * 32, start=False)
    assert tenant.armed() == [f"{'c' * 32}.json"]


def test_metadata_capture_sends_the_ask_without_a_hash(plugin, ctx, home, monkeypatch, av):
    monkeypatch.setenv("AV_EVENTS_TOKEN", "test-token")
    monkeypatch.setenv("AV_CAPTURE", "metadata")
    plugin.register(ctx)
    tenant = Tenant(home)
    execution = uuid.uuid4().hex
    tenant.stage()
    evening_reply(ctx, tenant, execution)
    tenant.finish(execution)
    plugin._COLLECTOR.outcome_tick()
    [asked] = events(av, plugin, "outcome.asked")
    assert asked["payload"]["message_hash"] is None


def test_an_armed_run_survives_a_restart(live, ctx, tenant, av, plugin):
    execution = uuid.uuid4().hex
    tenant.stage()
    evening_reply(ctx, tenant, execution)
    tenant.finish(execution)
    module(plugin).reset_memory()  # the next process remembers nothing
    other = sys.modules[f"{plugin.__name__}._collector"].Collector()
    other._stop.set()
    assert other.outcome_tick().get("asked") == 1
    assert len([e for e in av.read_buffer(other) if e["event_type"] == "outcome.asked"]) == 1


def test_the_kill_switch_turns_it_all_off(plugin, ctx, home, monkeypatch, av):
    monkeypatch.setenv("AV_EVENTS_TOKEN", "test-token")
    monkeypatch.setenv("AV_HOOKS_DISABLED", "outcome_ask")
    plugin.register(ctx)
    tenant = Tenant(home)
    tenant.stage()
    evening_reply(ctx, tenant, uuid.uuid4().hex)
    assert tenant.armed() == [] and tenant.stage_file.exists()
    assert plugin._COLLECTOR.outcome_tick() == {}
    # The turn's own message.out still went out.
    assert any(e["event_type"] == "message.out" for e in events(av, plugin))


def test_a_failure_in_the_ask_never_costs_the_message_event(live, ctx, tenant, av, monkeypatch):
    def boom(*args, **kwargs):
        raise RuntimeError("Arjun")

    monkeypatch.setattr(module(live), "arm", boom)
    tenant.stage()
    evening_reply(ctx, tenant, uuid.uuid4().hex)
    assert any(e["event_type"] == "message.out" for e in events(av, live))


# -- the answer -----------------------------------------------------------------


@pytest.mark.parametrize("text,value", [
    ("met", "met"), ("Met.", "met"), ("  MET!  ", "met"), ("we met", "met"), ("yes", "met"), ("Yes we met!", "met"),
    ("yep", "met"), ("useful", "useful"), ("Very useful!", "useful"), ("met and useful", "useful"),
    ("not useful", "not_useful"), ("Not useful 👎", "not_useful"), ("met not useful", "not_useful"),
    ("met but not useful", "not_useful"), ("missed", "missed"), ("missed it", "missed"), ("no", "missed"),
    ("Nope.", "missed"), ("not met", "missed"), ("did not meet", "missed"), ("didn't meet", "missed"),
    ("didnt meet", "missed"), ("didn't happen", "did_not_happen"), ("Didn’t happen.", "did_not_happen"),
    ("did not happen", "did_not_happen"),
])
def test_an_answer_from_the_list_emits_outcome_reported_with_the_right_ids(live, ctx, tenant, av, text, value):
    ask_delivered(live, ctx, tenant)
    [asked] = events(av, live, "outcome.asked")
    resident_says(ctx, text)
    assert live._COLLECTOR.outcome_tick().get("answered") == 1
    [reported] = events(av, live, "outcome.reported")
    assert reported["payload"] == {"value": value, "matcher_version": "outcome_reply_v2", "intention_reason": "not_recorded"}
    assert reported["intention_id"] is None
    assert reported["evidence_class"] == "self_report"
    assert reported["actor"] == "participant"
    assert reported["outcome_id"] == OUTCOME and reported["opportunity_id"] == OPP
    assert reported["in_reply_to_event_id"] == asked["event_id"]
    assert reported["session_id"] == "tg1"
    assert "content_hash" not in reported["payload"] and "message_hash" not in reported["payload"]


def test_an_answer_is_noted_in_memory_only_with_the_value_and_the_time(live, ctx, tenant):
    tenant.stage()
    evening_reply(ctx, tenant, uuid.uuid4().hex)
    resident_says(ctx, "Met.")
    [note] = notes(live)
    assert set(note) == {"id", "value", "at_epoch", "session_id", "turn_id", "seq", "pointer", "pointer_hash"}
    assert note["value"] == "met" and note["pointer"] is False
    assert not (tenant.state / "outcome-ask" / "answers").exists()


def test_while_an_ask_is_open_every_resident_message_is_noted_as_a_time_only(live, ctx, tenant):
    mod = module(live)
    resident_says(ctx, "hello there")  # no ask open: nothing noted
    assert mod._MESSAGES == []
    tenant.stage()
    evening_reply(ctx, tenant, uuid.uuid4().hex)
    resident_says(ctx, "what's on tomorrow at the Arjun talk?")
    resident_says(ctx, "met")
    assert [type(seq) for seq, _ in mod._MESSAGES] == [int, int]
    assert all(isinstance(at, float) for _, at in mod._MESSAGES)
    assert "Arjun" not in repr(mod._MESSAGES) and "tomorrow" not in repr(mod._MESSAGES)


# -- F4: the answer is the resident's next message after the ask -----------------


def test_a_match_after_other_messages_is_not_the_answer(live, ctx, tenant, av):
    """Three unrelated turns, then `useful` answering something else hours later."""
    ask_delivered(live, ctx, tenant)
    resident_says(ctx, "thanks! what's on tomorrow?")
    resident_says(ctx, "ok book me for the 10am talk")
    resident_says(ctx, "useful")
    assert live._COLLECTOR.outcome_tick().get("answer_not_next") == 1
    assert events(av, live, "outcome.reported") == []


def test_a_match_after_other_messages_counts_when_it_replies_to_the_question(live, ctx, tenant, av):
    ask_delivered(live, ctx, tenant)
    resident_says(ctx, "thanks! what's on tomorrow?")
    resident_says(ctx, f'[Replying to your previous message: "{QUESTION}"]\n\nuseful')
    assert live._COLLECTOR.outcome_tick().get("answered") == 1
    [reported] = events(av, live, "outcome.reported")
    assert reported["payload"]["value"] == "useful" and reported["outcome_id"] == OUTCOME


def test_a_message_before_the_delivery_does_not_stop_the_next_one_counting(live, ctx, tenant, av):
    execution = uuid.uuid4().hex
    tenant.stage()
    evening_reply(ctx, tenant, execution)
    resident_says(ctx, "good evening")  # before Hermes delivered the question
    time.sleep(0.01)
    tenant.finish(execution)
    time.sleep(0.01)
    resident_says(ctx, "met")
    live._COLLECTOR.outcome_tick()
    assert [e["payload"]["value"] for e in events(av, live, "outcome.reported")] == ["met"]


def test_a_second_match_is_not_the_next_message_even_unanswered(live, ctx, tenant, av):
    """`hi`, then `met`: the first message after the ask was not an answer, so nothing counts."""
    ask_delivered(live, ctx, tenant)
    resident_says(ctx, "hi")
    resident_says(ctx, "met")
    live._COLLECTOR.outcome_tick()
    assert events(av, live, "outcome.reported") == []


def test_a_message_time_dropped_from_memory_means_no_plain_answer_counts(live, ctx, tenant, av, monkeypatch):
    mod = module(live)
    monkeypatch.setattr(mod, "MAX_MESSAGES", 2)
    ask_delivered(live, ctx, tenant)
    resident_says(ctx, "met")  # the next message...
    resident_says(ctx, "a")
    resident_says(ctx, "b")    # ...whose time then drops out of memory, with what came after the ask
    assert mod._MESSAGES_FLOOR > 0
    live._COLLECTOR.outcome_tick()
    assert events(av, live, "outcome.reported") == []


# -- round 2 item 2: a reply pointer addresses an ask only by its question's hash ----


PRIYA = "Did you and **Priya** meet? Reply met, not useful, or missed. \U0001f642"
#: What Telegram sends back in a reply's quote: the delivered text, markup rendered away.
PRIYA_AS_QUOTED = "Did you and Priya meet? Reply met, not useful, or missed. \U0001f642"


def pointer(quote: str, text: str) -> str:
    return f'[Replying to: "{quote}"]\n\n{text}'


def test_a_reply_to_yesterdays_question_is_never_counted_for_tonights_ask(live, ctx, tenant, av):
    """Even as the resident's next message after tonight's ask."""
    ask_delivered(live, ctx, tenant)
    time.sleep(0.01)
    execution = uuid.uuid4().hex
    tenant.stage(subjects=SECOND, name="Priya")
    evening_reply(ctx, tenant, execution, PRIYA)
    tenant.finish(execution)
    live._COLLECTOR.outcome_tick()
    time.sleep(0.01)
    resident_says(ctx, pointer(QUESTION, "met"))
    assert live._COLLECTOR.outcome_tick().get("answer_other_ask") == 1
    assert events(av, live, "outcome.reported") == []


def test_a_reply_to_tonights_question_counts_even_after_other_messages(live, ctx, tenant, av):
    ask_delivered(live, ctx, tenant)
    time.sleep(0.01)
    execution = uuid.uuid4().hex
    tenant.stage(subjects=SECOND, name="Priya")
    evening_reply(ctx, tenant, execution, PRIYA)
    tenant.finish(execution)
    live._COLLECTOR.outcome_tick()
    time.sleep(0.01)
    resident_says(ctx, "thanks! what's on tomorrow?")
    resident_says(ctx, pointer(f"Cronjob Response: Edge \u2014 evening questions\n\n{PRIYA_AS_QUOTED}", "missed"))
    assert live._COLLECTOR.outcome_tick().get("answered") == 1
    [reported] = events(av, live, "outcome.reported")
    assert reported["opportunity_id"] == "second" and reported["payload"]["value"] == "missed"


def test_a_pointer_quoting_the_residents_own_message_with_the_marker_gives_no_bypass(live, ctx, tenant, av):
    ask_delivered(live, ctx, tenant)
    resident_says(ctx, "hmm who is that")
    resident_says(ctx, "what do you mean by 'Reply met, not useful, or missed.' lol")
    resident_says(ctx, pointer("what do you mean by 'Reply met, not useful, or missed.' lol", "met"))
    assert live._COLLECTOR.outcome_tick().get("answer_not_next") == 1
    assert events(av, live, "outcome.reported") == []


@pytest.mark.parametrize("first", [True, False])
def test_a_truncated_quote_is_judged_by_the_next_message_rule_alone(live, ctx, tenant, av, first):
    """A native partial quote of just the instruction holds no question sentence."""
    ask_delivered(live, ctx, tenant)
    if not first:
        resident_says(ctx, "hello")
    resident_says(ctx, pointer("Reply met, not useful, or missed.", "met"))
    live._COLLECTOR.outcome_tick()
    assert len(events(av, live, "outcome.reported")) == (1 if first else 0)


MAYA = "Did you and Maya meet? Reply met, not useful, or missed."


def ask_about_maya(live, ctx, tenant, opportunity: str) -> None:
    execution = uuid.uuid4().hex
    tenant.stage(subjects=[{"outcome_id": f"opp-outcome:{opportunity}", "opportunity_id": opportunity}], name="Maya")
    evening_reply(ctx, tenant, execution, MAYA)
    time.sleep(0.01)
    tenant.finish(execution)
    live._COLLECTOR.outcome_tick()


def test_a_reply_quoting_a_question_two_asks_share_emits_nothing(live, ctx, tenant, av):
    """Round 3 item 2: two people with the same cleaned name, asked on
    consecutive evenings, have identical questions."""
    ask_about_maya(live, ctx, tenant, "maya-one")
    time.sleep(0.01)
    ask_about_maya(live, ctx, tenant, "maya-two")
    assert len(events(av, live, "outcome.asked")) == 2
    time.sleep(0.01)
    resident_says(ctx, pointer(MAYA, "met"))
    assert live._COLLECTOR.outcome_tick().get("answer_ambiguous") == 1
    assert events(av, live, "outcome.reported") == []


def test_with_two_identical_questions_a_plain_next_message_still_counts_for_the_open_ask(live, ctx, tenant, av):
    ask_about_maya(live, ctx, tenant, "maya-one")
    time.sleep(0.01)
    ask_about_maya(live, ctx, tenant, "maya-two")
    time.sleep(0.01)
    resident_says(ctx, "met")
    live._COLLECTOR.outcome_tick()
    [reported] = events(av, live, "outcome.reported")
    assert reported["opportunity_id"] == "maya-two"


def test_the_question_hash_is_stored_with_the_ask_and_never_its_text(live, ctx, tenant, av):
    execution = uuid.uuid4().hex
    tenant.stage()
    evening_reply(ctx, tenant, execution)
    armed = json.loads((tenant.armed_dir / f"{execution}.json").read_text())
    mod = module(live)
    assert armed["question_hash"] == live._COLLECTOR.keyed_hash("did you and arjun meet? reply met, not useful, or missed")
    assert mod.question_key(mod.normalise_reply(PRIYA)) == mod.quoted_question_key(f"Cronjob Response\n\n{PRIYA_AS_QUOTED}")
    tenant.finish(execution)
    live._COLLECTOR.outcome_tick()
    asks = (tenant.state / "outcome-ask" / "asks.json").read_text()
    assert json.loads(asks)["asks"][0]["question_hash"] == armed["question_hash"]
    assert "Arjun" not in asks and "arjun" not in asks


# -- F5: an answer belongs to the latest ask DELIVERED before it -----------------


@pytest.mark.parametrize("armed_before_the_answer", [False, True])
def test_an_answer_during_the_next_evenings_run_stays_with_the_ask_the_resident_saw(live, ctx, tenant, av, armed_before_the_answer):
    """Tonight's run is claimed (and maybe armed) but not yet delivered when
    the resident answers yesterday's question: the answer is yesterday's."""
    ask_delivered(live, ctx, tenant)
    [older] = events(av, live, "outcome.asked")
    tonight = uuid.uuid4().hex
    tenant.stage(subjects=SECOND)
    tenant.start(tonight)  # claimed 30 s ago, running
    if armed_before_the_answer:
        evening_reply(ctx, tenant, tonight, start=False)
    time.sleep(0.01)
    resident_says(ctx, "met")
    time.sleep(0.01)
    if not armed_before_the_answer:
        evening_reply(ctx, tenant, tonight, start=False)
    tenant.finish(tonight)  # delivered after the answer
    live._COLLECTOR.outcome_tick()
    assert len(events(av, live, "outcome.asked")) == 2
    [reported] = events(av, live, "outcome.reported")
    assert reported["in_reply_to_event_id"] == older["event_id"]
    assert reported["outcome_id"] == OUTCOME


def test_a_telegram_reply_pointer_is_not_part_of_the_message(live, ctx, tenant, av):
    ask_delivered(live, ctx, tenant)
    resident_says(ctx, f'[Replying to your previous message: "{QUESTION}"]\n\nmet')
    live._COLLECTOR.outcome_tick()
    assert [e["payload"]["value"] for e in events(av, live, "outcome.reported")] == ["met"]


def test_a_reply_to_the_question_as_hermes_wraps_its_delivery_counts(live, ctx, tenant, av):
    """The pointer quotes the Telegram text, which may carry Hermes's cron header."""
    ask_delivered(live, ctx, tenant)
    resident_says(ctx, f'[Replying to your previous message: "Cronjob Response: Edge — evening questions\n\n{QUESTION}"]\n\nmissed')
    live._COLLECTOR.outcome_tick()
    assert [e["payload"]["value"] for e in events(av, live, "outcome.reported")] == ["missed"]


NO_QUESTION_QUOTES = [
    '[Replying to your previous message: "**People Follow-Up**\n\n👤 *New connections*\n- Maya, say hello"]\n\nmet',
    '[Replying to: "did you meet Ravi at lunch?"]\n\nmet',
    '[Replying to your previous message: "Priya is still waiting to hear from you."]\n\nmet',
    # A native partial quote: the resident selected part of the question.
    '[Replying to your previous message: "Did you and Arjun meet?"]\n\nmet',
    '[Replying to: "Reply met, not useful, or missed."]\n\nmet',
]


@pytest.mark.parametrize("text", NO_QUESTION_QUOTES)
def test_a_pointer_with_no_recognisable_question_is_judged_by_the_next_message_rule(live, ctx, tenant, av, text):
    """Round 3 item 3: only a quote of a DIFFERENT ask's question is refused.
    A pointer whose quote holds no full question counts as the next message."""
    ask_delivered(live, ctx, tenant)
    resident_says(ctx, text)
    [note] = notes(live)
    assert note["pointer"] is True and note["pointer_hash"] is None
    live._COLLECTOR.outcome_tick()
    assert [e["payload"]["value"] for e in events(av, live, "outcome.reported")] == ["met"]


@pytest.mark.parametrize("text", NO_QUESTION_QUOTES)
def test_a_pointer_with_no_recognisable_question_after_other_messages_emits_nothing(live, ctx, tenant, av, text):
    ask_delivered(live, ctx, tenant)
    resident_says(ctx, "thanks!")
    resident_says(ctx, text)
    assert live._COLLECTOR.outcome_tick().get("answer_not_next") == 1
    assert events(av, live, "outcome.reported") == []


@pytest.mark.parametrize("text", [
    "met, and it was great", "met Arjun", "not useful at all", "maybe", "met ok", "met?", "Met? Not sure",
    "> met", '"met"', "“met”", "'met'", "met\n\nthanks", "met, not useful, or missed", "Met. Not useful.",
    "we  met", "yes, we met", "yeah", "didnt happen", "not really", "मिले", "met met",
])
def test_anything_but_the_whole_message_from_the_list_emits_nothing(live, ctx, tenant, av, text):
    ask_delivered(live, ctx, tenant)
    resident_says(ctx, text)
    assert notes(live) == []
    live._COLLECTOR.outcome_tick()
    assert events(av, live, "outcome.reported") == []


def test_an_answer_after_24_hours_emits_nothing(live, ctx, tenant, av):
    mod = module(live)
    collector = live._COLLECTOR
    execution = uuid.uuid4().hex
    then = time.time() - 25 * 3600
    tenant.start(execution, at=then - 30)
    tenant.stage(at=then - 5)
    assert mod.arm(collector.config.state_dir, str(tenant.home), session_id=None, task_id=f"cron:{JOB}:{execution}",
                   reply=QUESTION, hasher=collector.keyed_hash, capture="sanitized", now=then) == "armed"
    tenant.finish(execution, at=then + 5)
    collector.outcome_tick()
    assert len(events(av, live, "outcome.asked")) == 1
    resident_says(ctx, "met")
    assert collector.outcome_tick().get("answer_not_counted") == 1
    assert events(av, live, "outcome.reported") == []


SECOND = [{"outcome_id": "opp-outcome:second", "opportunity_id": "second"}]


def test_an_answer_after_a_newer_ask_never_counts_for_the_older_one(live, ctx, tenant, av):
    ask_delivered(live, ctx, tenant)
    older = events(av, live, "outcome.asked")[0]["event_id"]
    time.sleep(0.01)
    ask_delivered(live, ctx, tenant, subjects=SECOND)
    newer = [e for e in events(av, live, "outcome.asked") if e["opportunity_id"] == "second"][0]["event_id"]
    resident_says(ctx, "met")
    live._COLLECTOR.outcome_tick()
    [reported] = events(av, live, "outcome.reported")
    assert reported["in_reply_to_event_id"] == newer != older
    assert reported["opportunity_id"] == "second"


def test_an_answer_noted_before_a_newer_ask_still_counts_for_its_own(live, ctx, tenant, av):
    ask_delivered(live, ctx, tenant)
    older = events(av, live, "outcome.asked")[0]["event_id"]
    resident_says(ctx, "missed")
    time.sleep(0.05)
    newer_execution = uuid.uuid4().hex
    tenant.stage(subjects=SECOND)
    tenant.start(newer_execution, at=time.time() - 0.02)
    evening_reply(ctx, tenant, newer_execution, start=False)
    tenant.finish(newer_execution)
    live._COLLECTOR.outcome_tick()
    [reported] = events(av, live, "outcome.reported")
    assert reported["in_reply_to_event_id"] == older
    assert reported["payload"]["value"] == "missed"


def test_an_answer_when_no_ask_is_open_emits_nothing(live, ctx, tenant, av):
    resident_says(ctx, "met")
    assert notes(live) == []
    live._COLLECTOR.outcome_tick()
    assert events(av, live, "outcome.reported") == []


def test_a_second_answer_to_the_same_ask_emits_nothing(live, ctx, tenant, av):
    ask_delivered(live, ctx, tenant)
    resident_says(ctx, "met")
    live._COLLECTOR.outcome_tick()
    resident_says(ctx, "not useful")
    live._COLLECTOR.outcome_tick()
    assert [e["payload"]["value"] for e in events(av, live, "outcome.reported")] == ["met"]


def test_after_a_restart_a_second_answer_reuses_the_first_ones_event_id(live, ctx, tenant, av):
    """The answer's id is derived from the ask, so ingest keeps one answer per ask."""
    ask_delivered(live, ctx, tenant)
    resident_says(ctx, "met")
    live._COLLECTOR.outcome_tick()
    module(live).reset_memory()
    # After a restart only a reply to the open ask's own question can count.
    resident_says(ctx, f'[Replying to: "{QUESTION}"]\n\nnot useful')
    live._COLLECTOR.outcome_tick()
    first, second = events(av, live, "outcome.reported")
    assert first["event_id"] == second["event_id"]


# -- round 2 item 3: after a restart, "next message" cannot be shown ---------------


def test_after_a_restart_a_plain_match_for_an_earlier_ask_does_not_count(live, ctx, tenant, av):
    ask_delivered(live, ctx, tenant)
    resident_says(ctx, "thanks! what's on tomorrow?")
    module(live).reset_memory()  # a gateway restart: the message log is gone
    resident_says(ctx, "yes")    # answering something else
    assert live._COLLECTOR.outcome_tick().get("answer_not_next") == 1
    assert events(av, live, "outcome.reported") == []


def test_after_a_restart_a_reply_to_the_open_question_still_counts(live, ctx, tenant, av):
    ask_delivered(live, ctx, tenant)
    resident_says(ctx, "thanks! what's on tomorrow?")
    module(live).reset_memory()
    resident_says(ctx, f'[Replying to: "{QUESTION}"]\n\nyes')
    live._COLLECTOR.outcome_tick()
    assert [e["payload"]["value"] for e in events(av, live, "outcome.reported")] == ["met"]


def test_an_ask_delivered_after_the_restart_takes_a_plain_next_message(live, ctx, tenant, av):
    module(live).reset_memory()
    time.sleep(0.01)
    ask_delivered(live, ctx, tenant)
    resident_says(ctx, "met")
    live._COLLECTOR.outcome_tick()
    assert len(events(av, live, "outcome.reported")) == 1


def test_an_answer_before_the_delivery_is_confirmed_waits_for_it(live, ctx, tenant, av):
    """Hermes delivered, then the resident answered, and only then did the
    ledger row turn terminal (its finish is the delivery time)."""
    execution = uuid.uuid4().hex
    tenant.stage()
    evening_reply(ctx, tenant, execution)
    time.sleep(0.01)
    delivered = time.time()
    time.sleep(0.01)
    resident_says(ctx, "met")
    live._COLLECTOR.outcome_tick()
    assert events(av, live, "outcome.reported") == []
    assert len(notes(live)) == 1  # waiting
    tenant.finish(execution, at=delivered)
    live._COLLECTOR.outcome_tick()
    [asked] = events(av, live, "outcome.asked")
    [reported] = events(av, live, "outcome.reported")
    assert reported["in_reply_to_event_id"] == asked["event_id"]


def test_a_message_sent_before_the_ask_was_delivered_is_not_its_answer(live, ctx, tenant, av):
    """F5: compared by delivery time (the ledger's finish), not by when the run started."""
    execution = uuid.uuid4().hex
    tenant.stage()
    evening_reply(ctx, tenant, execution)
    resident_says(ctx, "met")
    time.sleep(0.01)
    tenant.finish(execution)  # delivered after the message
    assert live._COLLECTOR.outcome_tick().get("answer_no_ask") == 1
    assert len(events(av, live, "outcome.asked")) == 1
    assert events(av, live, "outcome.reported") == []


def test_an_answer_survives_a_tick_whose_ledger_read_failed(live, ctx, tenant, av, monkeypatch):
    """F10: a failed read (a lock past its timeout) is not "no ask"."""
    ask_delivered(live, ctx, tenant)
    resident_says(ctx, "met")
    mod = module(live)
    real = mod.read_ledger
    monkeypatch.setattr(mod, "read_ledger", lambda home: None)
    codes = live._COLLECTOR.outcome_tick()
    assert codes.get("ledger_unreadable") == 1 and "answer_no_ask" not in codes
    assert len(notes(live)) == 1
    monkeypatch.setattr(mod, "read_ledger", real)
    assert live._COLLECTOR.outcome_tick().get("answered") == 1
    [reported] = events(av, live, "outcome.reported")
    assert reported["outcome_id"] == OUTCOME and reported["payload"]["value"] == "met"


def test_an_answer_kept_through_failed_reads_expires_after_the_window(live, ctx, tenant, av, monkeypatch):
    ask_delivered(live, ctx, tenant)
    resident_says(ctx, "met")
    mod = module(live)
    monkeypatch.setattr(mod, "read_ledger", lambda home: None)
    assert live._COLLECTOR.outcome_tick(now=time.time() + 23 * 3600).get("answer_expired") is None
    assert live._COLLECTOR.outcome_tick(now=time.time() + 25 * 3600).get("answer_expired") == 1
    assert notes(live) == []


def test_a_ledger_read_that_succeeds_empty_is_not_a_failure(live, ctx, tenant, av, monkeypatch):
    ask_delivered(live, ctx, tenant)
    resident_says(ctx, "met")
    monkeypatch.setattr(module(live), "read_ledger", lambda home: [])
    codes = live._COLLECTOR.outcome_tick()
    assert "ledger_unreadable" not in codes and codes.get("answer_no_ask") == 1
    assert notes(live) == []


def test_an_answer_to_an_ask_that_was_never_delivered_emits_nothing(live, ctx, tenant, av):
    execution = uuid.uuid4().hex
    tenant.stage()
    evening_reply(ctx, tenant, execution)
    resident_says(ctx, "met")
    tenant.finish(execution, delivery="failed")
    live._COLLECTOR.outcome_tick()
    assert events(av, live, "outcome.asked") == [] and events(av, live, "outcome.reported") == []
    assert notes(live) == []


@pytest.mark.parametrize("chat_type", ["group", "channel", "thread", ""])
def test_a_message_in_a_group_chat_emits_nothing(live, ctx, tenant, av, monkeypatch, chat_type):
    ask_delivered(live, ctx, tenant)
    monkeypatch.setenv("HERMES_SESSION_CHAT_TYPE", chat_type)
    resident_says(ctx, "met")
    assert notes(live) == []


def test_another_session_kind_emits_nothing(live, ctx, tenant, av):
    ask_delivered(live, ctx, tenant)
    ctx.fire("on_session_start", session_id="cli1", model="m", platform="cli")
    resident_says(ctx, "met", session="cli1", platform="cli")
    ctx.fire("subagent_start", parent_session_id="tg1", child_session_id="sub1")
    resident_says(ctx, "met", session="sub1")
    resident_says(ctx, "met", history=[{"role": "user", "content": "met", "display_kind": "internal_notification"}])
    assert notes(live) == []
    live._COLLECTOR.outcome_tick()
    assert events(av, live, "outcome.reported") == []


def test_metadata_capture_notes_no_answer(plugin, ctx, home, monkeypatch, av):
    monkeypatch.setenv("AV_EVENTS_TOKEN", "test-token")
    monkeypatch.setenv("AV_CAPTURE", "metadata")
    monkeypatch.setenv("HERMES_SESSION_CHAT_TYPE", "dm")
    plugin.register(ctx)
    ctx.fire("on_session_start", session_id="tg1", model="m", platform="telegram")
    tenant = Tenant(home)
    ask_delivered(plugin, ctx, tenant)
    resident_says(ctx, "met")
    assert notes(plugin) == []


def test_the_matcher_table(plugin):
    mod = module(plugin)
    assert mod.MATCHER_VERSION == "outcome_reply_v2"
    # The registered `outcome.reported@1` values (agentvillage-data src/schemas/index.ts).
    assert set(mod.ANSWERS.values()) == {"met", "useful", "not_useful", "missed", "did_not_happen"}
    assert {k for k in mod.ANSWERS if "’" not in k} == {
        "met", "we met", "yes", "yes we met", "yep", "useful", "very useful", "met and useful", "not useful",
        "met not useful", "met but not useful", "missed", "missed it", "no", "nope", "not met", "did not meet",
        "didn't meet", "didnt meet", "didn't happen", "did not happen",
    }
    assert mod.answer_value("MET") == "met"
    assert mod.answer_value("met 👍🏽") == "met"
    assert mod.answer_value("Met!!") == "met"
    assert mod.answer_value("didn’t meet") == "missed"
    assert mod.answer_value("met met") is None
    assert mod.answer_value(None) is None
    # Only trailing marks are stripped: a leading one, or one inside, is part of the message.
    assert mod.answer_value("!met") is None
    assert mod.answer_value("met. useful") is None


# -- flag: "integrity / trust boundary (forged stage file)" --------------------


FORGED_STAGES = {
    "an unknown key": dict(evidence_class="operator_verified"),
    "two subjects": dict(subjects=[{"outcome_id": OUTCOME, "opportunity_id": OPP}, {"outcome_id": "opp-outcome:x", "opportunity_id": "x"}]),
    "an outcome id that is not the opportunity's": dict(subjects=[{"outcome_id": "opp-outcome:other", "opportunity_id": OPP}]),
    "a subject with an extra key": dict(subjects=[{"outcome_id": OUTCOME, "opportunity_id": OPP, "actor": "operator"}]),
    "an id that is not an id": dict(subjects=[{"outcome_id": "opp-outcome:a b", "opportunity_id": "a b"}]),
    "another asker": dict(asked_by="operator"),
    "another window": dict(window_days=7),
    "a boolean window": dict(window_days=True),
    "another version": dict(v=3),
    # N5: the version is an integer, never a float or a bool that equals one.
    "a float version 2": dict(v=2.0, subjects=[{"outcome_id": OUTCOME, "opportunity_id": OPP, **NOT_LINKED}]),
    "a float version 1": dict(v=1.0),
    "a boolean version": dict(v=True),
    "a version as text": dict(v="1"),
    "a version 1 stage with the intention keys": dict(v=1, subjects=[{"outcome_id": OUTCOME, "opportunity_id": OPP, **NOT_LINKED}]),
    "a version 2 stage without the intention keys": dict(v=2),
    # M2b: an intention id and a reason together, a reason only this module sets,
    # an unknown reason, and an intention "id" that is text.
    "an intention id with a reason": dict(subjects=[{"outcome_id": OUTCOME, "opportunity_id": OPP, "intention_id": "i1", "intention_reason": "not_linked"}]),
    "a reason only the plugin sets": dict(subjects=[{"outcome_id": OUTCOME, "opportunity_id": OPP, "intention_id": None, "intention_reason": "not_recorded"}]),
    "a reason no longer in the vocabulary": dict(subjects=[{"outcome_id": OUTCOME, "opportunity_id": OPP, "intention_id": None, "intention_reason": "predates_link"}]),
    # N1: a whole-value match; `re.match` with `$` let a trailing newline through.
    "an intention id with a trailing newline": dict(subjects=[{"outcome_id": OUTCOME, "opportunity_id": OPP, "intention_id": "abc\n", "intention_reason": None}]),
    "an intention id with a leading space": dict(subjects=[{"outcome_id": OUTCOME, "opportunity_id": OPP, "intention_id": " abc", "intention_reason": None}]),
    "an intention id with an embedded newline": dict(subjects=[{"outcome_id": OUTCOME, "opportunity_id": OPP, "intention_id": "ab\nc", "intention_reason": None}]),
    "an opportunity id with a trailing newline": dict(subjects=[{"outcome_id": f"{OUTCOME}\n", "opportunity_id": f"{OPP}\n"}]),
    "a date with a trailing newline": dict(date=datetime.fromtimestamp(time.time() - 5, IST).date().isoformat() + "\n"),
    "a question hash with a trailing newline": dict(question_sha256=shown() + "\n"),
    "an unknown reason": dict(subjects=[{"outcome_id": OUTCOME, "opportunity_id": OPP, "intention_id": None, "intention_reason": "guessed"}]),
    "no reason with no id": dict(subjects=[{"outcome_id": OUTCOME, "opportunity_id": OPP, "intention_id": None, "intention_reason": None}]),
    "an intention id that is text": dict(subjects=[{"outcome_id": OUTCOME, "opportunity_id": OPP, "intention_id": "meet people building agent memory", "intention_reason": None}]),
    "an intention id that is not a string": dict(subjects=[{"outcome_id": OUTCOME, "opportunity_id": OPP, "intention_id": 7, "intention_reason": None}]),
    "a list for a reason": dict(subjects=[{"outcome_id": OUTCOME, "opportunity_id": OPP, "intention_id": None, "intention_reason": ["not_linked"]}]),
    "another action": dict(action="brief"),
    "a date that is not the stamp's": dict(date="2020-01-01"),
    "a stamp that is not a time": dict(staged_at="soon"),
    "a question hash that is not a hash": dict(question_sha256="Did you and Arjun meet?"),
    "an upper-case question hash": dict(question_sha256="A" * 64),
}


@pytest.mark.parametrize("label", sorted(FORGED_STAGES))
def test_forged_stage_file_with_a_bad_field_is_refused_and_removed(live, ctx, tenant, av, label):
    tenant.write_private(tenant.stage_file, tenant.stage_body(**FORGED_STAGES[label]))
    execution = uuid.uuid4().hex
    evening_reply(ctx, tenant, execution)
    assert not tenant.stage_file.exists(), label
    assert tenant.armed() == []
    tenant.finish(execution)
    live._COLLECTOR.outcome_tick()
    assert events(av, live, "outcome.asked") == []


def test_forged_stage_file_too_big_is_refused(live, ctx, tenant, av):
    tenant.write_private(tenant.stage_file, json.dumps(tenant.stage_body()) + " " * 4000)
    evening_reply(ctx, tenant, uuid.uuid4().hex)
    assert not tenant.stage_file.exists() and tenant.armed() == []


def test_forged_stage_file_as_a_symlink_is_refused_and_never_followed(live, ctx, tenant, home):
    target = home / "elsewhere.json"
    target.write_text(json.dumps(tenant.stage_body()))
    os.chmod(target, 0o600)
    tenant.stage_file.parent.mkdir(parents=True, exist_ok=True)
    os.symlink(target, tenant.stage_file)
    evening_reply(ctx, tenant, uuid.uuid4().hex)
    assert not os.path.lexists(tenant.stage_file)
    assert target.exists()
    assert tenant.armed() == []


@pytest.mark.parametrize("mode", [0o644, 0o640, 0o606])
def test_forged_stage_file_readable_or_writable_by_others_is_refused(live, ctx, tenant, mode):
    tenant.stage()
    os.chmod(tenant.stage_file, mode)
    evening_reply(ctx, tenant, uuid.uuid4().hex)
    assert not tenant.stage_file.exists() and tenant.armed() == []


def test_forged_stage_file_in_a_directory_others_can_write_is_refused(live, ctx, tenant):
    tenant.stage()
    os.chmod(tenant.stage_file.parent, 0o777)
    try:
        evening_reply(ctx, tenant, uuid.uuid4().hex)
        assert tenant.armed() == []
    finally:
        os.chmod(tenant.stage_file.parent, 0o700)


def test_forged_stage_file_older_than_the_job_run_is_refused(live, ctx, tenant, av):
    execution = uuid.uuid4().hex
    tenant.start(execution, at=time.time() - 10)
    tenant.stage(at=time.time() - 60)  # written before Hermes claimed the run
    evening_reply(ctx, tenant, execution, start=False)
    assert not tenant.stage_file.exists() and tenant.armed() == []


def test_forged_stage_file_newer_than_the_reply_is_refused(live, ctx, tenant):
    tenant.stage(at=time.time() + 60)
    evening_reply(ctx, tenant, uuid.uuid4().hex)
    assert not tenant.stage_file.exists() and tenant.armed() == []


def test_forged_stage_file_for_a_run_hermes_never_recorded_is_refused(live, ctx, tenant):
    tenant.stage()
    evening_reply(ctx, tenant, uuid.uuid4().hex, start=False)
    assert not tenant.stage_file.exists() and tenant.armed() == []


def test_forged_stage_file_for_a_run_of_another_job_is_refused(live, ctx, tenant):
    """The task id says the evening job; Hermes's own row says another."""
    execution = uuid.uuid4().hex
    tenant.start(execution, job=OTHER_JOB)
    tenant.stage()
    evening_reply(ctx, tenant, execution, start=False)
    assert not tenant.stage_file.exists() and tenant.armed() == []


# -- flag: "integrity / trust boundary" (armed files, asks, answers) -------------


def forged_armed(tenant, execution: str, *, job: str = JOB, staged: float | None = None, armed: float | None = None,
                 subject=None, name: str | None = None, **extra) -> None:
    now = time.time()
    body = {
        "v": 2, "execution_id": execution, "job_id": job, "session_id": None,
        "staged_epoch": now - 20 if staged is None else staged, "armed_epoch": now - 10 if armed is None else armed,
        "message_hash": "0" * 64, "question_hash": None,
        "subject": subject or {"outcome_id": "opp-outcome:forged", "opportunity_id": "forged", **NOT_LINKED},
    }
    if body["v"] == 2 and "intention_id" not in body["subject"]:
        body["v"] = 1  # a two-key subject is a pre-M2b armed file
    body.update(extra)
    tenant.armed_dir.mkdir(parents=True, exist_ok=True)
    tenant.write_private(tenant.armed_dir / (name or f"{execution}.json"), body)


def test_a_forged_armed_file_for_another_jobs_delivered_run_emits_nothing(live, tenant, av):
    execution = uuid.uuid4().hex
    tenant.finish(execution, job=OTHER_JOB)
    forged_armed(tenant, execution, job=OTHER_JOB)
    assert live._COLLECTOR.outcome_tick().get("armed_refused") == 1
    assert events(av, live, "outcome.asked") == [] and tenant.armed() == []


def test_a_forged_armed_file_claiming_the_evening_job_for_another_jobs_run_emits_nothing(live, tenant, av):
    execution = uuid.uuid4().hex
    tenant.finish(execution, job=OTHER_JOB)
    forged_armed(tenant, execution, job=JOB)
    live._COLLECTOR.outcome_tick()
    assert events(av, live, "outcome.asked") == []


def test_a_forged_armed_file_for_an_evening_run_this_process_saw_arm_nothing_emits_nothing(live, ctx, tenant, av):
    """A reminder evening (no stage): the plugin saw the reply and armed nothing."""
    execution = uuid.uuid4().hex
    evening_reply(ctx, tenant, execution, "Pending Person is still waiting to hear from you.")
    forged_armed(tenant, execution)
    tenant.finish(execution)
    assert live._COLLECTOR.outcome_tick().get("armed_tampered") == 1
    assert events(av, live, "outcome.asked") == []


def test_an_armed_file_altered_after_arming_emits_nothing(live, ctx, tenant, av):
    execution = uuid.uuid4().hex
    tenant.stage()
    evening_reply(ctx, tenant, execution)
    path = tenant.armed_dir / f"{execution}.json"
    body = json.loads(path.read_text())
    body["subject"] = {"outcome_id": "opp-outcome:forged", "opportunity_id": "forged"}
    tenant.write_private(path, body)
    tenant.finish(execution)
    assert live._COLLECTOR.outcome_tick().get("armed_tampered") == 1
    assert events(av, live, "outcome.asked") == []


#: Each forged armed file, built from the finish the test writes (`end`). No
#: value here is computed when pytest collects the file: a time taken then is
#: stale by the time the test runs, and the case would pass or fail by when it ran.
FORGED_ARMED = {
    # The run was claimed at end - 40 (`Tenant.finish`).
    "staged before the run": lambda end: dict(staged=end - 3600, armed=end - 5),
    # After the finish by more than the clock slack, and still not in the future.
    "armed after the run ended": lambda end: dict(staged=end - 20, armed=end + 5),
    "an unknown key": lambda end: dict(staged=end - 20, armed=end - 5, evidence_class="operator_verified"),
    "a hash that is not a hash": lambda end: dict(staged=end - 20, armed=end - 5, message_hash="Did you and Arjun meet?"),
    "a session of another job": lambda end: dict(staged=end - 20, armed=end - 5, session_id=f"cron_{OTHER_JOB}_20261014_190000"),
    "a file named for another execution": lambda end: dict(staged=end - 20, armed=end - 5, name=f"{'f' * 32}.json"),
}


@pytest.mark.parametrize("label", sorted(FORGED_ARMED))
def test_after_a_restart_a_forged_armed_file_outside_what_hermes_recorded_emits_nothing(live, tenant, av, label):
    execution = uuid.uuid4().hex
    end = time.time() - 10
    tenant.finish(execution, at=end)
    forged_armed(tenant, execution, **FORGED_ARMED[label](end))
    codes = live._COLLECTOR.outcome_tick()
    assert events(av, live, "outcome.asked") == [], label
    assert codes.get("armed_refused") == 1, (label, codes)
    assert tenant.armed() == []


def test_the_forged_armed_cases_are_well_formed_but_for_the_one_fault(live, tenant, av):
    """The control for the cases above: the same file without its fault is
    accepted, so each case is refused for its own fault and not for a time
    that went stale."""
    execution = uuid.uuid4().hex
    end = time.time() - 10
    tenant.finish(execution, at=end)
    forged_armed(tenant, execution, staged=end - 20, armed=end - 5)
    assert live._COLLECTOR.outcome_tick().get("asked") == 1


def test_a_forged_armed_file_as_a_symlink_or_shared_emits_nothing(live, tenant, av, home):
    first, second = uuid.uuid4().hex, uuid.uuid4().hex
    tenant.finish(first)
    tenant.finish(second)
    target = home / "armed-target.json"
    forged_armed(tenant, first)
    os.replace(tenant.armed_dir / f"{first}.json", target)
    os.symlink(target, tenant.armed_dir / f"{first}.json")
    forged_armed(tenant, second)
    os.chmod(tenant.armed_dir / f"{second}.json", 0o644)
    live._COLLECTOR.outcome_tick()
    assert events(av, live, "outcome.asked") == [] and tenant.armed() == []


def test_a_forged_armed_file_cannot_ask_twice_for_one_run(live, ctx, tenant, av):
    execution = ask_delivered(live, ctx, tenant)
    forged_armed(tenant, execution, staged=time.time() - 20, armed=time.time() - 10)
    module(live).reset_memory()
    live._COLLECTOR.outcome_tick()
    assert len(events(av, live, "outcome.asked")) == 1


def test_accepted_limit_after_a_restart_a_well_formed_armed_file_names_the_subject_and_it_stays_plugin_asserted(live, ctx, tenant, av):
    """What remains file-asserted: the subject of a real, delivered evening
    run armed in another process. The ask stays `agent_report`; an answer to
    it stays `self_report` from the participant, never anything verified."""
    execution = uuid.uuid4().hex
    tenant.finish(execution, at=time.time() - 2)
    question_hash = live._COLLECTOR.keyed_hash(module(live).question_key(QUESTION))
    forged_armed(tenant, execution, staged=time.time() - 38, armed=time.time() - 5, question_hash=question_hash)
    live._COLLECTOR.outcome_tick()
    [asked] = events(av, live, "outcome.asked")
    assert asked["opportunity_id"] == "forged" and asked["evidence_class"] == "agent_report" and asked["actor"] == "agent"
    # Delivered before this process started: only a reply to its question can count.
    resident_says(ctx, f'[Replying to: "{QUESTION}"]\n\nuseful')
    live._COLLECTOR.outcome_tick()
    [reported] = events(av, live, "outcome.reported")
    assert (reported["evidence_class"], reported["actor"], reported["event_type"]) == ("self_report", "participant", "outcome.reported")


def test_a_forged_answer_file_is_never_an_answer(live, ctx, tenant, av):
    ask_delivered(live, ctx, tenant)
    answers = tenant.state / "outcome-ask" / "answers"
    answers.mkdir(parents=True, exist_ok=True)
    tenant.write_private(answers / f"{uuid.uuid4()}.json", {"v": 1, "value": "met", "at_epoch": time.time(), "session_id": "tg1", "turn_id": None})
    live._COLLECTOR.outcome_tick()
    assert events(av, live, "outcome.reported") == []


def write_asks(tenant, *entries) -> None:
    """Asks on file as the tick writes them (`question_hash` null unless given)."""
    tenant.write_private(tenant.state / "outcome-ask" / "asks.json", {"v": 1, "asks": [{"question_hash": None, **e} for e in entries]})


def test_a_forged_ask_on_file_for_another_jobs_run_takes_no_answer(live, ctx, tenant, av):
    execution = uuid.uuid4().hex
    tenant.finish(execution, job=OTHER_JOB)
    write_asks(tenant, {"execution_id": execution, "outcome_id": "opp-outcome:forged", "opportunity_id": "forged"})
    resident_says(ctx, "met")
    live._COLLECTOR.outcome_tick()
    assert events(av, live, "outcome.reported") == []


def test_a_forged_ask_on_file_for_an_undelivered_evening_run_takes_no_answer(live, ctx, tenant, av):
    execution = uuid.uuid4().hex
    tenant.finish(execution, delivery="failed")
    write_asks(tenant, {"execution_id": execution, "outcome_id": "opp-outcome:forged", "opportunity_id": "forged"})
    resident_says(ctx, "met")
    live._COLLECTOR.outcome_tick()
    assert events(av, live, "outcome.reported") == []


def test_a_forged_ask_on_file_with_extra_keys_is_refused(live, ctx, tenant, av):
    execution = uuid.uuid4().hex
    tenant.finish(execution)
    write_asks(tenant, {"execution_id": execution, "outcome_id": OUTCOME, "opportunity_id": OPP, "evidence_class": "operator_verified"})
    resident_says(ctx, "met")
    live._COLLECTOR.outcome_tick()
    assert events(av, live, "outcome.reported") == []


def test_a_forged_switch_of_an_asks_subject_on_file_takes_no_answer(live, ctx, tenant, av):
    execution = ask_delivered(live, ctx, tenant)
    write_asks(tenant, {"execution_id": execution, "outcome_id": "opp-outcome:forged", "opportunity_id": "forged"})
    resident_says(ctx, "met")
    codes = live._COLLECTOR.outcome_tick()
    assert codes.get("ask_tampered") == 1
    assert events(av, live, "outcome.reported") == []


def test_a_forged_asks_file_that_is_a_symlink_is_refused(live, ctx, tenant, av, home):
    execution = uuid.uuid4().hex
    tenant.finish(execution)
    target = home / "asks-target.json"
    target.write_text(json.dumps({"v": 1, "asks": [{"execution_id": execution, "outcome_id": OUTCOME, "opportunity_id": OPP, "question_hash": None}]}))
    os.chmod(target, 0o600)
    (tenant.state / "outcome-ask").mkdir(parents=True, exist_ok=True)
    os.symlink(target, tenant.state / "outcome-ask" / "asks.json")
    resident_says(ctx, "met")
    live._COLLECTOR.outcome_tick()
    assert events(av, live, "outcome.reported") == []
    assert target.exists()


# -- M2b: the ask names the intention it is about ---------------------------------

#: An Index intent id, the id `intention.captured` carries for an Index capture (synthetic).
INTENT = "aaaaaaaa-0000-4000-8000-000000000001"
LINKED = {"intention_id": INTENT, "intention_reason": None}
AMBIGUOUS = {"intention_id": None, "intention_reason": "ambiguous"}
#: Every key the plugin puts on an envelope (spec §3), unchanged by M2b: `intention_id` was always there.
ENVELOPE_KEYS = {
    "event_id", "event_type", "schema_version", "occurred_at", "occurred_at_earliest", "occurred_at_latest", "emitted_at",
    "actor", "session_id", "turn_id", "run_id", "parent_run_id", "tool_call_id", "intention_id", "opportunity_id",
    "decision_id", "action_id", "outcome_id", "in_reply_to_event_id", "evidence_class", "model_id", "prompt_version",
    "skill_version", "overlay_ref", "hermes_version", "policy_version", "supersedes_event_id", "payload",
}
ASKED_PAYLOAD_KEYS = {"message_hash", "window_days", "asked_by", "intention_reason"}
REPORTED_PAYLOAD_KEYS = {"value", "matcher_version", "intention_reason"}


def subject(link: dict, opportunity: str = OPP) -> list[dict]:
    return [{"outcome_id": f"opp-outcome:{opportunity}", "opportunity_id": opportunity, **link}]


def asked_and_reported(av, live) -> tuple[dict, dict]:
    [asked] = events(av, live, "outcome.asked")
    [reported] = events(av, live, "outcome.reported")
    return asked, reported


def test_an_ask_about_a_connection_with_one_known_intention_names_it_and_so_does_the_answer(live, ctx, tenant, av):
    ask_delivered(live, ctx, tenant, subjects=subject(LINKED))
    resident_says(ctx, "met")
    assert live._COLLECTOR.outcome_tick().get("answered") == 1
    asked, reported = asked_and_reported(av, live)
    assert asked["intention_id"] == INTENT and asked["payload"]["intention_reason"] is None
    assert reported["intention_id"] == INTENT and reported["payload"]["intention_reason"] is None
    assert reported["in_reply_to_event_id"] == asked["event_id"]
    # Carried on file with the ask, as an id only.
    [entry] = json.loads((tenant.state / "outcome-ask" / "asks.json").read_text())["asks"]
    assert set(entry) == {"execution_id", "outcome_id", "opportunity_id", "intention_id", "intention_reason", "question_hash"}
    assert (entry["intention_id"], entry["intention_reason"]) == (INTENT, None)


def test_an_ask_about_a_connection_with_several_intentions_names_none_and_says_ambiguous(live, ctx, tenant, av):
    ask_delivered(live, ctx, tenant, subjects=subject(AMBIGUOUS))
    resident_says(ctx, "not useful")
    live._COLLECTOR.outcome_tick()
    asked, reported = asked_and_reported(av, live)
    for event in (asked, reported):
        assert event["intention_id"] is None and event["payload"]["intention_reason"] == "ambiguous"


def test_an_ask_about_a_connection_with_no_known_intention_names_none_and_says_not_linked(live, ctx, tenant, av):
    ask_delivered(live, ctx, tenant, subjects=subject(NOT_LINKED))
    resident_says(ctx, "missed")
    live._COLLECTOR.outcome_tick()
    asked, reported = asked_and_reported(av, live)
    for event in (asked, reported):
        assert event["intention_id"] is None and event["payload"]["intention_reason"] == "not_linked"


def test_an_answer_after_a_restart_carries_the_asks_intention_from_file_not_recomputed(live, ctx, tenant, av):
    ask_delivered(live, ctx, tenant, subjects=subject(LINKED))
    module(live).reset_memory()
    # After a restart only a reply to the ask's own question can count (§3).
    resident_says(ctx, pointer(QUESTION, "useful"))
    assert live._COLLECTOR.outcome_tick().get("answered") == 1
    asked, reported = asked_and_reported(av, live)
    assert asked["intention_id"] == reported["intention_id"] == INTENT


def test_a_version_1_stage_names_no_intention_and_says_not_recorded_on_both_events(live, ctx, tenant, av):
    """What the trigger writes today (STAGE_FORMAT_V2 off), armed and answered
    by this plugin: the stage carried no intention information at all."""
    execution = ask_delivered(live, ctx, tenant)
    resident_says(ctx, "met")
    assert live._COLLECTOR.outcome_tick().get("answered") == 1
    asked, reported = asked_and_reported(av, live)
    for event in (asked, reported):
        assert event["intention_id"] is None and event["payload"]["intention_reason"] == "not_recorded"
    # The ask on file keeps the four keys from before M2b.
    [entry] = json.loads((tenant.state / "outcome-ask" / "asks.json").read_text())["asks"]
    assert set(entry) == {"execution_id", "outcome_id", "opportunity_id", "question_hash"}
    assert entry["execution_id"] == execution


def test_an_ask_armed_before_m2b_is_still_confirmed_and_names_no_intention(live, tenant, av):
    execution = uuid.uuid4().hex
    end = time.time() - 10
    tenant.finish(execution, at=end)
    forged_armed(tenant, execution, staged=end - 20, armed=end - 5, subject={"outcome_id": OUTCOME, "opportunity_id": OPP})
    assert live._COLLECTOR.outcome_tick().get("asked") == 1
    [asked] = events(av, live, "outcome.asked")
    assert asked["intention_id"] is None and asked["payload"]["intention_reason"] == "not_recorded"


@pytest.mark.parametrize("version", [1.0, 2.0, True], ids=["float 1", "float 2", "bool"])
def test_an_armed_file_whose_version_is_not_an_integer_is_refused(live, tenant, av, version):
    execution = uuid.uuid4().hex
    end = time.time() - 10
    tenant.finish(execution, at=end)
    subject_ = {"outcome_id": OUTCOME, "opportunity_id": OPP, **(NOT_LINKED if version == 2 else {})}
    forged_armed(tenant, execution, staged=end - 20, armed=end - 5, subject=subject_, v=version)
    assert live._COLLECTOR.outcome_tick().get("armed_refused") == 1
    assert events(av, live, "outcome.asked") == []


@pytest.mark.parametrize("version", [1.0, True], ids=["float", "bool"])
def test_an_asks_file_whose_version_is_not_an_integer_is_refused(live, ctx, tenant, av, version):
    execution = uuid.uuid4().hex
    tenant.finish(execution, at=time.time() - 60)
    question_hash = live._COLLECTOR.keyed_hash(module(live).question_key(QUESTION))
    tenant.write_private(tenant.state / "outcome-ask" / "asks.json", {"v": version, "asks": [
        {"execution_id": execution, "outcome_id": OUTCOME, "opportunity_id": OPP, "question_hash": question_hash}]})
    resident_says(ctx, pointer(QUESTION, "met"))
    assert live._COLLECTOR.outcome_tick().get("asks_refused") == 1
    assert events(av, live, "outcome.reported") == []


def test_an_ask_delivered_before_m2b_answered_after_it_does_not_crash_and_names_no_intention(live, ctx, tenant, av):
    """Asks on file as the plugin before M2b wrote them: four keys, no intention."""
    execution = uuid.uuid4().hex
    tenant.finish(execution, at=time.time() - 60)
    question_hash = live._COLLECTOR.keyed_hash(module(live).question_key(QUESTION))
    write_asks(tenant, {"execution_id": execution, "outcome_id": OUTCOME, "opportunity_id": OPP, "question_hash": question_hash})
    resident_says(ctx, pointer(QUESTION, "met"))
    codes = live._COLLECTOR.outcome_tick()
    assert codes.get("answered") == 1, codes
    [reported] = events(av, live, "outcome.reported")
    assert reported["intention_id"] is None and reported["payload"]["intention_reason"] == "not_recorded"
    assert reported["outcome_id"] == OUTCOME
    # The next ask (a version 2 stage) rewrites the file: each entry in its own
    # stage's shape, so this one keeps the four keys the plugin from before reads.
    ask_delivered(live, ctx, tenant, subjects=subject(LINKED, "second"))
    entries = {e["opportunity_id"]: e for e in json.loads((tenant.state / "outcome-ask" / "asks.json").read_text())["asks"]}
    assert set(entries[OPP]) == {"execution_id", "outcome_id", "opportunity_id", "question_hash"}
    assert (entries["second"]["intention_id"], entries["second"]["intention_reason"]) == (INTENT, None)


def test_an_intention_switched_on_file_after_the_ask_takes_no_answer(live, ctx, tenant, av):
    """The pair can never disagree: an ask whose intention changed on file is tampered."""
    execution = ask_delivered(live, ctx, tenant, subjects=subject(LINKED))
    question_hash = json.loads((tenant.state / "outcome-ask" / "asks.json").read_text())["asks"][0]["question_hash"]
    write_asks(tenant, {"execution_id": execution, "outcome_id": OUTCOME, "opportunity_id": OPP,
                        "intention_id": "bbbbbbbb-0000-4000-8000-000000000009", "intention_reason": None, "question_hash": question_hash})
    resident_says(ctx, "met")
    assert live._COLLECTOR.outcome_tick().get("ask_tampered") == 1
    assert events(av, live, "outcome.reported") == []


def test_an_intention_switched_in_the_armed_file_emits_nothing(live, ctx, tenant, av):
    execution = uuid.uuid4().hex
    tenant.stage(subjects=subject(NOT_LINKED))
    evening_reply(ctx, tenant, execution)
    path = tenant.armed_dir / f"{execution}.json"
    body = json.loads(path.read_text())
    assert body["v"] == 2 and body["subject"]["intention_reason"] == "not_linked"
    body["subject"] = {**body["subject"], **LINKED}
    tenant.write_private(path, body)
    tenant.finish(execution)
    assert live._COLLECTOR.outcome_tick().get("armed_tampered") == 1
    assert events(av, live, "outcome.asked") == []


@pytest.mark.parametrize("link", [None, LINKED, AMBIGUOUS, NOT_LINKED], ids=["version 1 (production)", "one", "several", "none"])
def test_both_events_keep_schema_version_1_and_exactly_these_keys(live, ctx, tenant, av, link):
    """No new event version and no switch: the envelope's `intention_id` is a
    registered field of every type, and `outcome.asked@1` / `outcome.reported@1`
    are open payloads (agentvillage-data `src/schemas/index.ts`). No text: the
    exact key sets, and no value outside ids, hashes, codes and constants."""
    ask_delivered(live, ctx, tenant, **({} if link is None else {"subjects": subject(link)}))
    resident_says(ctx, "met")
    live._COLLECTOR.outcome_tick()
    asked, reported = asked_and_reported(av, live)
    for event, payload_keys in ((asked, ASKED_PAYLOAD_KEYS), (reported, REPORTED_PAYLOAD_KEYS)):
        assert event["schema_version"] == 1
        assert set(event) == ENVELOPE_KEYS
        assert set(event["payload"]) == payload_keys
        assert "Arjun" not in json.dumps(event)
        assert (event["intention_id"], event["payload"]["intention_reason"]) == ((None, "not_recorded") if link is None else (link["intention_id"], link["intention_reason"]))
    assert reported["payload"]["value"] == "met"


# -- M2b fix round 1: a skewed roll and a roll-back, with the plugin from before -------
#
# During a roll the installer copies skills and plugins first and restarts the
# gateway last (install/install.ts), so a new trigger runs beside the plugin
# from before, still in memory; a roll-back puts that plugin back beside files
# the new one left. The trigger keeps writing version 1 (STAGE_FORMAT_V2 off,
# byte for byte the stage from before: outcome-ask.test.ts checks it against
# the same frozen fixture used here), and this plugin writes the armed file and
# the ask in the stage's own shape, so neither direction loses or repeats an ask.

#: `plugins/av-events/_outcome_ask.py` at dbabadad (overlay main before M2b),
#: byte for byte (`git show dbabadad:plugins/av-events/_outcome_ask.py`).
#: FROZEN: never edit it; delete it with the version 1 writer.
PLUGIN_BEFORE_M2B = Path(__file__).parent / "vectors" / "outcome_ask_dbabadad.py"
#: The stage bytes the trigger at dbabadad wrote, which the new trigger writes too. FROZEN.
FROZEN_STAGES = json.loads(
    (Path(__file__).resolve().parents[3] / "skills" / "index-network" / "scripts" / "tests" / "fixtures" / "outcome-stage-v1-origin-main.json").read_text(encoding="utf-8")
)["cases"]


def plugin_before_m2b(plugin) -> types.ModuleType:
    """A fresh copy of the plugin module from before M2b, inside the loaded
    plugin's package (its `_core`, `_cron` and `_messages`, unchanged since,
    and its `outcome_question.json`), with memory of its own: another process."""
    module_ = types.ModuleType(f"{plugin.__name__}._outcome_ask_before_m2b")
    module_.__file__ = str(Path(plugin.__file__).parent / "_outcome_ask.py")
    module_.__package__ = plugin.__name__
    exec(compile(PLUGIN_BEFORE_M2B.read_text(encoding="utf-8"), str(PLUGIN_BEFORE_M2B), "exec"), module_.__dict__)
    return module_


class Roll:
    """One evening ask on the frozen stage's clock, each step run by whichever
    plugin module is in memory at the time."""

    def __init__(self, tenant, frozen: dict):
        self.tenant, self.frozen = tenant, frozen
        self.staged = datetime.fromisoformat(frozen["now"].replace("Z", "+00:00")).timestamp()
        self.execution = uuid.uuid4().hex
        self.events: list[dict] = []
        tenant.start(self.execution, at=self.staged - 10)

    def stage(self, body: str | None = None) -> None:
        """The stage file exactly as the trigger writes it (the frozen bytes)."""
        self.tenant.write_private(self.tenant.stage_file, self.frozen["bytes"] if body is None else body)

    @staticmethod
    def hasher(text: str) -> str:
        return hashlib.sha256(f"k|{text}".encode("utf-8")).hexdigest()

    def emit(self, event_type, payload, **refs):
        event = {"event_type": event_type, "payload": dict(payload), **refs}
        self.events.append(event)
        return event

    def arm(self, mod) -> str | None:
        return mod.arm(str(self.tenant.state), str(self.tenant.home), session_id=f"cron_{JOB}_20261014_190000",
                       task_id=f"cron:{JOB}:{self.execution}", reply=self.frozen["question"], hasher=self.hasher,
                       capture="full", now=self.staged + 5)

    def deliver(self) -> None:
        self.tenant.finish(self.execution, at=self.staged + 30)

    def tick(self, mod, after: float = 35) -> dict:
        return mod.tick(str(self.tenant.state), str(self.tenant.home), self.emit, self.staged + after)

    def answer(self, mod, text: str = "met") -> dict:
        """The resident replies to the question (a Telegram reply: it counts after a restart too), then a tick."""
        mod.note_answer(str(self.tenant.state), text=pointer(self.frozen["question"], text), session_id="tg1", turn_id="t-1",
                        now=self.staged + 60, hasher=self.hasher)
        return self.tick(mod, after=65)

    def of(self, event_type: str) -> list[dict]:
        return [e for e in self.events if e["event_type"] == event_type]

    def asked_on_file(self) -> bool:
        """The subject is in the asked ledger, which the trigger reads (readAskedIds): it is not asked again."""
        return self.frozen["opportunity_id"] in self.tenant.asked_ledger()


@pytest.mark.parametrize("frozen", FROZEN_STAGES, ids=[c["name"] for c in FROZEN_STAGES])
def test_the_plugin_from_before_arms_confirms_and_records_the_stage_the_new_trigger_writes(plugin, tenant, frozen):
    """Probe S6, a skewed roll: the new trigger runs, the gateway still has the
    plugin from before in memory. Accepted, armed, asked, recorded, answered."""
    old = plugin_before_m2b(plugin)
    roll = Roll(tenant, frozen)
    roll.stage()
    assert roll.arm(old) == "armed"
    roll.deliver()
    codes = roll.tick(old)
    assert codes == {"asked": 1}, codes
    assert roll.asked_on_file()
    [asked] = roll.of("outcome.asked")
    assert asked["outcome_id"] == f"opp-outcome:{frozen['opportunity_id']}"
    assert roll.answer(old) == {"answered": 1}
    assert [e["payload"]["value"] for e in roll.of("outcome.reported")] == ["met"]


@pytest.mark.parametrize("frozen", FROZEN_STAGES[:2], ids=[c["name"] for c in FROZEN_STAGES[:2]])
def test_rolled_back_after_this_plugin_armed_the_plugin_from_before_confirms_the_ask(plugin, tenant, frozen):
    """Probe S7: this plugin armed the new trigger's stage, then a roll-back
    restarts the gateway on the plugin from before, which confirms it."""
    new = module(plugin)
    new.reset_memory()
    roll = Roll(tenant, frozen)
    roll.stage()
    assert roll.arm(new) == "armed"
    [armed] = [json.loads(p.read_text()) for p in tenant.armed_dir.glob("*.json")]
    assert armed["v"] == 1 and set(armed["subject"]) == {"outcome_id", "opportunity_id"}
    old = plugin_before_m2b(plugin)  # the roll-back: a new process, the old code
    roll.deliver()
    codes = roll.tick(old)
    assert codes == {"asked": 1}, codes
    assert roll.asked_on_file()
    assert roll.answer(old) == {"answered": 1}


@pytest.mark.parametrize("frozen", FROZEN_STAGES[:2], ids=[c["name"] for c in FROZEN_STAGES[:2]])
def test_rolled_back_after_this_plugin_asked_the_plugin_from_before_takes_the_answer(plugin, tenant, frozen):
    """Probe S8: this plugin asked (an ask on file), then a roll-back; the
    resident's answer is taken by the plugin from before, for the same ask."""
    new = module(plugin)
    new.reset_memory()
    roll = Roll(tenant, frozen)
    roll.stage()
    assert roll.arm(new) == "armed"
    roll.deliver()
    assert roll.tick(new) == {"asked": 1}
    [asked] = roll.of("outcome.asked")
    # What this plugin emits in production today: no intention, `not_recorded`.
    assert asked["intention_id"] is None and asked["payload"]["intention_reason"] == "not_recorded"
    [entry] = json.loads((tenant.state / "outcome-ask" / "asks.json").read_text())["asks"]
    assert set(entry) == {"execution_id", "outcome_id", "opportunity_id", "question_hash"}
    old = plugin_before_m2b(plugin)
    codes = roll.answer(old)
    assert codes == {"answered": 1}, codes
    [reported] = roll.of("outcome.reported")
    assert reported["in_reply_to_event_id"] == asked["event_id"]
    assert roll.asked_on_file()


def test_rolled_forward_an_ask_the_plugin_from_before_armed_is_confirmed_and_answered_here(plugin, tenant):
    """The roll's other direction: armed by the plugin from before, confirmed
    and answered by this one, with no intention and `not_recorded`."""
    old = plugin_before_m2b(plugin)
    roll = Roll(tenant, FROZEN_STAGES[0])
    roll.stage()
    assert roll.arm(old) == "armed"
    new = module(plugin)
    new.reset_memory()
    roll.deliver()
    assert roll.tick(new) == {"asked": 1}
    assert roll.answer(new) == {"answered": 1}
    asked, reported = roll.of("outcome.asked")[0], roll.of("outcome.reported")[0]
    for event in (asked, reported):
        assert event["intention_id"] is None and event["payload"]["intention_reason"] == "not_recorded"
    assert reported["in_reply_to_event_id"] == asked["event_id"]


def test_why_the_writer_stays_off_the_plugin_from_before_refuses_a_version_2_stage(plugin, tenant):
    """What STAGE_FORMAT_V2 on would cost before every tenant reads version 2:
    the question goes out, the stage is refused, nothing is recorded, and the
    resident is asked again the next evening. This plugin arms the same stage."""
    frozen = FROZEN_STAGES[0]
    body = json.loads(frozen["bytes"])
    body["v"] = 2
    body["subjects"] = [{**body["subjects"][0], **NOT_LINKED}]
    old = plugin_before_m2b(plugin)
    roll = Roll(tenant, frozen)
    roll.stage(json.dumps(body))
    assert roll.arm(old) == "stage_refused"
    assert not roll.asked_on_file()
    roll.stage(json.dumps(body))
    new = module(plugin)
    new.reset_memory()
    assert roll.arm(new) == "armed"


def test_the_stage_date_is_the_community_day(plugin, tenant, monkeypatch):
    """The trigger writes the stage's date in the community zone (AV_COMMUNITY_TIMEZONE); unset, the India day."""
    module = sys.modules[f"{plugin.__name__}._outcome_ask"]
    at = datetime(2026, 12, 2, 3, 0, tzinfo=timezone.utc).timestamp()  # 2 Dec in India, 1 Dec in Los Angeles
    monkeypatch.delenv("AV_COMMUNITY_TIMEZONE", raising=False)
    assert module.valid_stage(tenant.stage_body(at=at, date="2026-12-02")) is not None
    assert module.valid_stage(tenant.stage_body(at=at, date="2026-12-01")) is None
    monkeypatch.setenv("AV_COMMUNITY_TIMEZONE", "America/Los_Angeles")
    assert module.valid_stage(tenant.stage_body(at=at, date="2026-12-01")) is not None
    assert module.valid_stage(tenant.stage_body(at=at, date="2026-12-02")) is None
